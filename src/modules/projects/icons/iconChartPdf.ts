import type { Wizard } from './iconsData'
import { elysiaGrid } from './iconsData'
import { iconById, loadNameFor } from './iconLibrary'
import { previewToPng } from './PanelPreview'

/** Every key on a panel, in order: `${placedId}:${index}`. */
export const keyIds = (w: Wizard): string[] =>
  w.accessories.flatMap(p => Array.from({ length: p.keys }, (_, k) => `${p.id}:${k}`))

/** Wire-load name of a key: what was typed, else the name of a well-known icon (Music, Fan, Curtain…). */
export const loadLabel = (w: Wizard, id: string): string => {
  const typed = (w.loads ?? {})[id]
  return typed !== undefined ? typed : loadNameFor(w.icons[id])
}

/** columns of the little icon / wire-load grids */
export const chartCols = (n: number) => (n <= 2 ? Math.max(1, n) : n === 3 ? 2 : n === 4 ? 2 : n === 6 ? 3 : 4)

/** number printed under an icon, e.g. "Elysia 27" -> "27" */
export const iconNumber = (name: string) => name.replace(/^\w+\s+/, '')

/** short panel label, e.g. "4T" for Elysia 4 Touch, otherwise the module size */
export const panelLabel = (w: Wizard) =>
  w.panel === 'Elysia' ? w.size.replace(/\s*Touch/i, 'T') : (w.sizeVariant || w.size)

export interface AreaGroup { area: string; items: Wizard[] }

/** Panels grouped by room, in the order the rooms first appear. Blank rooms go under "Unassigned". */
export function groupByArea(items: Wizard[]): AreaGroup[] {
  const map = new Map<string, AreaGroup>()
  for (const w of items) {
    const name = (w.area ?? '').trim()
    const key = name.toLowerCase()
    if (!map.has(key)) map.set(key, { area: name || 'Unassigned', items: [] })
    map.get(key)!.items.push(w)
  }
  return [...map.values()]
}

const loadImage = (src: string) =>
  new Promise<HTMLImageElement | null>(resolve => {
    const im = new Image()
    im.onload = () => resolve(im)
    im.onerror = () => resolve(null)
    im.src = src
  })

const CELL = 84 // px per grid cell; drawn at 2x and scaled into the PDF

/** One grid image for a panel: the icons with their numbers, or the wire-load labels in the same shape. */
export async function chartImage(w: Wizard, mode: 'icons' | 'loads'): Promise<{ url: string; w: number; h: number } | null> {
  const ids = keyIds(w)
  if (!ids.length) return null
  const cols = w.panel === 'Elysia' && w.size === '8 Touch' ? elysiaGrid(8)[0] : chartCols(ids.length)
  const rows = Math.ceil(ids.length / cols)
  const c = document.createElement('canvas')
  c.width = cols * CELL; c.height = rows * CELL
  const g = c.getContext('2d')!
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height)
  g.strokeStyle = '#222'; g.lineWidth = 2
  for (let i = 0; i < ids.length; i++) {
    const x = (i % cols) * CELL, y = Math.floor(i / cols) * CELL
    g.strokeRect(x + 1, y + 1, CELL - 2, CELL - 2)
    if (mode === 'icons') {
      const icon = iconById(w.icons[ids[i]] ?? '')
      const img = icon ? await loadImage(icon.src) : null
      if (icon && img) {
        const tint = document.createElement('canvas'); tint.width = tint.height = 128
        const tg = tint.getContext('2d')!
        tg.drawImage(img, 0, 0, 128, 128); tg.globalCompositeOperation = 'source-in'; tg.fillStyle = '#2b2b2b'; tg.fillRect(0, 0, 128, 128)
        g.drawImage(tint, x + CELL / 2 - 24, y + 8, 48, 48)
        g.fillStyle = '#222'; g.font = '600 15px sans-serif'; g.textAlign = 'center'
        g.fillText(iconNumber(icon.name), x + CELL / 2, y + CELL - 12)
      }
    } else {
      const label = loadLabel(w, ids[i]).trim().toUpperCase()
      if (label) {
        let size = 16
        g.font = `700 ${size}px sans-serif`
        while (g.measureText(label).width > CELL - 10 && size > 8) { size -= 1; g.font = `700 ${size}px sans-serif` }
        g.fillStyle = '#111'; g.textAlign = 'center'; g.textBaseline = 'middle'
        g.fillText(label, x + CELL / 2, y + CELL / 2)
        g.textBaseline = 'alphabetic'
      }
    }
  }
  return { url: c.toDataURL('image/png'), w: c.width, h: c.height }
}

/** The faceplate drawn like the builder preview: its shape, chosen colour and icons. */
async function plateImage(w: Wizard): Promise<{ url: string; w: number; h: number } | null> {
  if (!w.size) return null
  const url = await previewToPng(w.size, w.accessories, w.color, w.sizeVariant, w.icons)
  const im = await loadImage(url)
  return im ? { url, w: im.naturalWidth, h: im.naturalHeight } : null
}

/** Landscape A4 icon chart, room by room: area, panel, icon chart, wire load chart, colour, qty. */
export async function buildIconChartPdf(items: Wizard[], client: string): Promise<Blob> {
  const { jsPDF } = await import('jspdf')
  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' })
  const PW = doc.internal.pageSize.getWidth(), PH = doc.internal.pageSize.getHeight()
  const M = 28
  const cols = [
    { k: 'Sr', w: 34 }, { k: 'Area', w: 130 }, { k: 'Panel', w: 92 }, { k: 'Icon Chart', w: 170 },
    { k: 'Wire Load Chart', w: 190 }, { k: 'Color', w: 100 }, { k: 'Qty', w: 40 },
  ]
  const x0 = (i: number) => M + cols.slice(0, i).reduce((n, c) => n + c.w, 0)
  const tableW = cols.reduce((n, c) => n + c.w, 0)
  const finish = [...new Set(items.map(w => w.material).filter(Boolean))].join(' / ')

  const header = (): number => {
    doc.setFont('helvetica', 'bold'); doc.setFontSize(14)
    doc.text('GALAXY HOME AUTOMATION — ICON CHART', M, M + 8)
    doc.setFontSize(11)
    doc.text(client || 'Project', M, M + 28)
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10)
    doc.text(`${finish ? finish.toUpperCase() + ' FINISH   ·   ' : ''}${new Date().toLocaleDateString('en-GB')}`, PW - M, M + 8, { align: 'right' })
    const y = M + 42
    doc.setFillColor(245, 215, 130); doc.rect(M, y, tableW, 20, 'F')
    doc.setDrawColor(60); doc.rect(M, y, tableW, 20)
    doc.setFont('helvetica', 'bold'); doc.setFontSize(9)
    cols.forEach((c, i) => doc.text(c.k, x0(i) + c.w / 2, y + 13, { align: 'center' }))
    return y + 20
  }

  let y = header()
  const groups = groupByArea(items)
  let sr = 0
  for (const grp of groups) {
    sr += 1
    let first = true
    for (const w of grp.items) {
      // the real plate (shape, colour, icons) as it looks in the builder
      const plate = await plateImage(w)
      const loads = await chartImage(w, 'loads')
      const scale = 0.42 // px -> pt
      const pScale = plate ? Math.min(cols[3].w - 20, 120) / Math.max(plate.w, plate.h) : 0
      const numbers = keyIds(w).map(id => iconById(w.icons[id] ?? '')).filter(Boolean).map(i => iconNumber(i!.name)).join(', ')
      const rowH = Math.max(34, (plate ? plate.h * pScale : 0) + (numbers ? 24 : 12))
      if (y + rowH > PH - M) { doc.addPage(); y = header() }
      doc.setDrawColor(150); doc.rect(M, y, tableW, rowH)
      doc.setFont('helvetica', 'bold'); doc.setFontSize(10)
      if (first) {
        doc.text(String(sr), x0(0) + cols[0].w / 2, y + rowH / 2 + 3, { align: 'center' })
        doc.text(grp.area.toUpperCase(), x0(1) + cols[1].w / 2, y + rowH / 2 + 3, { align: 'center', maxWidth: cols[1].w - 8 })
      }
      first = false
      doc.text(panelLabel(w), x0(2) + cols[2].w / 2, y + rowH / 2 - 2, { align: 'center' })
      doc.setFont('helvetica', 'normal'); doc.setFontSize(8)
      doc.text(`${w.panel} · ${w.material}`, x0(2) + cols[2].w / 2, y + rowH / 2 + 10, { align: 'center', maxWidth: cols[2].w - 6 })
      if (plate) {
        doc.addImage(plate.url, 'PNG', x0(3) + (cols[3].w - plate.w * pScale) / 2, y + 6, plate.w * pScale, plate.h * pScale)
        if (numbers) {
          doc.setFont('helvetica', 'normal'); doc.setFontSize(7)
          doc.text(`Icons: ${numbers}`, x0(3) + cols[3].w / 2, y + 6 + plate.h * pScale + 10, { align: 'center', maxWidth: cols[3].w - 8 })
          doc.setFont('helvetica', 'bold'); doc.setFontSize(10)
        }
      }
      if (loads) doc.addImage(loads.url, 'PNG', x0(4) + (cols[4].w - loads.w * scale) / 2, y + 6, loads.w * scale, loads.h * scale)
      doc.setFont('helvetica', 'bold'); doc.setFontSize(10)
      doc.text((w.color || '—').toUpperCase(), x0(5) + cols[5].w / 2, y + rowH / 2 + 3, { align: 'center' })
      doc.text(String(w.qty), x0(6) + cols[6].w / 2, y + rowH / 2 + 3, { align: 'center' })
      y += rowH
    }
  }
  if (!items.length) { doc.setFont('helvetica', 'normal'); doc.text('No panels added.', M, y + 24) }
  return doc.output('blob')
}
