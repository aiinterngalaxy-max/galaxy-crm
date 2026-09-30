import { useEffect, useMemo, useState } from 'react'
import { Download, Tv, AlertTriangle } from 'lucide-react'
import toast from 'react-hot-toast'
import { buildWiringPlan, type LayoutFacts, type WiringInputs } from '../../../lib/wiringPlan'
import { computeMarkers, renderMarkedLayout, buildWiringPdf } from '../../../lib/wiringMarkup'

interface Props {
  wiring: WiringInputs
  layoutFacts: LayoutFacts | null
  onChange: (w: WiringInputs) => void
  customerName: string
  /** the uploaded layout image (page 1 of the layout PDF) the devices are drawn on */
  layoutImage: string | null
}

const RULES = [
  'A 2M 4Gang at the entrance of every room',
  'Sockets on both the left and right of every bed',
  'IR directly under the TV — beside the bed (left/right) when the room has no TV',
  'VDP (and main lock) at the entrance of the main door',
  'Living room: sockets where the sofa is',
]

/** Device placement plan: where each module of the quotation goes in each room of the layout. */
export function WiringPlanPanel({ wiring, layoutFacts, onChange, customerName, layoutImage }: Props) {
  const plan = useMemo(() => buildWiringPlan(wiring, layoutFacts), [wiring, layoutFacts])
  const layoutRooms = layoutFacts?.rooms.filter(r => r.type === 'living' || r.type === 'bedroom' || r.type === 'dining' || r.type === 'other') || []

  const setNum = (key: 'curtain' | 'lock', v: number) => onChange({ ...wiring, [key]: Math.max(0, Math.min(20, Number.isFinite(v) ? Math.round(v) : 0)) })

  const [marked, setMarked] = useState<{ dataUrl: string; width: number; height: number } | null>(null)
  const [downloading, setDownloading] = useState(false)

  useEffect(() => {
    if (!layoutImage || !layoutFacts) { setMarked(null); return }
    let alive = true
    renderMarkedLayout(layoutImage, (w, h) => computeMarkers(plan, layoutFacts, wiring.matrix, w, h))
      .then(m => { if (alive) setMarked(m) })
      .catch(() => { if (alive) setMarked(null) })
    return () => { alive = false }
  }, [layoutImage, layoutFacts, plan, wiring.matrix])

  const download = async () => {
    setDownloading(true)
    try {
      const blob = await buildWiringPdf({ marked, plan, matrix: wiring.matrix, customer: customerName, hasLayout: !!layoutFacts })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${(customerName || 'Quotation').replace(/[^\w-]+/g, '_')}_device_placement.pdf`
      document.body.appendChild(a); a.click(); a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 5000)
    } catch (err) {
      console.error(err)
      toast.error('Could not build the PDF')
    } finally {
      setDownloading(false)
    }
  }

  return (
    <div className="rounded-2xl border border-indigo-800/40 bg-gray-900 p-5 mb-6">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div>
          <h2 className="text-base font-bold text-gray-100">Device placement plan</h2>
          <p className="text-xs text-gray-500 mt-0.5">
            From <span className="text-gray-400">{wiring.fileName}</span>{layoutFacts ? ' and your layout' : ' — upload the layout PDF for TV / room detection'}
          </p>
        </div>
        <button type="button" onClick={download} disabled={downloading} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 text-white hover:bg-indigo-500 disabled:opacity-60 transition-colors shrink-0">
          <Download className="w-3.5 h-3.5" /> {downloading ? 'Building…' : 'Download PDF'}
        </button>
      </div>

      <div className="rounded-xl bg-yellow-900/10 border border-yellow-800/30 px-3 py-2 mb-4 text-[11px] text-yellow-200/80">
        <b>Placement rules applied:</b> {RULES.join(' · ')}.
      </div>

      {plan.warnings.length > 0 && (
        <div className="rounded-xl bg-red-900/10 border border-red-800/30 px-3 py-2 mb-4 text-[11px] text-red-300 flex gap-2">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" /><div>{plan.warnings.map(w => <p key={w}>{w}</p>)}</div>
        </div>
      )}

      {marked && (
        <figure className="mb-4">
          <img src={marked.dataUrl} alt="Layout with the devices marked on it" className="w-full rounded-xl border border-gray-800 bg-white" />
          <figcaption className="text-[11px] text-gray-500 mt-1.5">Positions on the plan are indicative; final positions are set on site. The PDF has this page plus the quotation table.</figcaption>
        </figure>
      )}

      {/* room set-up: which layout room each quotation column is, and whether it has a TV */}
      <div className="mb-4 overflow-x-auto">
        <table className="w-full text-xs">
          <thead><tr className="text-left text-gray-500"><th className="py-1 pr-3 font-medium">Quotation column</th><th className="py-1 pr-3 font-medium">Layout room</th><th className="py-1 font-medium">TV point in this room</th></tr></thead>
          <tbody>
            {plan.rooms.map(r => (
              <tr key={r.column} className="border-t border-gray-800">
                <td className="py-1.5 pr-3 text-gray-300">{r.column}</td>
                <td className="py-1.5 pr-3">
                  {layoutRooms.length > 0 ? (
                    <select className="form-input !py-1 !text-xs" value={r.layoutRoomId || ''}
                      onChange={e => onChange({ ...wiring, map: { ...wiring.map, [r.column]: e.target.value }, tv: Object.fromEntries(Object.entries(wiring.tv).filter(([k]) => k !== r.column)) })}>
                      <option value="">— not matched —</option>
                      {layoutRooms.map(lr => <option key={lr.id} value={lr.id}>{lr.name}</option>)}
                    </select>
                  ) : <span className="text-gray-600">no layout uploaded</span>}
                </td>
                <td className="py-1.5">
                  <label className="inline-flex items-center gap-1.5 text-gray-300 cursor-pointer">
                    <input type="checkbox" checked={r.hasTv} onChange={e => onChange({ ...wiring, tv: { ...wiring.tv, [r.column]: e.target.checked } })} />
                    <Tv className="w-3.5 h-3.5 text-gray-500" />
                    <span className="text-gray-500">{r.tvSource === 'layout' ? 'from layout' : r.tvSource === 'manual' ? 'set by you' : 'assumed'}</span>
                  </label>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <RoomTable title="Main entrance" tag={null} rows={plan.entrance} />
        {plan.rooms.map(r => (
          <RoomTable key={r.column} title={r.name} tag={r.type === 'bedroom' ? (r.hasTv ? 'TV point marked' : 'no TV point') : null} rows={r.devices} />
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-4 mt-4 text-xs text-gray-400">
        <label className="flex items-center gap-2">Curtain motors
          <input type="number" min={0} className="form-input !w-16 !py-1 !text-xs" value={wiring.curtain} onChange={e => setNum('curtain', Number(e.target.value))} />
        </label>
        <label className="flex items-center gap-2">Main door locks
          <input type="number" min={0} className="form-input !w-16 !py-1 !text-xs" value={wiring.lock} onChange={e => setNum('lock', Number(e.target.value))} />
        </label>
      </div>

      <p className="text-[11px] text-gray-500 mt-3">
        Counts reconcile with the quotation: {plan.totals.map(t => `${t.qty}× ${t.name}`).join(', ')}.
        {' '}Rooms and TV points are read from the layout's text labels, not the drawing itself — check the TV column above against the drawing before wiring.
      </p>
    </div>
  )
}

function RoomTable({ title, tag, rows }: { title: string; tag: string | null; rows: Array<{ device: string; qty: number; placement: string }> }) {
  return (
    <div className="rounded-xl border border-gray-800 bg-gray-950 p-3 min-w-0">
      <div className="flex items-center gap-2 mb-2">
        <h3 className="text-sm font-semibold text-gray-200">{title}</h3>
        {tag && <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-800 text-gray-400">{tag}</span>}
      </div>
      {rows.length === 0 ? <p className="text-xs text-gray-600">Nothing quoted for this room.</p> : (
        <table className="w-full text-xs">
          <thead><tr className="text-left text-gray-500"><th className="py-1 pr-2 font-medium">Device</th><th className="py-1 pr-2 font-medium">Qty</th><th className="py-1 font-medium">Placement</th></tr></thead>
          <tbody>
            {rows.map((d, i) => (
              <tr key={i} className="border-t border-gray-800 align-top">
                <td className="py-1.5 pr-2 text-gray-300">{d.device}</td>
                <td className="py-1.5 pr-2 text-gray-400">{d.qty}</td>
                <td className="py-1.5 text-gray-400">{d.placement}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
