import { useEffect, useMemo, useRef, useState } from 'react'
import { Download, Tv, AlertTriangle, FileJson } from 'lucide-react'
import toast from 'react-hot-toast'
import { reloadIfStaleChunk } from '../../../lib/staleChunk'
import { buildWiringPlan, isUsefulPriceTable, withMatrixRooms, packLayoutFacts, type LayoutFacts, type PriceTable, type WiringInputs } from '../../../lib/wiringPlan'
import { readRoomLabelsFromImage, OCR_VERSION } from '../../../lib/layoutOcr'
import { combineFacts, imageKeyOf } from '../../../lib/placementView'
import { withAutoRooms } from '../../../lib/wiringRooms'
import { placeLights, LIGHT_COLORS } from '../../../lib/lightPlacement'
import { computeMarkers, applyOverrides, renderMarkedLayout, buildWiringPdf, wallsFromImage, calloutsOf, type Marker } from '../../../lib/wiringMarkup'

interface Props {
  wiring: WiringInputs
  layoutFacts: LayoutFacts | null
  onChange: (w: WiringInputs) => void
  customerName: string
  /** the uploaded layout image (page 1 of the layout PDF) the devices are drawn on */
  layoutImage: string | null
}

const RULES = [
  'Only the items in the quotation are placed — nothing added',
  'Nothing in the kitchen or on its walls (unless the quotation has a kitchen column)',
  'One switch where you enter the living room from the main door',
  'Switches and sockets always on a wall',
  'One presence sensor per bathroom',
  'The 2M panel at the entrance of each room',
  'Sockets on both the left and right of every bed',
  'IR directly under the TV — beside the bed (left/right) when the room has no TV',
  'Presence sensor always inside the bathroom',
  'VDP (and main lock) at the entrance of the main door',
  'Living room: sockets around the sofa',
]

/** Device placement plan: where each module of the quotation goes in each room of the layout. */
export function WiringPlanPanel({ wiring, layoutFacts, onChange, customerName, layoutImage }: Props) {
  // the walls are also read from the layout's picture: image uploads and scanned PDFs have no vector walls, and a CAD
  // layout's own wall shapes can leave rooms open (the better of the two is used)
  const [pixelWalls, setPixelWalls] = useState<{ walls: number[][]; frame: { w: number; h: number } } | null>(null)
  const needPixels = !!layoutImage
  useEffect(() => {
    if (!needPixels || !layoutImage) { setPixelWalls(null); return }
    let alive = true
    wallsFromImage(layoutImage)
      .then(r => { if (alive) setPixelWalls(r.walls.length ? r : null) })
      .catch(err => { console.error(err); if (alive) setPixelWalls(null) })
    return () => { alive = false }
  }, [needPixels, layoutImage])

  // the layout as read (labels, TV marks, walls), plus rooms found from the walls for anything the labels did not name
  const wallFacts = useMemo<LayoutFacts | null>(() => combineFacts(layoutFacts, layoutImage, needPixels ? pixelWalls : null, undefined), [layoutFacts, layoutImage, needPixels, pixelWalls])

  // a picture layout carries its room names as part of the image: read them once (OCR) and keep them with the quotation
  const imageKey = imageKeyOf(layoutImage)
  const [readingNames, setReadingNames] = useState(false)
  const needNames = !!layoutImage && !!wallFacts && !wallFacts.rooms.length && (wiring.layoutLabels?.image !== imageKey || wiring.layoutLabels?.v !== OCR_VERSION)
  useEffect(() => {
    if (!needNames || !layoutImage) return
    let alive = true
    setReadingNames(true)
    readRoomLabelsFromImage(layoutImage)
      .then(labels => { if (alive) onChange({ ...wiring, layoutLabels: { image: imageKey, labels, v: OCR_VERSION }, map: {} }) })
      .catch(err => { console.error(err); if (alive) onChange({ ...wiring, layoutLabels: { image: imageKey, labels: [], v: OCR_VERSION } }) })
      .finally(() => { if (alive) setReadingNames(false) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needNames, layoutImage, imageKey])

  const baseFacts = useMemo<LayoutFacts | null>(
    () => combineFacts(layoutFacts, layoutImage, needPixels ? pixelWalls : null, wiring.layoutLabels),
    [layoutFacts, layoutImage, needPixels, pixelWalls, wiring.layoutLabels],
  )
  const facts = useMemo(() => (baseFacts ? withAutoRooms(baseFacts, wiring.matrix) : null), [baseFacts, wiring.matrix])

  const plan = useMemo(() => buildWiringPlan(wiring, facts), [wiring, facts])
  // product pictures from the quotation, by Sr. number (only rows the quotation shows a picture for)
  const images = useMemo(() => Object.fromEntries(wiring.matrix.rows.filter(r => r.image).map(r => [r.sr, r.image!])) as Record<number, string>, [wiring.matrix])
  // tables that are only a box of totals in a heading band (or have nothing priced) are not shown
  const usefulTables = useMemo(() => (wiring.matrix.priceTables || []).filter(isUsefulPriceTable).map(t => withMatrixRooms(t, wiring.matrix)), [wiring.matrix])
  const layoutRooms = facts?.rooms.filter(r => r.type !== 'passage' && r.type !== 'lobby' && r.type !== 'balcony') || []

  const setNum = (key: 'curtain' | 'lock', v: number) => onChange({ ...wiring, [key]: Math.max(0, Math.min(20, Number.isFinite(v) ? Math.round(v) : 0)) })

  const [downloading, setDownloading] = useState(false)
  const [imgSize, setImgSize] = useState<{ w: number; h: number } | null>(null)

  useEffect(() => {
    if (!layoutImage) { setImgSize(null); return }
    let alive = true
    const img = new Image()
    img.onload = () => { if (alive) setImgSize({ w: img.naturalWidth, h: img.naturalHeight }) }
    img.onerror = () => { if (alive) setImgSize(null) }
    img.src = layoutImage
    return () => { alive = false }
  }, [layoutImage])

  // auto positions first; anything the user dragged replaces them
  const autoMarkers = useMemo<Marker[]>(
    () => (imgSize && facts ? computeMarkers(plan, facts, wiring.matrix, imgSize.w, imgSize.h) : []),
    [imgSize, facts, plan, wiring.matrix],
  )
  const deviceMarkers = useMemo<Marker[]>(
    () => (imgSize ? applyOverrides(autoMarkers, wiring.pos, imgSize.w, imgSize.h) : []),
    [imgSize, autoMarkers, wiring.pos],
  )
  // the lights of the lighting page (dots), placed by the lighting rules; they can be dragged like the badges
  const lightPlan = useMemo(
    () => placeLights({ matrix: wiring.matrix, facts, plan, markers: autoMarkers, imgW: imgSize?.w ?? 1500, imgH: imgSize?.h ?? 1060 }),
    [wiring.matrix, facts, plan, autoMarkers, imgSize],
  )
  const markers = useMemo<Marker[]>(
    () => (imgSize ? [...deviceMarkers, ...applyOverrides(lightPlan.markers, wiring.pos, imgSize.w, imgSize.h)] : []),
    [imgSize, deviceMarkers, lightPlan, wiring.pos],
  )

  const moveMarker = (key: string, x: number, y: number) => onChange({ ...wiring, pos: { ...(wiring.pos || {}), [key]: { x, y } } })

  const download = async () => {
    setDownloading(true)
    try {
      // the marked layout is the one part that can fail (the browser refusing to read the layout picture's pixels);
      // the PDF is still made with everything else rather than not at all
      // on the printed layout every device is a big number; the key beside it names each one and says where it goes
      const callouts = calloutsOf(plan, wiring.matrix, deviceMarkers)
      const numberOf = new Map(callouts.map(c => [c.key, c.n]))
      const forPdf = markers.map(m => (numberOf.has(m.key) ? { ...m, badge: String(numberOf.get(m.key)), label: '' } : m))
      let marked: Awaited<ReturnType<typeof renderMarkedLayout>> | null = null
      if (layoutImage && imgSize && markers.length) {
        try {
          marked = await renderMarkedLayout(layoutImage, (w, h) => forPdf.map(m => ({ ...m, x: m.x * (w / imgSize.w), y: m.y * (h / imgSize.h) })))
        } catch (err) {
          console.error(err)
          toast.error('The layout picture could not be added to the PDF — the rest is included', { duration: 6000 })
        }
      }
      const blob = await buildWiringPdf({ marked, callouts: marked ? callouts : undefined, plan, matrix: wiring.matrix, customer: customerName, hasLayout: !!facts?.rooms.length, lights: lightPlan })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${(customerName || 'Quotation').replace(/[^\w-]+/g, '_')}_device_placement.pdf`
      document.body.appendChild(a); a.click(); a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 5000)
    } catch (err) {
      console.error(err)
      if (reloadIfStaleChunk(err)) { toast('The CRM was updated — reloading…'); return }
      toast.error(`Could not build the PDF: ${err instanceof Error ? err.message : 'unknown error'}`)
    } finally {
      setDownloading(false)
    }
  }

  /**
   * The quotation, the layout as read and the badge positions as they are now (after any dragging), as one JSON file.
   * Dropped into src/lib/__tests__/wiring/cases/ it becomes a test case: the automatic placement is scored against it.
   */
  const exportCase = () => {
    if (!baseFacts || !imgSize) { toast.error('Upload the layout first'); return }
    const data = {
      name: customerName || wiring.fileName,
      quotation: wiring.fileName,
      wiring: { ...wiring, pos: {} },
      facts: packLayoutFacts(baseFacts),
      frame: imgSize,
      truth: deviceMarkers.map(m => [m.key.split('|')[0], m.badge, Math.round(m.x * 10) / 10, Math.round(m.y * 10) / 10]),
    }
    const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `${(customerName || 'case').replace(/[^\w-]+/g, '_')}.wiring-case.json`
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
  }

  return (
    <div className="rounded-2xl border border-indigo-800/40 bg-gray-900 p-5 mb-6">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div>
          <h2 className="text-base font-bold text-gray-100">Device placement plan</h2>
          <p className="text-xs text-white mt-0.5">
            From <span className="text-white">{wiring.fileName}</span>{facts ? ' and your layout' : ' — upload the layout for room / TV detection'}
          </p>
        </div>
        <button type="button" onClick={download} disabled={downloading} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 text-white hover:bg-indigo-500 disabled:opacity-60 transition-colors shrink-0">
          <Download className="w-3.5 h-3.5" /> {downloading ? 'Building…' : 'Download PDF'}
        </button>
      </div>

      <div className="rounded-xl bg-yellow-900/10 border border-yellow-800/30 px-3 py-2 mb-4 text-[11px] text-white/80">
        <b>Placement rules applied:</b> {RULES.join(' · ')}.
      </div>

      {readingNames && (
        <div className="rounded-xl bg-indigo-900/20 border border-indigo-800/40 px-3 py-2 mb-4 text-[11px] text-indigo-200">
          Reading the room names off the layout picture (kitchen, bedrooms, main door …) — this takes about 15 seconds, once per layout.
        </div>
      )}

      {plan.warnings.length > 0 && (
        <div className="rounded-xl bg-red-900/10 border border-red-800/30 px-3 py-2 mb-4 text-[11px] text-red-300 flex gap-2">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" /><div>{plan.warnings.map(w => <p key={w}>{w}</p>)}</div>
        </div>
      )}

      {imgSize && layoutImage && markers.length > 0 && (
        <figure className="mb-4">
          <MarkedLayout image={layoutImage} size={imgSize} markers={markers} onMove={moveMarker} />
          <figcaption className="text-[11px] text-white mt-1.5 flex flex-wrap items-center gap-x-3">
            <span><b className="text-white">Drag any badge</b> to where it should go — the PDF uses exactly what you see. Positions start as an estimate; final positions are set on site.</span>
            {wiring.pos && Object.keys(wiring.pos).length > 0 && (
              <button type="button" className="text-indigo-400 hover:text-indigo-300" onClick={() => onChange({ ...wiring, pos: {} })}>Reset positions</button>
            )}
            <button type="button" className="inline-flex items-center gap-1 text-white hover:text-gray-300" onClick={exportCase}
              title="Download this quotation + layout with the badges where they are now, to add it to the placement test cases">
              <FileJson className="w-3 h-3" /> Save as training case
            </button>
          </figcaption>
        </figure>
      )}

      {/* room set-up: which layout room each quotation column is, and whether it has a TV */}
      <div className="mb-4 overflow-x-auto">
        <table className="w-full text-xs">
          <thead><tr className="text-left text-white"><th className="py-1 pr-3 font-medium">Quotation column</th><th className="py-1 pr-3 font-medium">Layout room</th><th className="py-1 font-medium">TV point in this room</th></tr></thead>
          <tbody>
            {plan.rooms.map(r => (
              <tr key={r.column} className="border-t border-gray-800">
                <td className="py-1.5 pr-3 text-white">{r.column}</td>
                <td className="py-1.5 pr-3">
                  {layoutRooms.length > 0 ? (
                    <select className="form-input !py-1 !text-xs" value={r.layoutRoomId || ''}
                      onChange={e => onChange({ ...wiring, map: { ...wiring.map, [r.column]: e.target.value }, tv: Object.fromEntries(Object.entries(wiring.tv).filter(([k]) => k !== r.column)) })}>
                      <option value="">— not matched —</option>
                      {layoutRooms.map(lr => <option key={lr.id} value={lr.id}>{lr.name}</option>)}
                    </select>
                  ) : <span className="text-white">no layout uploaded</span>}
                </td>
                <td className="py-1.5">
                  <label className="inline-flex items-center gap-1.5 text-white cursor-pointer">
                    <input type="checkbox" checked={r.hasTv} onChange={e => onChange({ ...wiring, tv: { ...wiring.tv, [r.column]: e.target.checked } })} />
                    <Tv className="w-3.5 h-3.5 text-white" />
                    <span className="text-white">{r.tvSource === 'layout' ? 'from layout' : r.tvSource === 'manual' ? 'set by you' : 'assumed'}</span>
                  </label>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <RoomTable title="Main entrance" tag={null} rows={plan.entrance} images={images} />
        {plan.rooms.map(r => (
          <RoomTable key={r.column} title={r.column === 'Not room-wise' ? 'Other items' : r.name} tag={r.hasTv ? 'TV point marked' : null} rows={r.devices} images={images} />
        ))}
      </div>

      {lightPlan.lines.length > 0 && (
        <div className="mt-4 rounded-xl border border-gray-800 bg-gray-950 p-3">
          <h3 className="text-sm font-semibold text-white mb-2">Lights (lighting page)</h3>
          <table className="w-full text-xs">
            <thead><tr className="text-left text-white"><th className="py-1 pr-2 font-medium">Room</th><th className="py-1 pr-2 font-medium">Light</th><th className="py-1 pr-2 font-medium">Qty</th><th className="py-1 font-medium">Placement</th></tr></thead>
            <tbody>
              {lightPlan.lines.map((l, i) => (
                <tr key={i} className={`border-t border-gray-800 align-top ${l.placed < l.quoted ? 'text-red-300 font-semibold' : 'text-white'}`}>
                  <td className="py-1.5 pr-2">{l.room}</td>
                  <td className="py-1.5 pr-2"><span className="inline-block w-2.5 h-2.5 rounded-full mr-1.5 align-middle" style={{ background: LIGHT_COLORS[l.kind] }} />{l.item}</td>
                  <td className="py-1.5 pr-2">{l.placed < l.quoted ? `${l.placed} of ${l.quoted}` : l.quoted}</td>
                  <td className="py-1.5">{l.placement}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-4 mt-4 text-xs text-white">
        <label className="flex items-center gap-2">Curtain motors
          <input type="number" min={0} className="form-input !w-16 !py-1 !text-xs" value={wiring.curtain} onChange={e => setNum('curtain', Number(e.target.value))} />
        </label>
        <label className="flex items-center gap-2">Main door locks
          <input type="number" min={0} className="form-input !w-16 !py-1 !text-xs" value={wiring.lock} onChange={e => setNum('lock', Number(e.target.value))} />
        </label>
      </div>

      <div className="mt-6 space-y-5">
        <h3 className="text-sm font-bold text-white">Quotation</h3>
        {usefulTables.length > 0
          ? usefulTables.map((t, i) => <QuotationTable key={i} table={t} />)
          : (
            <p className="text-xs text-white rounded-xl border border-gray-800 px-3 py-3">
              The quotation's price table (rate, discount, amount, totals) is read when the quotation is uploaded.
              This one was uploaded before that — remove the quotation on the Floor Plan step and upload it again to show its table here.
            </p>
          )}
      </div>

      {wiring.matrix.terms && wiring.matrix.terms.length > 0 && (
        <div className="mt-6 rounded-xl border border-gray-800 bg-gray-950/40 p-4 space-y-4">
          <h3 className="text-sm font-bold text-white">Terms &amp; Conditions</h3>
          {wiring.matrix.terms.map((sec, i) => (
            <div key={i}>
              <p className="text-xs font-semibold text-white underline underline-offset-2 mb-1.5">{sec.title}</p>
              <ol className="space-y-1">
                {sec.items.map((it, k) => (
                  <li key={k} className="flex gap-2 text-xs text-gray-300 leading-relaxed"><span className="shrink-0 w-5 text-right text-gray-500">{k + 1}</span><span>{it}</span></li>
                ))}
              </ol>
            </div>
          ))}
        </div>
      )}

      <p className="text-[11px] text-white mt-3">
        Counts reconcile with the quotation: {plan.totals.map(t => `${t.qty}× ${t.name}`).join(', ')}.
        {' '}Rooms are read from the layout's labels, and from its walls where a room has no name (marked "from walls"); TV points only from labels — check the TV column above against the drawing before wiring.
      </p>
    </div>
  )
}

function RoomTable({ title, tag, rows, images }: { title: string; tag: string | null; rows: Array<{ device: string; qty: number; placement: string; sr?: number }>; images: Record<number, string> }) {
  return (
    <div className="rounded-xl border border-gray-800 bg-gray-950 p-3 min-w-0">
      <div className="flex items-center gap-2 mb-2">
        <h3 className="text-sm font-semibold text-white">{title}</h3>
        {tag && <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-800 text-white">{tag}</span>}
      </div>
      {rows.length === 0 ? <p className="text-xs text-white">Nothing quoted for this room.</p> : (
        <table className="w-full text-xs">
          <thead><tr className="text-left text-white"><th className="py-1 pr-2 font-medium">Device</th><th className="py-1 pr-2 font-medium">Qty</th><th className="py-1 font-medium">Placement</th></tr></thead>
          <tbody>
            {rows.map((d, i) => (
              <tr key={i} className="border-t border-gray-800 align-top">
                <td className="py-1.5 pr-2 text-white">
                  <div className="flex items-center gap-2">
                    {d.sr != null && images[d.sr] && (
                      <img src={images[d.sr]} alt="" className="w-9 h-9 shrink-0 rounded-md bg-white object-contain p-0.5" />
                    )}
                    <span>{d.device}</span>
                  </div>
                </td>
                <td className="py-1.5 pr-2 text-white">{d.qty}</td>
                <td className="py-1.5 text-white">{d.placement}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

/** The layout with draggable device badges on top. Positions are reported as fractions of the image. */
function MarkedLayout({ image, size, markers, onMove }: { image: string; size: { w: number; h: number }; markers: Marker[]; onMove: (key: string, x: number, y: number) => void }) {
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const drag = useRef<{ key: string; dx: number; dy: number } | null>(null)

  useEffect(() => {
    const el = box.current
    if (!el) return
    setWidth(el.clientWidth)
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const k = width / Math.max(size.w, size.h)      // screen px per image px
  const fs = Math.max(7, 10.5 * (Math.max(size.w, size.h) / 1500) * k)

  const onDown = (e: React.PointerEvent<HTMLDivElement>, m: Marker) => {
    const r = e.currentTarget.getBoundingClientRect()
    drag.current = { key: m.key, dx: e.clientX - r.left, dy: e.clientY - r.top }
    e.currentTarget.setPointerCapture(e.pointerId)
    e.preventDefault()
  }
  const onMoveEv = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current, el = box.current
    if (!d || !el) return
    const r = el.getBoundingClientRect()
    const x = Math.min(0.98, Math.max(0, (e.clientX - d.dx - r.left) / r.width))
    const y = Math.min(0.98, Math.max(0, (e.clientY - d.dy - r.top) / (r.width * (size.h / size.w))))
    onMove(d.key, x, y)
  }

  return (
    <div ref={box} className="relative w-full overflow-hidden rounded-xl border border-gray-800 bg-white select-none" style={{ aspectRatio: `${size.w} / ${size.h}` }}>
      <img src={image} alt="Layout" className="absolute inset-0 w-full h-full" draggable={false} />
      {markers.map(m => (
        <div key={m.key} onPointerDown={e => onDown(e, m)} onPointerMove={onMoveEv} onPointerUp={() => { drag.current = null }}
          className="absolute flex items-center gap-1 cursor-grab active:cursor-grabbing touch-none"
          style={{ left: `${(m.x / size.w) * 100}%`, top: `${(m.y / size.h) * 100}%`, fontSize: fs }}>
          {m.shape === 'dot'
            ? <span className="rounded-full shrink-0" style={{ background: m.color, width: 14 * (Math.max(size.w, size.h) / 1500) * k, height: 14 * (Math.max(size.w, size.h) / 1500) * k, border: '1.5px solid #fff' }} />
            : <span className="rounded font-bold text-white leading-none whitespace-nowrap" style={{ background: m.color, padding: '0.22em 0.45em' }}>{m.badge}</span>}
          <span className={`font-bold whitespace-nowrap leading-none ${m.shape === 'dot' ? 'absolute left-0 -top-[1.3em]' : ''}`} style={{ color: m.color, textShadow: '0 0 2px #fff, 0 0 2px #fff, 0 0 3px #fff, 0 0 3px #fff' }}>{m.label}</span>
        </div>
      ))}
    </div>
  )
}

/** One price table of the quotation, laid out the way the quotation prints it: its own columns, pictures and totals. */
function QuotationTable({ table }: { table: PriceTable }) {
  const imageCol = table.columns.findIndex(c => /image/i.test(c))
  // numbers (qty, rates, discounts, amounts) sit right-aligned like the printed quotation; text left
  const numeric = table.columns.map((_, k) => {
    const vals = table.rows.map(r => r.cells[k]).filter(Boolean)
    return vals.length > 0 && vals.every(v => /^[\d,.\s]+%?$/.test(v))
  })
  return (
    <div className="rounded-xl border border-gray-800 overflow-x-auto">
      {table.title && <div className="px-3 py-2 text-center text-sm font-semibold text-gray-100 bg-yellow-900/20 border-b border-gray-800">{table.title}</div>}
      <table className="w-full text-xs">
        <thead>
          {table.floorBands && table.floorBands.length > 0 && (
            <tr className="text-white bg-gray-950">
              <th colSpan={table.columns.length - table.floorBands.reduce((a, f) => a + f.span, 0)} />
              {table.floorBands.map((f, i) => (
                <th key={i} colSpan={f.span} className="px-2 py-1.5 font-semibold text-center border-x border-gray-800 bg-yellow-900/20">{f.label}</th>
              ))}
            </tr>
          )}
          <tr className="text-white bg-gray-950">
            {table.columns.map((c, k) => (
              <th key={k} className={`px-2 py-2 font-semibold border-b border-gray-800 ${numeric[k] ? 'text-right' : 'text-left'} ${k === imageCol ? 'text-center' : ''}`}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((r, i) => (
            <tr key={i} className="border-t border-gray-800 align-middle">
              {table.columns.map((_, k) => (
                <td key={k} className={`px-2 py-2 ${numeric[k] ? 'text-right tabular-nums text-white' : 'text-white'} ${k === imageCol ? 'text-center' : ''}`}>
                  {k === imageCol
                    ? (r.image ? <img src={r.image} alt="" className="inline-block w-12 h-12 rounded-md bg-white object-contain p-0.5" /> : null)
                    : r.cells[k]}
                </td>
              ))}
            </tr>
          ))}
          {table.summary.map(({ cells }, i) => (
            <tr key={`s${i}`} className={`border-t border-gray-800 font-semibold ${i === table.summary.length - 1 ? 'bg-yellow-900/15 text-white' : 'text-white'}`}>
              {cells.map((c, k) => (
                <td key={k} className={`px-2 py-2 ${/^[\d,.\s]+%?$/.test(c) ? 'text-right tabular-nums' : 'text-right'}`}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
