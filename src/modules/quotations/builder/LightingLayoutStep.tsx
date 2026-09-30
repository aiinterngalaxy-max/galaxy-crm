import { useState } from 'react'
import { Plus, Trash2, RefreshCw, Printer, ScanText, Lightbulb } from 'lucide-react'
import toast from 'react-hot-toast'
import {
  type LightingPlan, type LightingRoom, type RoomType, ROOM_TYPE_LABELS, STYLE_OPTIONS,
  suggestRoom, newRoom, regenerate, planTotals,
} from '../../../lib/lightingLayout'
import type { LayoutFacts, WiringInputs } from '../../../lib/wiringPlan'
import { WiringPlanPanel } from './WiringPlanPanel'

interface Props {
  plan: LightingPlan
  onChange: (plan: LightingPlan) => void
  customerName: string
  /** how the plan was read: the message under the header explains what to check */
  hasFloorPlan: boolean
  isImagePlan: boolean
  onReadNamesFromImage: () => Promise<void>
  /** the uploaded quotation + layout: when present the device placement plan is shown first */
  wiring: WiringInputs | null
  layoutFacts: LayoutFacts | null
  onWiringChange: (w: WiringInputs) => void
  layoutImage: string | null
}

type CountKey = 'main' | 'accent' | 'fan' | 'exhaust' | 'coveM' | 'switchboards'
const COLUMNS: Array<{ key: CountKey; label: string; hint: string; step?: number }> = [
  { key: 'main', label: 'Main lights', hint: 'Ceiling lights that light the room (COB / down / panel / general)' },
  { key: 'accent', label: 'Accent', hint: 'Pin spots / spot lights / cylinder' },
  { key: 'fan', label: 'Fans', hint: 'Ceiling fans' },
  { key: 'exhaust', label: 'Exhaust', hint: 'Exhaust fans' },
  { key: 'coveM', label: 'Cove (m)', hint: 'LED cove / strip / profile length in metres', step: 0.5 },
  { key: 'switchboards', label: 'Switch-boards', hint: 'Switchboards in the room' },
]

const clamp = (n: number, max = 99) => (Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : 0)

export function LightingLayoutStep({ plan, onChange, customerName, hasFloorPlan, isImagePlan, onReadNamesFromImage, wiring, layoutFacts, onWiringChange, layoutImage }: Props) {
  const [addName, setAddName] = useState('')
  const [addType, setAddType] = useState<RoomType>('bedroom')
  const [extraLabel, setExtraLabel] = useState('')
  const [reading, setReading] = useState(false)
  // with a quotation uploaded, only its own products are shown; the generic lighting suggestions (lights / fans / cove) are opt-in
  const [showSuggestions, setShowSuggestions] = useState(false)
  const totals = planTotals(plan)
  const style = STYLE_OPTIONS.find(s => s.id === plan.style)

  const setRoom = (id: string, patch: Partial<LightingRoom>) =>
    onChange({ ...plan, rooms: plan.rooms.map(r => (r.id === id ? { ...r, ...patch } : r)) })

  /** typing a count marks the room as hand-edited so Regenerate leaves it alone */
  const setCount = (id: string, key: CountKey, value: number) =>
    setRoom(id, { [key]: key === 'coveM' ? clamp(value, 999) : Math.round(clamp(value)), edited: true } as Partial<LightingRoom>)

  /** changing type or size recomputes the counts from the style, because the old counts no longer describe that room */
  const changeBasis = (r: LightingRoom, patch: Partial<Pick<LightingRoom, 'type' | 'sqft' | 'name'>>) => {
    const next = { ...r, ...patch }
    if (patch.name !== undefined && patch.type === undefined && patch.sqft === undefined) { setRoom(r.id, { name: patch.name }); return }
    const sizeSource = patch.sqft !== undefined ? 'manual' : r.sizeSource
    onChange({ ...plan, rooms: plan.rooms.map(x => (x.id === r.id ? suggestRoom({ id: r.id, name: next.name, type: next.type, sqft: next.sqft, sizeSource }, plan.style) : x)) })
  }

  const addRoom = () => {
    const name = addName.trim() || ROOM_TYPE_LABELS[addType]
    onChange({ ...plan, rooms: [...plan.rooms, newRoom(name, addType, plan.style)] })
    setAddName('')
  }

  const addExtra = () => {
    const label = extraLabel.trim()
    if (!label) return
    onChange({ ...plan, extras: [...plan.extras, { id: crypto.randomUUID(), label, qty: 1 }] })
    setExtraLabel('')
  }

  const handleRead = async () => {
    setReading(true)
    try { await onReadNamesFromImage() } finally { setReading(false) }
  }

  const printPlan = () => {
    const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string))
    const rows = plan.rooms.map(r => `<tr><td>${esc(r.name)}</td><td>${esc(ROOM_TYPE_LABELS[r.type])}</td><td>${r.sqft}</td><td>${r.main}</td><td>${r.accent}</td><td>${r.fan}</td><td>${r.exhaust}</td><td>${r.coveM}</td><td>${r.switchboards}</td></tr>`).join('')
    const extras = plan.extras.map(e => `<tr><td colspan="8">${esc(e.label)}</td><td>${e.qty}</td></tr>`).join('')
    const html = `<!DOCTYPE html><html><head><title>Lighting layout — ${esc(customerName || 'Quotation')}</title>
      <style>body{font-family:Arial,sans-serif;padding:24px;color:#0f172a}table{border-collapse:collapse;width:100%}td,th{border:1px solid #cbd5e1;padding:6px 8px;font-size:13px;text-align:left}th{background:#f1f5f9}</style></head><body>
      <h2>Lighting &amp; electrical layout — ${esc(customerName || '')}</h2>
      <p style="color:#64748b;font-size:12px">Style: ${esc(style?.label || plan.style)}. Proposal for discussion — counts to be confirmed against the approved drawing.</p>
      <table><tr><th>Room</th><th>Type</th><th>Sq ft</th><th>Main</th><th>Accent</th><th>Fans</th><th>Exhaust</th><th>Cove m</th><th>Switchboards</th></tr>${rows}
      <tr><th colspan="3">Total</th><th>${totals.main}</th><th>${totals.accent}</th><th>${totals.fan}</th><th>${totals.exhaust}</th><th>${totals.coveM}</th><th>${totals.switchboards}</th></tr>${extras}</table></body></html>`
    const win = window.open('', '_blank')
    if (win) { win.document.write(html); win.document.close() } else toast.error('Pop-up blocked — allow pop-ups to print')
  }

  return (
    <div className="max-w-6xl mx-auto px-6 py-6 space-y-5">
      {wiring && <WiringPlanPanel wiring={wiring} layoutFacts={layoutFacts} onChange={onWiringChange} customerName={customerName} layoutImage={layoutImage} />}
      {wiring && !showSuggestions && (
        <button type="button" onClick={() => setShowSuggestions(true)} className="text-xs text-gray-500 hover:text-gray-300 underline">
          Also show generic lighting suggestions (main lights, fans, cove — not from the quotation)
        </button>
      )}
      {(!wiring || showSuggestions) && <>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h3 className="text-base font-semibold text-gray-200 flex items-center gap-2"><Lightbulb className="w-4 h-4 text-amber-400" /> Lighting &amp; electrical layout</h3>
          <p className="text-xs text-gray-500 mt-1 max-w-2xl">
            A proposal per room, worked out from room size and the style below. Every number is editable — add or remove rooms and items
            wherever the plan or the client needs something different. Room sizes marked “typical” were not printed on the plan: please enter the real size.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={printPlan} disabled={plan.rooms.length === 0}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium text-gray-300 border border-gray-700 hover:bg-gray-800 disabled:opacity-40">
            <Printer className="w-3.5 h-3.5" /> Print
          </button>
        </div>
      </div>

      <div className="grid md:grid-cols-[minmax(0,320px)_1fr] gap-4 items-start">
        <div>
          <label className="form-label mb-1">Lighting style</label>
          <select className="form-input" value={plan.style} onChange={e => onChange({ ...plan, style: e.target.value })}>
            {STYLE_OPTIONS.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
          </select>
        </div>
        <div className="flex items-end gap-3">
          <button onClick={() => { onChange(regenerate(plan, plan.style)); toast.success('Rooms you have not edited were recalculated') }}
            disabled={plan.rooms.length === 0}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium text-indigo-300 border border-indigo-800/50 hover:bg-indigo-900/20 disabled:opacity-40">
            <RefreshCw className="w-3.5 h-3.5" /> Recalculate with this style
          </button>
          <p className="text-[11px] text-gray-500 max-w-md">{style?.description} Rooms you edited by hand are left as they are.</p>
        </div>
      </div>

      {plan.rooms.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-gray-800 p-8 text-center">
          <p className="text-sm font-semibold text-gray-300 mb-1">
            {hasFloorPlan ? 'No room names could be read from this plan' : 'No floor plan uploaded'}
          </p>
          <p className="text-xs text-gray-500 mb-4">Add the rooms yourself below{isImagePlan ? ', or let the CRM try to read the names from the image.' : '.'}</p>
          {isImagePlan && (
            <button onClick={handleRead} disabled={reading}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-indigo-600 text-white hover:bg-indigo-500 disabled:opacity-60">
              <ScanText className="w-3.5 h-3.5" /> {reading ? 'Reading… (can take up to a minute)' : 'Read room names from the image'}
            </button>
          )}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-gray-800">
          <table className="w-full text-sm">
            <thead className="bg-gray-900 text-[11px] uppercase tracking-wider text-gray-500">
              <tr>
                <th className="text-left px-3 py-2 min-w-[150px]">Room</th>
                <th className="text-left px-2 py-2 min-w-[140px]">Type</th>
                <th className="text-left px-2 py-2 min-w-[90px]">Sq ft</th>
                {COLUMNS.map(c => <th key={c.key} title={c.hint} className="px-2 py-2 text-center">{c.label}</th>)}
                <th className="w-8" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800">
              {plan.rooms.map(r => (
                <tr key={r.id} className="bg-gray-950/40">
                  <td className="px-3 py-1.5">
                    <input className="form-input py-1" value={r.name} onChange={e => changeBasis(r, { name: e.target.value })} />
                  </td>
                  <td className="px-2 py-1.5">
                    <select className="form-input py-1" value={r.type} onChange={e => changeBasis(r, { type: e.target.value as RoomType })}>
                      {(Object.keys(ROOM_TYPE_LABELS) as RoomType[]).map(t => <option key={t} value={t}>{ROOM_TYPE_LABELS[t]}</option>)}
                    </select>
                  </td>
                  <td className="px-2 py-1.5">
                    <input type="number" min={1} className="form-input py-1 w-20" value={r.sqft}
                      onChange={e => changeBasis(r, { sqft: Math.max(1, Math.round(Number(e.target.value) || 1)) })} />
                    <span className={`block text-[10px] mt-0.5 ${r.sizeSource === 'default' ? 'text-amber-500' : 'text-gray-600'}`}>
                      {r.sizeSource === 'plan' ? 'from plan' : r.sizeSource === 'manual' ? 'entered' : 'typical — check'}
                    </span>
                  </td>
                  {COLUMNS.map(c => (
                    <td key={c.key} className="px-1 py-1.5 text-center">
                      <input type="number" min={0} step={c.step || 1} className={`form-input py-1 w-16 text-center ${r.edited ? 'border-indigo-700/60' : ''}`}
                        value={r[c.key]} onChange={e => setCount(r.id, c.key, Number(e.target.value))} />
                    </td>
                  ))}
                  <td className="px-2 text-center">
                    <button title="Remove room" onClick={() => onChange({ ...plan, rooms: plan.rooms.filter(x => x.id !== r.id) })}
                      className="text-gray-600 hover:text-red-400"><Trash2 className="w-4 h-4" /></button>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot className="bg-gray-900 text-gray-200 font-semibold">
              <tr>
                <td className="px-3 py-2" colSpan={3}>Total</td>
                <td className="text-center">{totals.main}</td><td className="text-center">{totals.accent}</td>
                <td className="text-center">{totals.fan}</td><td className="text-center">{totals.exhaust}</td>
                <td className="text-center">{totals.coveM}</td><td className="text-center">{totals.switchboards}</td><td />
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      <div className="flex flex-wrap items-end gap-2">
        <div>
          <label className="form-label mb-1">Add a room</label>
          <div className="flex gap-2">
            <input className="form-input" placeholder="Room name (optional)" value={addName} onChange={e => setAddName(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') addRoom() }} />
            <select className="form-input" value={addType} onChange={e => setAddType(e.target.value as RoomType)}>
              {(Object.keys(ROOM_TYPE_LABELS) as RoomType[]).map(t => <option key={t} value={t}>{ROOM_TYPE_LABELS[t]}</option>)}
            </select>
            <button onClick={addRoom} className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium text-indigo-300 border border-indigo-800/50 hover:bg-indigo-900/20 shrink-0">
              <Plus className="w-3.5 h-3.5" /> Add room
            </button>
          </div>
        </div>
        {isImagePlan && plan.rooms.length > 0 && (
          <button onClick={handleRead} disabled={reading}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium text-gray-300 border border-gray-700 hover:bg-gray-800 disabled:opacity-60">
            <ScanText className="w-3.5 h-3.5" /> {reading ? 'Reading…' : 'Read more names from the image'}
          </button>
        )}
      </div>

      <div>
        <label className="form-label mb-1">Extra items (anything not in the table)</label>
        {plan.extras.length > 0 && (
          <div className="space-y-1.5 mb-2">
            {plan.extras.map(e => (
              <div key={e.id} className="flex items-center gap-2">
                <input className="form-input flex-1 py-1" value={e.label}
                  onChange={ev => onChange({ ...plan, extras: plan.extras.map(x => (x.id === e.id ? { ...x, label: ev.target.value } : x)) })} />
                <input type="number" min={0} className="form-input w-20 py-1 text-center" value={e.qty}
                  onChange={ev => onChange({ ...plan, extras: plan.extras.map(x => (x.id === e.id ? { ...x, qty: Math.round(clamp(Number(ev.target.value))) } : x)) })} />
                <button title="Remove" onClick={() => onChange({ ...plan, extras: plan.extras.filter(x => x.id !== e.id) })} className="text-gray-600 hover:text-red-400">
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="flex gap-2 max-w-xl">
          <input className="form-input" placeholder="e.g. Chandelier point in dining, Wall light near staircase" value={extraLabel}
            onChange={e => setExtraLabel(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') addExtra() }} />
          <button onClick={addExtra} className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium text-indigo-300 border border-indigo-800/50 hover:bg-indigo-900/20 shrink-0">
            <Plus className="w-3.5 h-3.5" /> Add
          </button>
        </div>
      </div>
      </>}
    </div>
  )
}
