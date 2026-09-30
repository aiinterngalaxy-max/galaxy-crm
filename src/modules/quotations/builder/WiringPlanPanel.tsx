import { useMemo } from 'react'
import { Printer, Tv, AlertTriangle } from 'lucide-react'
import { buildWiringPlan, type LayoutFacts, type WiringInputs } from '../../../lib/wiringPlan'

interface Props {
  wiring: WiringInputs
  layoutFacts: LayoutFacts | null
  onChange: (w: WiringInputs) => void
  customerName: string
}

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string))

const RULES = [
  'A 2M 4Gang at the entrance of every room',
  'Sockets on both the left and right of every bed',
  'IR directly under the TV — beside the bed (left/right) when the room has no TV',
  'VDP (and main lock) at the entrance of the main door',
  'Living room: sockets where the sofa is',
]

/** Device placement plan: where each module of the quotation goes in each room of the layout. */
export function WiringPlanPanel({ wiring, layoutFacts, onChange, customerName }: Props) {
  const plan = useMemo(() => buildWiringPlan(wiring, layoutFacts), [wiring, layoutFacts])
  const layoutRooms = layoutFacts?.rooms.filter(r => r.type === 'living' || r.type === 'bedroom' || r.type === 'dining' || r.type === 'other') || []

  const setNum = (key: 'curtain' | 'lock', v: number) => onChange({ ...wiring, [key]: Math.max(0, Math.min(20, Number.isFinite(v) ? Math.round(v) : 0)) })

  const print = () => {
    const room = (r: typeof plan.rooms[number]) => `<h3>${esc(r.name)}</h3><table><tr><th>Device</th><th>Qty</th><th>Placement</th></tr>${
      r.devices.map(d => `<tr><td>${esc(d.device)}</td><td>${d.qty}</td><td>${esc(d.placement)}</td></tr>`).join('')}</table>`
    const html = `<!DOCTYPE html><html><head><title>Device placement — ${esc(customerName || 'Quotation')}</title>
      <style>body{font-family:Arial,sans-serif;padding:24px;color:#0f172a}h1{font-size:20px;margin:0 0 4px}h3{margin:18px 0 6px;font-size:15px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #cbd5e1;padding:6px 8px;font-size:13px;text-align:left}th{background:#f1f5f9}.rules{background:#fef9e7;border:1px solid #e9d8a6;padding:8px 12px;font-size:12px;margin:12px 0}.foot{color:#64748b;font-size:11px;margin-top:16px}</style></head><body>
      <h1>Device placement plan — ${esc(customerName || '')}</h1>
      <div class="rules"><b>Placement rules applied:</b> ${RULES.map(esc).join(' · ')}.</div>
      <h3>Main entrance</h3><table><tr><th>Device</th><th>Qty</th><th>Placement</th></tr>${plan.entrance.map(d => `<tr><td>${esc(d.device)}</td><td>${d.qty}</td><td>${esc(d.placement)}</td></tr>`).join('')}</table>
      ${plan.rooms.map(room).join('')}
      <p class="foot">Counts reconcile with the quotation: ${plan.totals.map(t => `${t.qty}× ${esc(t.name)}`).join(', ')}. Positions are read from the layout's text labels — confirm TV points against the drawing before wiring.</p>
      </body></html>`
    const w = window.open('', '_blank')
    if (!w) return
    w.document.write(html); w.document.close(); w.focus(); w.print()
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
        <button type="button" onClick={print} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-indigo-400 border border-indigo-800/40 hover:bg-indigo-900/20 transition-colors shrink-0">
          <Printer className="w-3.5 h-3.5" /> Print / PDF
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
