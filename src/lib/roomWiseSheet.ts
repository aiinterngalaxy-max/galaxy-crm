/**
 * Room-wise product sheet: takes the items read from a quotation PDF or an SO
 * link, groups them by room, attaches the catalog photo to each product and
 * prints a PDF with name, image and qty only (no prices).
 */

export interface SheetInput {
  room: string
  label: string
  altLabel?: string
  quantity: number | null
}

export interface CatalogProduct {
  id: string
  partCode?: string
  name: string
  imageUrl?: string
  image?: string
}

export interface SheetLine {
  name: string
  qty: number
  imageUrl: string
}

export interface RoomGroup {
  room: string
  lines: SheetLine[]
}

export const NO_ROOM = 'Unassigned'

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

export function findProduct(label: string, altLabel: string | undefined, products: CatalogProduct[]): CatalogProduct | null {
  const l = norm(label)
  const a = norm(altLabel || '')
  if (!l && !a) return null
  const code = (p: CatalogProduct) => norm(p.partCode || '')
  const byCode = products.find(p => code(p) && (code(p) === a || code(p) === l || (code(p).length >= 4 && ` ${l} `.includes(` ${code(p)} `))))
  if (byCode) return byCode
  const byName = products.find(p => norm(p.name) === l || (a && norm(p.name) === a))
  if (byName) return byName
  // contained either way, longest catalog name first so "2M 4 Gang" wins over "2M"
  const loose = [...products]
    .filter(p => norm(p.name).length >= 5)
    .sort((x, y) => norm(y.name).length - norm(x.name).length)
    .find(p => l.includes(norm(p.name)) || norm(p.name).includes(l))
  return loose ?? null
}

/** Group by room (in first-seen order), merging the same product within a room. */
export function groupByRoom(items: SheetInput[], products: CatalogProduct[]): RoomGroup[] {
  const rooms = new Map<string, Map<string, SheetLine>>()
  for (const it of items) {
    if (!it.quantity || it.quantity <= 0) continue
    const room = it.room.trim() || NO_ROOM
    const prod = findProduct(it.label, it.altLabel, products)
    const name = prod?.name || it.label
    const imageUrl = prod?.imageUrl || prod?.image || ''
    const lines = rooms.get(room) ?? new Map<string, SheetLine>()
    const key = norm(name)
    const cur = lines.get(key)
    if (cur) cur.qty += it.quantity
    else lines.set(key, { name, qty: it.quantity, imageUrl })
    rooms.set(room, lines)
  }
  return [...rooms].map(([room, lines]) => ({ room, lines: [...lines.values()] }))
}

export function totals(groups: RoomGroup[]) {
  const names = new Set<string>()
  let qty = 0
  groups.forEach(g => g.lines.forEach(l => { names.add(norm(l.name)); qty += l.qty }))
  return { rooms: groups.length, products: names.size, qty }
}

/** Fetches a photo and returns a small JPEG data URL, or '' when it cannot be read. */
async function toJpeg(url: string): Promise<string> {
  if (!url) return ''
  try {
    const res = await fetch(url, { mode: 'cors' })
    if (!res.ok) return ''
    const bmp = await createImageBitmap(await res.blob())
    const k = Math.min(1, 240 / Math.max(bmp.width, bmp.height))
    const c = document.createElement('canvas')
    c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k))
    const ctx = c.getContext('2d')
    if (!ctx) return ''
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height)
    ctx.drawImage(bmp, 0, 0, c.width, c.height)
    return c.toDataURL('image/jpeg', 0.8)
  } catch { return '' }
}

export async function buildRoomWisePdf(groups: RoomGroup[], title: string): Promise<Blob> {
  const { jsPDF } = await import('jspdf')
  const autoTable = (await import('jspdf-autotable')).default
  const doc = new jsPDF({ unit: 'pt', format: 'a4' })
  const W = doc.internal.pageSize.getWidth()
  const M = 36
  const GOLD: [number, number, number] = [176, 132, 40]

  // load each distinct photo once
  const photos = new Map<string, string>()
  const urls = [...new Set(groups.flatMap(g => g.lines.map(l => l.imageUrl)).filter(Boolean))]
  await Promise.all(urls.map(async u => { photos.set(u, await toJpeg(u)) }))

  const t = totals(groups)
  doc.setFont('helvetica', 'bold'); doc.setFontSize(16); doc.setTextColor(20)
  doc.text('Room-wise Product Sheet', M, 48)
  doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.setTextColor(90)
  if (title) doc.text(title, M, 64)
  doc.text(`${t.rooms} room${t.rooms === 1 ? '' : 's'}  ·  ${t.products} product${t.products === 1 ? '' : 's'}  ·  ${t.qty} total qty`, M, title ? 78 : 64)
  let y = title ? 94 : 80

  for (const g of groups) {
    const roomQty = g.lines.reduce((s, l) => s + l.qty, 0)
    if (y > doc.internal.pageSize.getHeight() - 140) { doc.addPage(); y = 48 }
    doc.setFillColor(...GOLD); doc.rect(M, y, W - 2 * M, 20, 'F')
    doc.setFont('helvetica', 'bold'); doc.setFontSize(11); doc.setTextColor(255)
    doc.text(g.room, M + 8, y + 14)
    doc.text(`${g.lines.length} product${g.lines.length === 1 ? '' : 's'} · qty ${roomQty}`, W - M - 8, y + 14, { align: 'right' })
    y += 20

    autoTable(doc, {
      startY: y,
      head: [['#', 'Image', 'Product', 'Qty']],
      body: g.lines.map((l, i) => [String(i + 1), '', l.name, String(l.qty)]),
      theme: 'grid',
      styles: { fontSize: 9, cellPadding: 4, textColor: 30, lineColor: 200, lineWidth: 0.5, valign: 'middle', minCellHeight: 48 },
      headStyles: { fillColor: [245, 240, 225], textColor: 40, fontStyle: 'bold', minCellHeight: 18 },
      columnStyles: { 0: { cellWidth: 26, halign: 'center' }, 1: { cellWidth: 62 }, 3: { cellWidth: 36, halign: 'center', fontStyle: 'bold' } },
      margin: { left: M, right: M, top: 40 },
      rowPageBreak: 'avoid',
      didDrawCell: d => {
        if (d.section !== 'body' || d.column.index !== 1) return
        const img = photos.get(g.lines[d.row.index].imageUrl)
        if (!img) return
        try {
          const { width, height } = doc.getImageProperties(img)
          const box = Math.min(d.cell.width, d.cell.height) - 8
          const k = box / Math.max(width, height)
          doc.addImage(img, 'JPEG', d.cell.x + (d.cell.width - width * k) / 2, d.cell.y + (d.cell.height - height * k) / 2, width * k, height * k)
        } catch { /* unreadable photo: the row still prints */ }
      },
    })
    y = ((doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? y) + 16
  }
  return doc.output('blob')
}
