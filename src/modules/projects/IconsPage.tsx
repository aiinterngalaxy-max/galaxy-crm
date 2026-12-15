import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
import { ArrowLeft, Check, Download, Minus, Plus, Search, ShoppingCart, Trash2, X } from 'lucide-react'
import toast from 'react-hot-toast'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { useGoBack } from '../../hooks/useGoBack'
import { cn } from '../../lib/utils'
import {
  STEP_LABELS, stepOrder, stepAfter, stepBefore, stepLabel, stepTitle, ELYSIA_SOCKETS, setSocketQty, socketSummary, hasTouchSocket, PANELS, materialsFor, sizesFor, technologiesFor, colorsFor, elysiaTouches, autoTouches, AUTO_TOUCHES, elysiaSlabs, elysiaTri, elysiaColumns, moduleCount,
  EMPTY_WIZARD, accessoriesFor, tabsFor, placeAccessory, removeAccessory, isStepValid, caption, clearStep,
  accessorySummary, computePrice, rupees, type Wizard,
} from './icons/iconsData'
import { iconsCsv, iconGroups, iconSetsFor, iconTabsFor, type PanelIcon } from './icons/iconLibrary'
import { buildIconChartPdf, groupBy, keyIds, loadLabel } from './icons/iconChartPdf'
import { PanelPreview, previewToPng } from './icons/PanelPreview'
import { clientKey, loadCart, storeCart, type CartItem } from './icons/iconCart'
import { pickClientName } from './icons/clientName'
import { fetchClientName } from './icons/fetchClientName'

const LAST = STEP_LABELS.length - 1
const ROOMS = ['Living', 'Bedroom', 'Master Bedroom', 'Kitchen', 'Pooja', 'Dining', 'Balcony']

/** Room dropdown with an "Other" choice that opens a box to type any room name. */
function RoomPicker({ value, onChange, extra = [], onDone }: {
  value: string; onChange: (v: string) => void; extra?: string[]
  /** when set, a typed room name is applied once typing is finished (the cart regroups on every change) */
  onDone?: boolean
}) {
  const options = [...new Set([...ROOMS, ...extra])]
  const [other, setOther] = useState(false)
  const [typed, setTyped] = useState<string | null>(null)
  const finish = () => {
    if (typed === null) return
    if (typed.trim()) onChange(typed.trim())
    setTyped(null)
    setOther(false)
  }
  const custom = other || (!!value && !options.includes(value))
  return (
    <div className="space-y-1.5">
      <select
        className="form-input text-sm w-full" value={custom ? '__other' : value}
        onChange={e => { setTyped(null); if (e.target.value === '__other') { setOther(true); if (!onDone) onChange('') } else { setOther(false); onChange(e.target.value) } }}
      >
        <option value="">Select room…</option>
        {options.map(r => <option key={r} value={r}>{r}</option>)}
        <option value="__other">Other…</option>
      </select>
      {custom && (
        <input
          className="form-input text-sm w-full" placeholder="Type the room / area name" autoFocus={other}
          value={onDone ? typed ?? (other ? '' : value) : value}
          onChange={e => (onDone ? setTyped(e.target.value) : onChange(e.target.value))}
          onBlur={onDone ? finish : undefined}
          onKeyDown={onDone ? e => { if (e.key === 'Enter') finish() } : undefined}
        />
      )}
    </div>
  )
}
// ─── small building blocks ─────────────────────────────────────────────────────

function OptionCard({ label, children, selected, onClick, fill, dark }: {
  label?: string; children: ReactNode; selected: boolean; onClick: () => void; fill?: string; dark?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={fill ? { background: fill } : undefined}
      className={cn(
        'min-w-[170px] px-5 py-3 rounded-xl border text-left transition-colors',
        !fill && 'bg-gray-900',
        selected ? 'border-yellow-500 ring-1 ring-yellow-500' : 'border-gray-800 hover:border-gray-600',
      )}
    >
      {label && <div className={cn('text-[11px]', fill ? (dark ? 'text-gray-300' : 'text-gray-600') : 'text-gray-500')}>{label}</div>}
      <div className={cn('text-xl font-bold', fill ? (dark ? 'text-white' : 'text-gray-900') : 'text-gray-100')}>{children}</div>
    </button>
  )
}

function Tabs({ items, value, onChange }: { items: string[]; value: string; onChange: (v: string) => void }) {
  return (
    <div className="flex flex-wrap gap-x-5 border-b border-gray-800">
      {items.map(t => (
        <button
          key={t}
          type="button"
          onClick={() => onChange(t)}
          className={cn('pb-2 text-sm font-medium -mb-px border-b-2 transition-colors',
            value === t ? 'text-yellow-400 border-yellow-500' : 'text-gray-500 border-transparent hover:text-gray-300')}
        >
          {t}
        </button>
      ))}
    </div>
  )
}

function MiniLayout({ cols, rows }: { cols: number; rows: number }) {
  return (
    <div className="grid gap-0.5" style={{ gridTemplateColumns: `repeat(${cols}, 14px)` }}>
      {Array.from({ length: cols * rows }, (_, i) => <div key={i} className="h-3.5 border border-red-500 rounded-[2px]" />)}
    </div>
  )
}

/** 4 / 8 Touch: each slab is one box with a dot in each corner, like the real plate */
function MiniSlabs({ slabs }: { slabs: number }) {
  const dot = 'absolute w-1 h-1 rounded-full bg-red-500'
  return (
    <div className="flex flex-col gap-0.5">
      {Array.from({ length: slabs }, (_, i) => (
        <div key={i} className={`relative border border-red-500 rounded-[2px] ${slabs === 1 ? 'w-8 h-8' : 'w-12 h-6'}`}>
          <span className={`${dot} top-0.5 left-0.5`} /><span className={`${dot} top-0.5 right-0.5`} />
          <span className={`${dot} bottom-0.5 left-0.5`} /><span className={`${dot} bottom-0.5 right-0.5`} />
        </div>
      ))}
    </div>
  )
}

/** 6 Touch: three tall slabs, a dot at the top and bottom of each */
function MiniColumns({ cols }: { cols: number }) {
  const dot = 'w-1 h-1 rounded-full bg-red-500'
  return (
    <div className="flex gap-0.5">
      {Array.from({ length: cols }, (_, i) => (
        <div key={i} className="w-3 h-8 border border-red-500 rounded-[2px] flex flex-col items-center justify-between py-1">
          <span className={dot} /><span className={dot} />
        </div>
      ))}
    </div>
  )
}

/** 1 / 2 / 3 Touch: a square split into 1, 2 tall halves, or 2 left + 1 tall right */
function MiniTri({ n }: { n: number }) {
  const box = 'border border-red-500 rounded-[2px]'
  return (
    <div className="grid gap-0.5 w-8 h-8" style={{ gridTemplateColumns: n === 1 ? '1fr' : '1fr 1fr', gridTemplateRows: n === 3 ? '1fr 1fr' : '1fr' }}>
      {n === 3 ? (
        <>
          <div className={box} />
          <div className={box} style={{ gridRow: '1 / 3', gridColumn: 2 }} />
          <div className={box} />
        </>
      ) : Array.from({ length: n }, (_, i) => <div key={i} className={box} />)}
    </div>
  )
}

function Stepper({ step, reached, w, onGo }: { step: number; reached: number; w: Wizard; onGo: (i: number) => void }) {
  // Any step already visited can be reopened, as long as every step before it is still complete.
  const order = stepOrder(w.panel)
  const at = order.indexOf(step)
  const end = order.length - 1
  const invalidAt = order.findIndex(id => id !== LAST && !isStepValid(id, w))
  const firstInvalid = invalidAt === -1 ? end : invalidAt
  const limit = Math.min(reached, firstInvalid)
  return (
    <div className="overflow-x-auto pb-1">
      <div className="flex items-start min-w-[640px]">
        {order.map((i, pos) => {
          const label = stepLabel(i, w.panel)
          const done = pos <= limit && i !== step && pos < firstInvalid
          const canGo = pos <= limit && i !== step
          const cap = done ? caption(i, w) : ''
          return (
            <div key={label} className="flex-1 flex flex-col items-center relative">
              <div className="h-4 text-[10px] text-yellow-400 truncate max-w-[90px]">{cap}</div>
              <div className="flex items-center w-full">
                <div className={cn('flex-1 h-0.5', pos === 0 ? 'bg-transparent' : pos <= at ? 'bg-yellow-600' : 'bg-gray-800')} />
                <button
                  type="button"
                  disabled={!canGo}
                  onClick={() => onGo(i)}
                  className={cn('w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold shrink-0',
                    i === step ? 'bg-yellow-600 text-white' : done ? 'bg-yellow-700 text-white' : 'bg-gray-800 text-gray-500')}
                  aria-label={`Step ${pos + 1}: ${label}`}
                >
                  {done ? <Check className="w-4 h-4" /> : pos + 1}
                </button>
                <div className={cn('flex-1 h-0.5', pos === end ? 'bg-transparent' : pos < at ? 'bg-yellow-600' : 'bg-gray-800')} />
              </div>
              <div className={cn('mt-1 text-[11px]', i === step ? 'text-gray-100 font-medium' : 'text-gray-500')}>{label}</div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ─── page ──────────────────────────────────────────────────────────────────────

const MANUAL = '__manual__'

export function IconsPage() {
  const projectId = useSearchParams()[0].get('project') ?? ''
  // remount per project so nothing typed for one client carries over to the next
  return <IconsBuilder key={projectId} projectId={projectId} />
}

function IconsBuilder({ projectId }: { projectId: string }) {
  const goBack = useGoBack('/projects')
  const [step, setStep] = useState(0)
  const [reached, setReached] = useState(0)
  const [w, setW] = useState<Wizard>(EMPTY_WIZARD)
  useEffect(() => { setReached(r => Math.max(r, stepOrder(w.panel).indexOf(step))) }, [step]) // eslint-disable-line react-hooks/exhaustive-deps
  const [autoNext, setAutoNext] = useState(false)
  // size whose variant is typed by hand instead of picked from the list
  const [manualSize, setManualSize] = useState<string | null>(null)
  const [cart, setCart] = useState<CartItem[]>(() => loadCart(projectId))
  const saveCart = (next: CartItem[]) => {
    setCart(next)
    storeCart(projectId, next)
  }
  const cartCount = cart.reduce((n, c) => n + c.w.qty, 0)
  // shown room by room, in the same order as the downloaded chart
  const cartRooms = groupBy(cart, c => c.w.area)
  const cartNumber = new Map(cartRooms.flatMap(r => r.items).map((c, i) => [c.id, i + 1]))
  const [accTab, setAccTab] = useState<number | null>(null)
  const [iconTab, setIconTab] = useState('')
  const [iconSearch, setIconSearch] = useState('')
  const [pickedIcon, setPickedIcon] = useState<PanelIcon | null>(null)
  const [showNote, setShowNote] = useState(false)
  // opened from a project: its client name is filled in automatically
  const fromProject = (useLocation().state as { client?: string } | null)?.client?.trim()
  const [client, setClient] = useState(() => {
    const passed = pickClientName(fromProject)
    if (passed) { try { localStorage.setItem(clientKey(projectId), passed) } catch { /* ignore */ } return passed }
    try { return pickClientName(localStorage.getItem(clientKey(projectId))) } catch { return '' }
  })
  // nothing usable was handed over: read the name from the project itself
  useEffect(() => {
    if (!projectId || client) return
    fetchClientName(projectId)
      .then(name => { if (name) setClient(c => c || name) })
      .catch(() => toast.error('Could not read the client name — type it in the box', { id: 'client' }))
  }, [projectId]) // eslint-disable-line react-hooks/exhaustive-deps
  const [busy, setBusy] = useState(false)
  const [cartOpen, setCartOpen] = useState(false)
  const advance = useRef<ReturnType<typeof setTimeout> | null>(null)

  const valid = isStepValid(step, w)
  const price = computePrice(w)

  const say = (msg: string) => toast.success(msg, { id: 'pick' })
  const set = (patch: Partial<Wizard>, msg?: string, canAdvance = true) => {
    setW(prev => ({ ...prev, ...patch }))
    if (msg) say(msg)
    if (autoNext && canAdvance && step < LAST) {
      if (advance.current) clearTimeout(advance.current)
      advance.current = setTimeout(() => setStep(s => stepAfter(s, patch.panel ?? w.panel)), 350)
    }
  }
  /** click again to deselect */
  const toggle = (key: 'panel' | 'material' | 'color' | 'technology', value: string, label: string) =>
    key === 'panel' ? pickPanel(value)
    : key === 'material' && w.material !== value ? (setPickedIcon(null), setIconTab(''), set({ material: value, icons: {}, color: colorsFor(w.panel, value).some(c => c.name === w.color) ? w.color : '', technology: technologiesFor(w.panel, value).includes(w.technology) ? w.technology : '' }, `${label} selected: ${value}`))
    : w[key] === value ? setW(p => ({ ...p, [key]: '' })) : set({ [key]: value } as Partial<Wizard>, `${label} selected: ${value}`)

  /** a different panel has its own materials and sizes, so everything chosen after it is reset */
  const pickPanel = (value: string) => {
    if (w.panel === value) { setW(p => ({ ...p, panel: '' })); return }
    setW(p => ({ ...p, panel: value, material: '', size: '', sizeVariant: '', accessories: [], icons: {}, socket: '', sockets: {} }))
    setReached(0)
    setAccTab(null)
    say(`Panel selected: ${value}`)
    if (autoNext) {
      if (advance.current) clearTimeout(advance.current)
      advance.current = setTimeout(() => setStep(s => stepAfter(s, value)), 350)
    }
  }

  const pickSize = (value: string, variants: string[]) => {
    if (w.size === value) return
    setManualSize(null)
    // a different size has a different number of slots, so what was placed no longer applies
    setW(p => ({ ...p, size: value, sizeVariant: variants[0] ?? value, accessories: p.panel === 'Elysia' ? elysiaTouches(value) : [], icons: {} }))
    setAccTab(null)
    say(`Size selected: ${value}`)
    if (autoNext && !variants.length) {
      if (advance.current) clearTimeout(advance.current)
      advance.current = setTimeout(() => setStep(stepAfter(2, w.panel)), 350)
    }
  }

  // a Touch Panel has no Accessories step: its touches are filled in from the size (and the socket choice)
  useEffect(() => {
    if (w.panel !== 'Touch Panel' || !w.size) return
    const next = autoTouches(w.size, w.sizeVariant)
    setW(p => {
      if (p.panel !== 'Touch Panel') return p
      if (p.accessories.length && p.accessories[0].id !== AUTO_TOUCHES) return p // a saved panel keeps its own layout
      const same = p.accessories.length === next.length && p.accessories.every((a, i) => a.keys === next[i].keys && a.span === next[i].span)
      if (same) return p
      const icons = Object.fromEntries(Object.entries(p.icons).filter(([k]) => next[0] && k.startsWith(`${AUTO_TOUCHES}:`) && Number(k.split(':')[1]) < next[0].keys))
      return { ...p, accessories: next, icons }
    })
  }, [w.panel, w.size, w.sizeVariant])

  const tabs = tabsFor(w.size)
  const activeTab = accTab && tabs.includes(accTab as 2 | 4 | 6) ? accTab : tabs[0]

  const addAccessory = (name: string) => {
    if (!activeTab) return
    const { next, ok } = placeAccessory(w, activeTab, name)
    if (!ok) { toast.error('Not enough free modules for that accessory', { id: 'pick' }); return }
    setW(next)
    say(`Accessory added: ${name}`)
  }

  const assignIcon = (placedId: string, keyIndex: number) => {
    if (!pickedIcon) { toast.error('Pick an icon first, then click a key', { id: 'pick' }); return }
    setW(p => ({ ...p, icons: { ...p.icons, [`${placedId}:${keyIndex}`]: pickedIcon.id } }))
    say(`Icon set: ${pickedIcon.name}`)
  }

  const clearIcon = (placedId: string, keyIndex: number) => {
    setW(p => {
      const { [`${placedId}:${keyIndex}`]: _gone, ...rest } = p.icons
      return { ...p, icons: rest }
    })
    say('Icon removed')
  }

  // the material decides which icon set(s) open
  const iconTabs = iconTabsFor(w.panel, w.material)
  const activeIconTab = iconTabs.includes(iconTab) ? iconTab : iconTabs[0]
  const visibleGroups = useMemo(() => {
    const q = iconSearch.trim().toLowerCase()
    if (!q) return iconGroups(w.panel, w.material, activeIconTab).filter(g => g.icons.length > 0)
    // a search looks through every set the material allows
    return iconSetsFor(w.panel, w.material).flatMap(set => iconGroups(w.panel, w.material, set))
      .map(g => ({ ...g, icons: g.icons.filter(i => i.name.toLowerCase().includes(q) || i.id.toLowerCase().includes(q)) }))
      .filter(g => g.icons.length > 0)
  }, [w.panel, w.material, activeIconTab, iconSearch])

  const downloadIcons = () => {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([iconsCsv()], { type: 'text/csv' }))
    a.download = 'icons-list.csv'
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 5000)
  }

  /** Room-wise icon chart for everything in the cart (or the panel being built, if the cart is empty). */
  const downloadPdf = async () => {
    const items = cart.length ? cart.map(c => c.w) : w.size ? [w] : []
    if (!items.length) { toast.error('Build a panel first', { id: 'pick' }); return }
    setBusy(true)
    try {
      const blob = await buildIconChartPdf(items, client.trim())
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `icon-chart${client.trim() ? '-' + client.trim().replace(/\s+/g, '-') : ''}.pdf`
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000)
      say('Icon chart downloaded')
    } catch (e) {
      toast.error(`Could not make the PDF: ${(e as Error).message}`, { id: 'pick' })
    } finally {
      setBusy(false)
    }
  }

  const downloadPreview = async () => {
    const a = document.createElement('a')
    a.href = await previewToPng(w.size, w.accessories, w.color, w.sizeVariant, w.icons, w.socketSide)
    a.download = 'panel-preview.png'
    a.click()
  }

  // which panel, material, size and product is on screen, shown above every preview (Elysia and Touch Panel)
  const selectionLabel = w.size ? (
    <div className="mb-2" data-testid="selection-label">
      <div className="text-[11px] text-gray-500">{[w.panel, w.material].filter(Boolean).join(' · ')}</div>
      <div className="text-sm font-bold text-yellow-400">
        {w.size}{w.sizeVariant && w.sizeVariant !== w.size ? <span className="text-gray-100"> · {w.sizeVariant}</span> : null}
      </div>
      {w.panel !== 'Elysia' && (
        <div className="flex flex-wrap items-center gap-2 mt-2">
          <span className="text-[11px] text-gray-500">Socket</span>
          {(['universal', 'apple', 'none'] as const).map(t => (
            <button key={t} type="button" onClick={() => setW(p => ({ ...p, socketType: t }))}
              className={`px-2.5 py-1 rounded-md text-xs font-semibold border ${(w.socketType ?? (hasTouchSocket(w) ? 'universal' : 'none')) === t ? 'border-yellow-500 text-yellow-400 bg-yellow-500/10' : 'border-gray-700 text-gray-300 hover:border-gray-500'}`}>
              {t === 'apple' ? 'Apple socket' : t === 'universal' ? 'Universal socket' : 'None of the above'}
            </button>
          ))}
        </div>
      )}
    </div>
  ) : null

  const preview = (opts?: { interactive?: boolean }) => (
    <>
    {selectionLabel}
    <PanelPreview
      size={w.size}
      variant={w.sizeVariant}
      placed={w.accessories}
      icons={w.icons}
      socketSide={w.socketSide}
      onSocketSide={side => setW(p => ({ ...p, socketSide: side }))}
      color={stepOrder(w.panel).indexOf(step) >= stepOrder(w.panel).indexOf(5) ? w.color : undefined}
      onKey={opts?.interactive ? assignIcon : undefined}
      onClearIcon={opts?.interactive ? clearIcon : undefined}
      onRemove={step === 3 && w.panel !== 'Elysia' ? id => setW(p => removeAccessory(p, id)) : undefined}
    />
    </>
  )

  const noSize = <p className="text-sm text-gray-500 py-6">Choose a size first.</p>

  // ─── the eight steps ───
  const body = (() => {
    switch (step) {
      case 0:
        return (
          <div className="flex flex-wrap gap-3 rounded-xl bg-gray-950/60 p-4">
            {PANELS.map(p => <OptionCard key={p} selected={w.panel === p} onClick={() => toggle('panel', p, 'Panel')}>{p}</OptionCard>)}
          </div>
        )
      case 1:
        return (
          <div className="flex flex-wrap gap-3 rounded-xl bg-gray-950/60 p-4">
            {!w.panel && <p className="text-sm text-gray-500">Choose a panel first (step 1).</p>}
            {materialsFor(w.panel).map((m, i) => <OptionCard key={m} label={`Material ${i + 1}`} selected={w.material === m} onClick={() => toggle('material', m, 'Material')}>{m}</OptionCard>)}
          </div>
        )
      case 2:
        return (
          <div className="rounded-xl bg-gray-950/60 p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {sizesFor(w.panel).map((s, i) => (
              <div key={s.value} className="space-y-1.5">
                <button
                  type="button"
                  onClick={() => pickSize(s.value, s.variants)}
                  className={cn('w-full px-5 py-3 rounded-xl border bg-gray-900 flex items-center justify-between text-left transition-colors',
                    w.size === s.value ? 'border-yellow-500 ring-1 ring-yellow-500' : 'border-gray-800 hover:border-gray-600')}
                >
                  <div>
                    <div className="text-[11px] text-gray-500">Size {i + 1}</div>
                    <div className="text-xl font-bold text-gray-100">{s.value}</div>
                  </div>
                  {w.panel === 'Elysia' && elysiaColumns(moduleCount(s.value)) ? <MiniColumns cols={elysiaColumns(moduleCount(s.value))} /> : w.panel === 'Elysia' && elysiaTri(moduleCount(s.value)) ? <MiniTri n={moduleCount(s.value)} /> : w.panel === 'Elysia' && elysiaSlabs(moduleCount(s.value)) ? <MiniSlabs slabs={elysiaSlabs(moduleCount(s.value))} /> : <MiniLayout cols={s.layout[0]} rows={s.layout[1]} />}
                </button>
                {s.variants.length > 0 && (() => {
                  const manual = w.size === s.value && (manualSize === s.value || (!!w.sizeVariant && !s.variants.includes(w.sizeVariant)))
                  return (
                    <>
                      <select
                        className="form-input text-sm w-full"
                        value={manual ? MANUAL : w.size === s.value ? w.sizeVariant : s.variants[0]}
                        onChange={e => {
                          if (w.size !== s.value) pickSize(s.value, s.variants)
                          if (e.target.value === MANUAL) { setManualSize(s.value); setW(p => ({ ...p, sizeVariant: '' })); return }
                          setManualSize(null)
                          setW(p => ({ ...p, sizeVariant: e.target.value }))
                        }}
                      >
                        {s.variants.map(v => <option key={v} value={v}>{v}</option>)}
                        <option value={MANUAL}>Type manually...</option>
                      </select>
                      {manual && (
                        <input
                          className="form-input text-sm w-full"
                          placeholder={`Type the ${s.value} product name`}
                          value={w.sizeVariant}
                          onChange={e => setW(p => ({ ...p, sizeVariant: e.target.value }))}
                          autoFocus
                        />
                      )}
                    </>
                  )
                })()}
              </div>
            ))}
          </div>
        )
      case 3:
        if (w.panel === 'Elysia') return !w.size ? noSize : (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-3 rounded-xl bg-gray-950/60 p-4">
              <OptionCard label="Socket" selected={w.socket === 'with'} onClick={() => setW(p => ({ ...p, socket: 'with' }))}>With socket</OptionCard>
              <OptionCard label="Socket" selected={w.socket === 'without'}
                onClick={() => set({ socket: 'without', sockets: {} }, 'Without socket')}>Without socket</OptionCard>
            </div>
            {w.socket === 'with' && (
              <div className="rounded-xl bg-gray-950/60 p-4 grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {ELYSIA_SOCKETS.map(name => {
                  const qty = w.sockets?.[name] ?? 0
                  return (
                    <div key={name} className={cn('rounded-xl border bg-gray-900 px-4 py-3 flex items-center justify-between gap-3',
                      qty ? 'border-yellow-500' : 'border-gray-800')}>
                      <span className="text-sm font-bold text-gray-100">{name}</span>
                      <div className="flex items-center gap-2 text-sm text-gray-200 shrink-0">
                        <button type="button" aria-label={`Fewer ${name}`} disabled={!qty} onClick={() => setW(p => setSocketQty(p, name, qty - 1))}
                          className="w-7 h-7 rounded bg-gray-800 hover:bg-gray-700 disabled:opacity-40 flex items-center justify-center"><Minus className="w-3.5 h-3.5" /></button>
                        <span className="w-5 text-center">{qty}</span>
                        <button type="button" aria-label={`More ${name}`} onClick={() => setW(p => setSocketQty(p, name, qty + 1))}
                          className="w-7 h-7 rounded bg-gray-800 hover:bg-gray-700 flex items-center justify-center"><Plus className="w-3.5 h-3.5" /></button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
            {w.socket === 'with' && <p className="text-xs text-gray-500">Choose how many of each socket go with one panel.</p>}
            {preview()}
          </div>
        )
        return !w.size ? noSize : (
          <div className="space-y-4">
            <Tabs items={tabs.map(t => `${t} Modular`)} value={`${activeTab} Modular`} onChange={v => setAccTab(Number(v[0]))} />
            <div className="rounded-xl bg-gray-950/60 p-4 grid grid-cols-2 md:grid-cols-4 gap-3">
              {accessoriesFor(activeTab).map(name => (
                <button key={name} type="button" onClick={() => addAccessory(name)}
                  className="px-4 py-3 rounded-xl border border-gray-800 bg-gray-900 hover:border-yellow-500 text-left transition-colors">
                  <div className="text-[11px] text-gray-500">{activeTab} Modular</div>
                  <div className="text-sm font-bold text-gray-100">{name}</div>
                </button>
              ))}
            </div>
            {preview()}
            <p className="text-xs text-gray-500">Click an accessory to place it. Use the red × on a block to remove it.</p>
          </div>
        )
      case 4:
        return !w.size ? noSize : (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="relative flex-1 min-w-[220px] max-w-sm">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-500" />
                <input className="form-input pl-8 text-sm w-full" placeholder="Search icons by name or number" value={iconSearch} onChange={e => setIconSearch(e.target.value)} />
              </div>
              <Button variant="warning" icon={<Download className="w-4 h-4" />} onClick={downloadIcons}>Download Icons List</Button>
            </div>
            <Tabs items={iconTabs} value={iconSearch ? '' : activeIconTab} onChange={v => { setIconSearch(''); setIconTab(v) }} />
            <div className="rounded-xl bg-gray-950/60 p-3 space-y-3 min-h-[56px]">
              {visibleGroups.length === 0 && <p className="text-xs text-gray-600 p-2">{activeIconTab === 'My Icons' && !iconSearch ? 'Your own icons will appear here.' : 'No icons found.'}</p>}
              {visibleGroups.map(group => (
                <div key={group.name}>
                  {visibleGroups.length > 1 && <p className="text-xs font-semibold text-gray-400 mb-1.5">{group.name} icons</p>}
                  <div className="flex flex-wrap gap-2">
                    {group.icons.map(ic => (
                      <button key={ic.id} type="button" title={ic.name} onClick={() => { setPickedIcon(ic); say(`Icon picked: ${ic.name} — now click a key`) }}
                        className={cn('w-11 h-11 rounded-lg bg-gray-900 border flex items-center justify-center text-sky-400 font-semibold',
                          pickedIcon?.id === ic.id ? 'border-yellow-500 ring-1 ring-yellow-500' : 'border-gray-800 hover:border-gray-600')}>
                        <img src={ic.src} alt={ic.name} className="w-7 h-7 object-contain" />
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            {preview({ interactive: true })}
            <p className="text-xs text-gray-500">Pick an icon, then click a blue key on the panel to give it that icon. Icons are optional.</p>
          </div>
        )
      case 5:
        return (
          <div className="space-y-4">
            <Tabs items={['Material Color']} value="Material Color" onChange={() => {}} />
            <div className="rounded-xl bg-gray-950/60 p-4 grid grid-cols-2 md:grid-cols-4 gap-3">
              {colorsFor(w.panel, w.material).map(c => (
                <OptionCard key={c.name} label="Material Color" fill={c.hex} dark={['Black', 'Blue', 'Red', 'Wooden', 'Rose Gold'].includes(c.name)}
                  selected={w.color === c.name} onClick={() => toggle('color', c.name, 'Color')}>{c.name}</OptionCard>
              ))}
            </div>
            {w.size && preview()}
          </div>
        )
      case 6:
        return (
          <div className="space-y-4">
            {w.size && preview()}
            <div className="rounded-xl bg-gray-950/60 p-4 flex flex-wrap gap-3">
              {technologiesFor(w.panel, w.material).map(t => <OptionCard key={t} label="Technology" selected={w.technology === t} onClick={() => toggle('technology', t, 'Technology')}>{t}</OptionCard>)}
            </div>
            <p className="text-2xl font-bold text-green-400">{rupees(price)}</p>
          </div>
        )
      default:
        return (
          <div className="grid lg:grid-cols-[1fr_360px] gap-6 items-start">
            <div>{w.size ? preview() : noSize}</div>
            <Card>
              <div className="space-y-3 text-sm">
                <div className="flex justify-between items-baseline">
                  <h3 className="text-lg font-bold text-gray-200">Order Summary</h3>
                  <span className="text-xs text-gray-400">Qty: {w.qty}</span>
                </div>
                {([['Panel', w.panel], ['Material', w.material], ['Size', w.sizeVariant || w.size], ['Technology', w.technology]] as const).map(([k, v]) => (
                  <div key={k} className="flex justify-between"><span className="text-gray-500">{k}</span><span className="text-gray-200">{v || '—'}</span></div>
                ))}
                {w.panel === 'Elysia' && (
                  <div className="pt-2 border-t border-gray-800">
                    <div className="text-gray-400 font-semibold mb-1">Socket</div>
                    <span className="text-gray-200">{socketSummary(w) || '—'}</span>
                  </div>
                )}
                {w.panel !== 'Elysia' && <div className="pt-2 border-t border-gray-800">
                  <div className="text-gray-400 font-semibold mb-1">Touches</div>
                  {accessorySummary(w.accessories).map(g => <div key={g.group}><b className="text-gray-300">{g.group}:</b> <span className="text-gray-200">{g.items}</span></div>)}
                  {w.accessories.length === 0 && <span className="text-gray-600">—</span>}
                </div>}
                <div className="pt-2 border-t border-gray-800">
                  <div className="text-gray-400 font-semibold mb-1">Color</div>
                  <b className="text-gray-300">Material Color:</b> <span className="text-gray-200">{w.color || '—'}</span>
                </div>
              </div>
            </Card>
          </div>
        )
    }
  })()

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3">
          <button onClick={goBack} className="p-1.5 rounded-lg text-gray-400 hover:text-gray-100 hover:bg-gray-800" aria-label="Back to projects">
            <ArrowLeft className="w-5 h-5" />
          </button>
          <h1 className="page-title">Icons</h1>
        </div>
        <div className="flex items-center gap-5 text-xs text-gray-400">
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={autoNext} onChange={e => setAutoNext(e.target.checked)} /> Auto-select Next
          </label>
          <label className="flex items-center gap-2 opacity-60 cursor-not-allowed">
            <input type="checkbox" disabled /> Auto (AI) Mode
            <span className="px-1.5 py-0.5 rounded bg-blue-600/30 text-blue-300 text-[10px] font-semibold">COMING SOON</span>
          </label>
          <button
            type="button"
            onClick={() => setCartOpen(true)}
            className="relative flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-100 text-sm font-medium"
            aria-label="Open cart"
          >
            <ShoppingCart className="w-4 h-4" /> Cart
            {cartCount > 0 && <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-yellow-600 text-white text-[10px] flex items-center justify-center">{cartCount}</span>}
          </button>
        </div>
      </div>

      {cart.length > 0 && (
        <Card>
          <div className="space-y-2">
            <h3 className="text-sm font-bold text-gray-200">In your cart ({cart.length})</h3>
            {cartRooms.map(room => (
              <div key={room.area} className="space-y-2">
                <h4 className="text-xs font-bold uppercase tracking-wide text-yellow-400 pt-1">{room.area} <span className="text-gray-500">({room.items.length})</span></h4>
                {room.items.map(c => (
              <div key={c.id} className="flex items-center justify-between gap-3 text-sm rounded-lg bg-gray-950/60 px-3 py-2">
                <div className="min-w-0">
                  <span className="text-gray-500 mr-2">{cartNumber.get(c.id)}.</span>
                  <b className="text-gray-100">{c.w.sizeVariant || c.w.size}</b>
                  <span className="text-gray-400"> · {c.w.panel} · {c.w.material} · {c.w.color || '—'} · {c.w.technology} · Qty {c.w.qty}</span>
                  <div className="text-xs text-gray-500 truncate">
                    {c.w.panel === 'Elysia' ? [c.w.size, `${Object.keys(c.w.icons).length} icon(s)`, socketSummary(c.w)].filter(Boolean).join(' · ') : accessorySummary(c.w.accessories).map(g => `${g.group}: ${g.items}`).join(' | ') || 'No accessories'}
                  </div>
                </div>
                <button className="text-xs text-red-400 hover:text-red-300 shrink-0" onClick={() => saveCart(cart.filter(x => x.id !== c.id))}>Remove</button>
              </div>
                ))}
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card>
        <div className="space-y-5">
          <div className="flex items-start gap-4 flex-wrap">
            <div className="flex items-center gap-2 min-w-[190px] pt-5">
              <div className="w-1 h-6 rounded bg-green-500" />
              <h2 className="text-base font-bold text-gray-100">{stepTitle(step, w.panel)}</h2>
            </div>
            <div className="flex-1 min-w-[320px]"><Stepper step={step} reached={reached} w={w} onGo={setStep} /></div>
          </div>

          {body}

          {step === LAST && (
            <div className="space-y-3">
              <div className="flex items-center gap-4 flex-wrap">
                <span className="text-2xl font-bold text-green-400">{rupees(price)}</span>
                <div className="flex items-center gap-2 text-sm text-gray-300">
                  QTY
                  <button className="w-7 h-7 rounded bg-gray-800 hover:bg-gray-700 flex items-center justify-center" onClick={() => setW(p => ({ ...p, qty: Math.max(1, p.qty - 1) }))} aria-label="Decrease"><Minus className="w-3.5 h-3.5" /></button>
                  <span className="w-6 text-center">{w.qty}</span>
                  <button className="w-7 h-7 rounded bg-gray-800 hover:bg-gray-700 flex items-center justify-center" onClick={() => setW(p => ({ ...p, qty: p.qty + 1 }))} aria-label="Increase"><Plus className="w-3.5 h-3.5" /></button>
                </div>
                <Button variant="secondary" size="sm" onClick={() => setShowNote(v => !v)}>Add Order Note</Button>
              </div>
              <div className="grid md:grid-cols-2 gap-3">
                <label className="text-xs text-gray-400 space-y-1 block">
                  Area / room for this panel
                  <RoomPicker value={w.area ?? ''} onChange={v => setW(p => ({ ...p, area: v }))} extra={cart.map(c => c.w.area || '').filter(Boolean)} />
                </label>
                <label className="text-xs text-gray-400 space-y-1 block">
                  Client / project name (printed on the PDF)
                  <input
                    className="form-input text-sm w-full" placeholder="e.g. Mr Praveen Pundkar" value={client}
                    onChange={e => { setClient(e.target.value); try { localStorage.setItem(clientKey(projectId), e.target.value) } catch { /* ignore */ } }}
                  />
                </label>
              </div>
              {keyIds(w).length > 0 && (
                <div className="space-y-1">
                  <div className="text-xs text-gray-400">Wire load of each touch (fills in by itself for known icons like Music, Fan, Curtain — type it for other icons)</div>
                  <div className="flex flex-wrap gap-2">
                    {keyIds(w).map((id, i) => (
                      <input
                        key={id} className="form-input text-xs w-28" placeholder={`Touch ${i + 1}`}
                        value={loadLabel(w, id)} onChange={e => setW(p => ({ ...p, loads: { ...(p.loads ?? {}), [id]: e.target.value } }))}
                      />
                    ))}
                  </div>
                </div>
              )}
              {showNote && (
                <textarea className="form-input text-sm w-full" rows={2} placeholder="Order note" value={w.note} onChange={e => setW(p => ({ ...p, note: e.target.value }))} />
              )}
            </div>
          )}

          <div className="flex items-center justify-between gap-3 flex-wrap pt-2 border-t border-gray-800">
            <button
              type="button"
              onClick={() => { setW(p => clearStep(step, p)); toast('Selection cleared', { id: 'pick' }) }}
              className="px-3 py-2 rounded-md border border-red-500/60 text-red-400 hover:bg-red-500/10 text-sm flex items-center gap-1.5"
            >
              <Trash2 className="w-4 h-4" /> Clear Selection
            </button>
            <div className="flex items-center gap-2 flex-wrap">
              <Button variant="secondary" disabled={step === 0} onClick={() => setStep(s => stepBefore(s, w.panel))}>Back</Button>
              {step < LAST ? (
                <Button variant="warning" disabled={!valid} onClick={() => setStep(s => stepAfter(s, w.panel))}>Next</Button>
              ) : (
                <>
                  <Button variant="secondary" disabled={!w.size} onClick={downloadPreview}>Download Preview</Button>
                  <Button variant="secondary" disabled={!w.size} onClick={() => {
                    saveCart([...cart, { id: `c${Date.now().toString(36)}`, w }])
                    toast.success('Added to cart', { id: 'pick' })
                  }}>Add to Cart</Button>
                  <Button variant="warning" disabled={busy} onClick={downloadPdf}>{busy ? 'Making PDF…' : 'Download PDF'}</Button>
                </>
              )}
            </div>
          </div>
        </div>
      </Card>

      {cartOpen && (
        <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-label="Cart">
          <div className="absolute inset-0 bg-black/60" onClick={() => setCartOpen(false)} />
          <aside className="relative w-full max-w-[460px] h-full bg-gray-950 border-l border-gray-800 flex flex-col">
            <div className="flex items-center justify-between px-4 py-3 border-b border-gray-800">
              <h2 className="text-base font-bold text-gray-100 flex items-center gap-2"><ShoppingCart className="w-4 h-4" /> Cart ({cart.length})</h2>
              <button onClick={() => setCartOpen(false)} className="p-1.5 rounded-lg text-gray-400 hover:text-gray-100 hover:bg-gray-800" aria-label="Close cart"><X className="w-4 h-4" /></button>
            </div>
            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {cart.length === 0 && <p className="text-sm text-gray-500">Nothing here yet. Build a panel and click Add to Cart.</p>}
              {cartRooms.flatMap(room => [
                <h3 key={`room:${room.area}`} className="text-xs font-bold uppercase tracking-wide text-yellow-400 pt-1">{room.area} <span className="text-gray-500">({room.items.length})</span></h3>,
                ...room.items.map(c => (
                <div key={c.id} className="rounded-xl border border-gray-800 bg-gray-900 p-3 space-y-2">
                  <div className="flex gap-3">
                    <div className="shrink-0 overflow-hidden" style={{ width: 120, height: 120 }}>
                      <div style={{ width: 270, transform: 'scale(.44)', transformOrigin: 'top left' }}>
                        <PanelPreview size={c.w.size} variant={c.w.sizeVariant} placed={c.w.accessories} icons={c.w.icons} color={c.w.color} socketSide={c.w.socketSide} />
                      </div>
                    </div>
                    <div className="min-w-0 text-xs space-y-0.5">
                      <div className="text-sm font-bold text-gray-100">{cartNumber.get(c.id)}. {c.w.sizeVariant || c.w.size}</div>
                      <div className="text-gray-400">{c.w.panel} · {c.w.material}</div>
                      <div className="text-gray-400">{c.w.color || '—'} · {c.w.technology || '—'}</div>
                      <div className="text-gray-500">{c.w.panel === 'Elysia' ? [`${Object.keys(c.w.icons).length} icon(s)`, socketSummary(c.w)].filter(Boolean).join(' · ') : accessorySummary(c.w.accessories).map(g => `${g.group}: ${g.items}`).join(' | ') || 'No accessories'}</div>
                      <div className="text-gray-300">Qty {c.w.qty}</div>
                    </div>
                  </div>
                  <label className="text-xs text-gray-400 block">
                    Where it goes (room)
                    <div className="mt-1">
                      <RoomPicker
                        onDone value={c.w.area ?? ''} extra={cart.map(x => x.w.area || '').filter(Boolean)}
                        onChange={v => saveCart(cart.map(x => (x.id === c.id ? { ...x, w: { ...x.w, area: v } } : x)))}
                      />
                    </div>
                  </label>
                  <div className="text-right">
                    <button className="text-xs text-red-400 hover:text-red-300" onClick={() => saveCart(cart.filter(x => x.id !== c.id))}>Remove</button>
                  </div>
                </div>
                )),
              ])}
            </div>
            <div className="p-4 border-t border-gray-800">
              <Button variant="warning" className="w-full" disabled={busy || cart.length === 0} onClick={downloadPdf}>{busy ? 'Making PDF…' : 'Download PDF'}</Button>
            </div>
          </aside>
        </div>
      )}
    </div>
  )
}
