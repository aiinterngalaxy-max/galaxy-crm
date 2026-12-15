/**
 * Data + pure helpers for the "Create your own panel" builder (Projects → Icons).
 * Mirrors the SwitchCraft flow: Panel → Material → Size → Accessories → Icons → Color → Technology → Cart.
 */

export const STEP_TITLES = [
  'Create your own panel', 'Material', 'Size', 'Accessories', 'Icons', 'Color', 'Select Technology', 'Your Cart',
] as const
export const STEP_LABELS = ['Panel', 'Material', 'Size', 'Accessories', 'Icons', 'Color', 'Technology', 'Cart'] as const

export const PANELS = ['Touch Panel', 'Elysia'] as const
export const MATERIALS = ['Glass', 'Acrylic'] as const
export const ELYSIA_MATERIALS = ['Aluminum', 'Skin', 'PC'] as const
/** Materials offered for the chosen panel (Touch Panel: Glass/Acrylic; Elysia: Aluminum/Skin/PC). */
export const materialsFor = (panel: string): readonly string[] =>
  panel === 'Elysia' ? ELYSIA_MATERIALS : panel ? MATERIALS : []
export const TECHNOLOGIES = ['Remote Based', 'Tuya', 'Zigbee'] as const
/**
 * Technologies offered for a panel. Elysia Aluminum is Zigbee only; Vitrum (Touch Panel in Glass)
 * is WiFi and Zigbee only. Skin offers WiFi in place of Tuya.
 */
export const technologiesFor = (panel: string, material: string): readonly string[] =>
  panel === 'Elysia' && material === 'Aluminum' ? ['Zigbee']
  : panel === 'Touch Panel' && material === 'Glass' ? ['WiFi', 'Zigbee']
  : material === 'Skin' ? ['Remote Based', 'WiFi', 'Zigbee']
  : TECHNOLOGIES

/** Step ids index STEP_TITLES. Step 3 is Socket on Elysia; a Touch Panel skips it. */
const TOUCH_ORDER = [0, 1, 2, 4, 5, 6, 7] // a Touch Panel has no Accessories step: its touches come from the size
/** Elysia asks Color and Technology straight after Material, then Size, Socket and Icons. */
const ELYSIA_ORDER = [0, 1, 5, 6, 2, 3, 4, 7]
export const stepOrder = (panel: string): number[] => (panel === 'Elysia' ? ELYSIA_ORDER : TOUCH_ORDER)
export const stepAfter = (step: number, panel: string): number => {
  const order = stepOrder(panel)
  return order[Math.min(order.length - 1, order.indexOf(step) + 1)]
}
export const stepBefore = (step: number, panel: string): number => {
  const order = stepOrder(panel)
  return order[Math.max(0, order.indexOf(step) - 1)]
}
export const stepLabel = (step: number, panel: string): string => (panel === 'Elysia' && step === 3 ? 'Socket' : STEP_LABELS[step])
export const stepTitle = (step: number, panel: string): string => (panel === 'Elysia' && step === 3 ? 'Socket' : STEP_TITLES[step])

/** Socket plates that can go with an Elysia panel (the names used in Inventory). */
export const ELYSIA_SOCKETS = ['Single Socket USB C', 'Single Socket 5Pin', 'Single Socket 3Pin', 'Double Socket USB C', 'Double Socket 5Pin', 'Apple Wire Socket'] as const

export const socketCount = (w: Wizard): number => Object.values(w.sockets ?? {}).reduce((n, q) => n + q, 0)

export function setSocketQty(w: Wizard, name: string, qty: number): Wizard {
  const { [name]: _old, ...rest } = w.sockets ?? {}
  return { ...w, sockets: qty > 0 ? { ...rest, [name]: qty } : rest }
}

/** A Touch Panel product that has a socket on it (built into the size variant or part of the product name). */
export const hasTouchSocket = (w: Wizard): boolean => w.panel !== 'Elysia' && /socket/i.test(w.sizeVariant || '')

/** "Without socket", or the chosen sockets. Blank for a Touch Panel or when not answered. */
export function socketSummary(w: Wizard): string {
  if (w.panel !== 'Elysia') {
    if (w.socketType === 'apple') return 'Apple socket'
    // a panel that already has its own socket is universal by default, so only a panel without one needs the words
    return w.socketType === 'universal' && !hasTouchSocket(w) ? 'Universal socket' : ''
  }
  if (!w.socket) return ''
  if (w.socket === 'without') return 'Without socket'
  const list = Object.entries(w.sockets ?? {}).map(([name, qty]) => `${name} × ${qty}`)
  return list.length ? `With socket: ${list.join(', ')}` : 'With socket'
}

export interface SizeOption {
  value: string
  /** boxes drawn in the little red outline icon: [columns, rows] */
  layout: [number, number]
  variants: string[]
}

/** The seven Vitrum 2 Module products: picking 2 Module means picking one of these (and only these). */
export const SOCKET_2M = '2M SOCKET'
export const FAN_2M = '2M 2 GANG + 1 FAN'
export const PRODUCTS_2M = ['2M 1 (30A) 1 GANG', '2M 2 GANG', '2M 3 GANG', '2M 4 GANG', '2M 2 GANG + 1 FAN', '2M 1 GANG + 1 DIMM', '2M 2 GANG + 1 CURTAIN', SOCKET_2M]
/** touches of each 2 Module product that take an icon (the fan, dimmer and curtain controls are fixed) */
const KEYS_2M: Record<string, number> = {
  '2M 1 (30A) 1 GANG': 2, '2M 2 GANG': 2, '2M 3 GANG': 3, '2M 4 GANG': 4, '2M 2 GANG + 1 FAN': 2, '2M 1 GANG + 1 DIMM': 1, '2M 2 GANG + 1 CURTAIN': 2, [SOCKET_2M]: 1,
}
/** products whose touches stack in a single column on the plate */
export const isStacked = (name: string): boolean => name === '2M 1 (30A) 1 GANG' || name === '2M 2 GANG' || name === '2M 3 GANG'

/** 4 Module products: a touch / fan area on the left and, for most, a socket (or USB + C type) on the right. */
export const PRODUCTS_4M = ['4M 2 GANG + SOCKET', '4M 2 GANG + 1 FAN + SOCKET', '4M 2 GANG + 1 FAN + USB + C TYPE', '4M 4 GANG + SOCKET', '4M 4 GANG + USB + C TYPE', '4M 4 GANG + 2 FAN', '4M 6 GANG + 1 FAN', '4M 8 GANG']
const KEYS_4M: Record<string, number> = { '4M 2 GANG + SOCKET': 2, '4M 2 GANG + 1 FAN + SOCKET': 2, '4M 2 GANG + 1 FAN + USB + C TYPE': 2, '4M 4 GANG + SOCKET': 4, '4M 4 GANG + USB + C TYPE': 4, '4M 4 GANG + 2 FAN': 4, '4M 6 GANG + 1 FAN': 6, '4M 8 GANG': 8 }
export const isProduct4M = (name: string): boolean => name in KEYS_4M
/** what sits on the right of a 4M product: a universal socket, USB + C type, or nothing */
export const rightOf4M = (name: string): 'socket' | 'usb' | null => (/USB/i.test(name) ? 'usb' : /SOCKET/i.test(name) ? 'socket' : null)

/**
 * 6 / 8 Module products drawn on two key rows: touches, an optional 1HP touch, fan up / down squares, a tall fan bar,
 * a tall dimmer slider and a small indicator square. The 8 Module plate carries the same layouts as the 6 Module one.
 */
export type WideKind = 'key' | 'hp' | 'fanUp' | 'fanDown' | 'fanSym' | 'fanBar' | 'dimm' | 'ind' | 'curtainOpen' | 'curtainClose'
export interface WideItem { kind: WideKind; col: number; /** rows 0-1 are the two key rows; 2-3 are the band between two sockets */ row: 0 | 1 | 2 | 3; /** index of the touch, for key / hp */ key?: number }
export interface WideLayout { cols: number; round?: boolean; /** a universal socket in its own column on the right */ socket?: boolean; /** 12 Module: a socket at each end of a band under the key rows */ sockets2?: boolean; items: WideItem[] }
const wkeys = (row: 0 | 1 | 2 | 3, from: number, to: number, k0: number): WideItem[] => Array.from({ length: to - from + 1 }, (_, i) => ({ kind: 'key' as const, col: from + i, row, key: k0 + i }))
const WIDE_BASE: Record<string, WideLayout> = {
  '12 GANG': { cols: 6, items: [...wkeys(0, 0, 5, 0), ...wkeys(1, 0, 5, 6)] },
  '1HP + 11 GANG': { cols: 6, items: [{ kind: 'hp', col: 0, row: 0, key: 0 }, ...wkeys(0, 1, 5, 1), ...wkeys(1, 0, 5, 6)] },
  '9 GANG + 1 FAN': { cols: 6, items: [...wkeys(0, 0, 4, 0), ...wkeys(1, 0, 3, 5), { kind: 'ind', col: 4, row: 1 }, { kind: 'fanBar', col: 5, row: 0 }] },
  '1HP + 9 GANG + 1 FAN': { cols: 6, items: [{ kind: 'hp', col: 0, row: 0, key: 0 }, ...wkeys(0, 1, 4, 1), { kind: 'fanUp', col: 5, row: 0 }, ...wkeys(1, 0, 4, 5), { kind: 'fanDown', col: 5, row: 1 }] },
  '9 GANG + 1 DIMM': { cols: 6, items: [...wkeys(0, 0, 4, 0), ...wkeys(1, 0, 3, 5), { kind: 'ind', col: 4, row: 1 }, { kind: 'dimm', col: 5, row: 0 }] },
  '6 GANG + 1 DIMM + 1 FAN': { cols: 6, items: [...wkeys(0, 0, 2, 0), ...wkeys(1, 0, 2, 3), { kind: 'fanBar', col: 3, row: 0 }, { kind: 'ind', col: 4, row: 1 }, { kind: 'dimm', col: 5, row: 0 }] },
  '8 GANG + 1 DIMM + 1 FAN': { cols: 6, items: [{ kind: 'fanUp', col: 0, row: 0 }, ...wkeys(0, 1, 4, 0), { kind: 'fanDown', col: 0, row: 1 }, ...wkeys(1, 1, 4, 4), { kind: 'dimm', col: 5, row: 0 }] },
  '8 GANG + SOCKET': { cols: 4, socket: true, items: [...wkeys(0, 0, 3, 0), ...wkeys(1, 0, 3, 4)] },
  '10 GANG': { cols: 5, round: true, items: [...wkeys(0, 0, 4, 0), ...wkeys(1, 0, 4, 5)] },
  '10 GANG + SOCKET': { cols: 5, round: true, socket: true, items: [...wkeys(0, 0, 4, 0), ...wkeys(1, 0, 4, 5)] },
  '6 GANG + 1 DIMM + 1 FAN + SOCKET': { cols: 5, socket: true, items: [...wkeys(0, 0, 2, 0), ...wkeys(1, 0, 2, 3), { kind: 'dimm', col: 3, row: 0 }, { kind: 'fanBar', col: 4, row: 0 }] },
  '7 GANG + 1 FAN + SOCKET': { cols: 5, socket: true, items: [...wkeys(0, 0, 4, 0), ...wkeys(1, 0, 1, 5), { kind: 'fanUp', col: 2, row: 1 }, { kind: 'fanSym', col: 3, row: 1 }, { kind: 'fanDown', col: 4, row: 1 }] },
}
/** 6M names, and the 8M names for the products the sheet lists for both ("6M / 8M"): 8M has no 10 GANG, 12 GANG, 9 GANG ones */
const WIDE_6M = ['12 GANG', '1HP + 11 GANG', '9 GANG + 1 FAN', '1HP + 9 GANG + 1 FAN', '9 GANG + 1 DIMM', '6 GANG + 1 DIMM + 1 FAN', '8 GANG + 1 DIMM + 1 FAN', '10 GANG', '8 GANG + SOCKET']
// 12 Module: five key columns; a socket under column 0 and one under column 4, and (for some) four keys between them
const f12 = (items: WideItem[]): WideLayout => ({ cols: 5, sockets2: true, items })
const mid4 = (k0: number): WideItem[] => [{ kind: 'key', col: 1.5, row: 2, key: k0 }, { kind: 'key', col: 2.5, row: 2, key: k0 + 1 }, { kind: 'key', col: 1.5, row: 3, key: k0 + 2 }, { kind: 'key', col: 2.5, row: 3, key: k0 + 3 }]
/** fan up / fan symbol / fan down in three squares of one row */
const fanTriple = (row: 0 | 1): WideItem[] => [{ kind: 'fanUp', col: 2, row }, { kind: 'fanSym', col: 3, row }, { kind: 'fanDown', col: 4, row }]
const WIDE_12: Record<string, WideLayout> = {
  '10 GANG + 2 SOCKET': f12([...wkeys(0, 0, 4, 0), ...wkeys(1, 0, 4, 5)]),
  '11 GANG + 1 FAN + 2 SOCKET': f12([...wkeys(0, 0, 4, 0), ...wkeys(1, 0, 1, 5), ...fanTriple(1), ...mid4(7)]),
  '14 GANG + 2 SOCKET': f12([...wkeys(0, 0, 4, 0), ...wkeys(1, 0, 4, 5), ...mid4(10)]),
  '7 GANG + 1 FAN + 2 SOCKET': f12([...wkeys(0, 0, 4, 0), ...wkeys(1, 0, 1, 5), ...fanTriple(1)]),
  '8 GANG + 1 CURTAIN + 2 SOCKET': f12([...wkeys(0, 0, 3, 0), { kind: 'curtainOpen', col: 4, row: 0 }, ...wkeys(1, 0, 3, 4), { kind: 'curtainClose', col: 4, row: 1 }]),
  '12 GANG + 1 CURTAIN + 2 SOCKET': f12([...wkeys(0, 0, 3, 0), { kind: 'curtainOpen', col: 4, row: 0 }, ...wkeys(1, 0, 3, 4), { kind: 'curtainClose', col: 4, row: 1 }, ...mid4(8)]),
  '4 GANG + 2 FAN + 2 SOCKET': f12([...wkeys(0, 0, 1, 0), ...fanTriple(0), ...wkeys(1, 0, 1, 2), ...fanTriple(1)]),
}
export const PRODUCTS_12M = Object.keys(WIDE_12).map(n => '12M ' + n)
const WIDE_8M = ['1HP + 11 GANG', '1HP + 9 GANG + 1 FAN', '8 GANG + 1 DIMM + 1 FAN', '10 GANG + SOCKET', '6 GANG + 1 DIMM + 1 FAN + SOCKET', '7 GANG + 1 FAN + SOCKET']
export const PRODUCTS_6M = WIDE_6M.map(n => '6M ' + n)
export const PRODUCTS_8M = WIDE_8M.map(n => '8M ' + n)
export const wideLayout = (variant: string): WideLayout | null => {
  if (variant.startsWith('12M ')) return WIDE_12[variant.slice(4)] ?? null
  const m = variant.match(/^[68]M (.+)$/)
  return m && ((variant.startsWith('6M ') && WIDE_6M.includes(m[1])) || (variant.startsWith('8M ') && WIDE_8M.includes(m[1]))) ? WIDE_BASE[m[1]] : null
}
export const isWide = (variant: string): boolean => wideLayout(variant) !== null
const wideKeys = (variant: string): number => (wideLayout(variant)?.items ?? []).filter(i => i.key !== undefined).length

export const SIZES: SizeOption[] = [
  { value: '2 Module', layout: [1, 1], variants: ['2 Module', ...PRODUCTS_2M] },
  { value: '4 Module', layout: [2, 1], variants: ['4 Module', '4 Module 1 Socket (6A)', '4 Module 1 Socket (16A)', ...PRODUCTS_4M] },
  { value: '6 Module', layout: [3, 1], variants: ['6 Module', '6 Module 1 Socket (6A)', '6 Module 2 Socket (6A+6A)', '6 Module 1 Socket (16A)', '6 Module 2 Socket (16A+6A)', '6 Module 2 Socket (16A+16A)', ...PRODUCTS_6M] },
  { value: '8 Module', layout: [4, 1], variants: ['8 Module', '8 Module 1 Socket (6A)', '8 Module 2 Socket (6A+6A)', '8 Module 1 Socket (16A)', '8 Module 2 Socket (16A+6A)', '8 Module 2 Socket (16A+16A)', ...PRODUCTS_8M] },
  { value: '12 Module', layout: [3, 2], variants: ['12 Module', '12 Module 2 Socket H (6A+6A)', '12 Module 2 Socket V (6A+6A)', ...PRODUCTS_12M] },
]

/** Elysia panels are chosen by touch count rather than module size. */
/** [columns, rows] of touch keys on an Elysia plate */
export const elysiaGrid = (n: number): [number, number] =>
  n <= 3 ? [n, 1] : n === 4 ? [2, 2] : n === 6 ? [3, 2] : [4, Math.ceil(n / 4)]
/**
 * 4 and 8 Touch plates are made of big glass slabs, each with 4 touch zones at its corners
 * (4 Touch = 1 slab, 8 Touch = 2 slabs stacked). Other counts are laid out as a plain grid.
 */
/** 1, 2 and 3 Touch are square plates: 1 = one touch, 2 = two tall halves side by side, 3 = two stacked on the left + one tall on the right */
export const elysiaTri = (n: number) => n >= 1 && n <= 3
/** 6 Touch: three tall slabs side by side, one touch at the top and one at the bottom of each */
export const elysiaColumns = (n: number) => (n === 6 ? 3 : 0)
export const elysiaSlabs = (n: number) => (n === 4 ? 1 : n === 8 ? 2 : 0)
export const ELYSIA_SIZES: SizeOption[] = [1, 2, 3, 4, 6, 8].map(n => ({
  value: `${n} Touch`, layout: elysiaSlabs(n) ? [1, elysiaSlabs(n)] as [number, number] : elysiaGrid(n), variants: [],
}))
export const sizesFor = (panel: string): SizeOption[] => (panel === 'Elysia' ? ELYSIA_SIZES : SIZES)

export const COLORS: Array<{ name: string; hex: string; frame?: string }> = [
  { name: 'Black', hex: '#000000' },
  { name: 'White', hex: '#ffffff' },
  { name: 'Grey', hex: '#a3a3a3' },
  { name: 'Silver', hex: '#c0c0c0' },
  { name: 'Gold', hex: '#c8a97a' },
  { name: 'Orange', hex: '#f97316' },
  { name: 'Blue', hex: '#2563eb' },
  { name: 'Red', hex: '#dc2626' },
  { name: 'Rose Gold', hex: '#b76e79' },
  { name: 'Wooden', hex: '#8b5a2b' },
  // Vitrum two-tone: a black plate with a frame in the second colour
  { name: 'Black + White', hex: '#000000', frame: '#ffffff' },
  { name: 'Black + Silver', hex: '#000000', frame: '#c0c0c0' },
  // white plate with a silver frame
  { name: 'White + Silver', hex: '#ffffff', frame: '#c0c0c0' },
]

/** Vitrum Touch Panel colours: the four plain ones, the two black-plate combinations and white plate + silver frame. */
export const TOUCH_PANEL_COLORS = ['Black', 'White', 'Gold', 'Silver', 'Black + White', 'Black + Silver', 'White + Silver']

/** Colours offered for a panel: Touch Panel has seven; Elysia Aluminum does not come in Wooden (nor in the two-tones). */
export const colorsFor = (panel: string, material: string) =>
  panel === 'Touch Panel' ? TOUCH_PANEL_COLORS.map(n => COLORS.find(c => c.name === n)!)
    : panel === 'Elysia' && material === 'Aluminum' ? COLORS.filter(c => c.name !== 'Wooden' && !c.frame)
    : COLORS.filter(c => !c.frame)

/** Elysia has no Accessories step: an N Touch panel is simply N touch keys on one block. */
export function elysiaTouches(size: string): Placed[] {
  const n = Number(size.match(/^(\d+)/)?.[1] ?? 0)
  return n ? [{ id: 'touch', tab: n, name: size, span: n, keys: n }] : []
}

/** Accessory modules available as tabs: 2, 4 and 6 module accessories. */
export const ACCESSORY_TABS = [2, 4, 6] as const

/**
 * Accessory blocks, named as in the Vitrum Master quotation 2026-27 (Zigbee list). Sockets are not here:
 * they come from the size variant ("6 Module 1 Socket (6A)"), so a "4M 2 GANG + 1 FAN + SOCKET" product is a
 * 2 Modular "2 GANG + 1 FAN" block on a 4 Module plate with one socket.
 * Keys = the gangs plus one touch key for each fan, dimmer or curtain control.
 */
/** 2 Module with one touch and a vertical dimmer slider beside it (drawn as the real plate, not as two keys) */
/** 2 Module with two touches and the curtain open / close touches (fixed symbols) beside them */
export const CURTAIN_2M = '2M 2 GANG + 1 CURTAIN'
export const DIMMER_2M = '2M 1 GANG + 1 DIMM'

const VITRUM_ACCESSORIES: Record<number, Array<{ name: string; keys: number }>> = {
  2: [
    { name: '2M 1 GANG Bell', keys: 1 },
    { name: '2M 1 (30A) 1 GANG', keys: 1 },
    { name: '2M 3 GANG', keys: 3 },
    { name: '2M 4 GANG', keys: 4 },
    { name: '2M 2 GANG + 1 FAN', keys: 2 },
    { name: DIMMER_2M, keys: 1 },
    { name: CURTAIN_2M, keys: 2 },
  ],
  4: [
    { name: '4M 4 GANG', keys: 4 },
    { name: '4M 4 GANG + 2 FAN', keys: 4 },
    { name: '4M 6 GANG + 1 FAN', keys: 6 },
    { name: '4M 8 GANG', keys: 8 },
  ],
  6: [
    { name: '6M 8 GANG + 2 FAN', keys: 8 },
    { name: '6M 9 GANG + 1 FAN', keys: 9 },
    { name: '6M 9 GANG + 1 DIMM', keys: 9 },
    { name: '6M 6 GANG + 1 DIMM + 1 FAN', keys: 6 },
    { name: '6M 8 GANG + 1 DIMM + 1 FAN', keys: 8 },
    { name: '6M 10 GANG', keys: 10 },
    { name: '6M 1HP + 9 GANG + 1 FAN', keys: 10 },
    { name: '6M 1HP + 11 GANG', keys: 12 },
    { name: '6M 12 GANG', keys: 12 },
  ],
}

/**
 * What a Vitrum accessory is made of: touches (gangs, plus a 1HP one) and fixed controls (a dimmer slider, fan
 * touches, curtain open / close). Only the touches are keys that take an icon.
 */
export function extrasOf(name: string): { dimm: boolean; fan: number; curtain: boolean; gangs: number } {
  const fan = /FAN/i.test(name) ? Number(name.match(/(\d+)\s*FAN/i)?.[1] ?? 1) : 0
  const gangs = Number(name.match(/(\d+)\s*GANG/i)?.[1] ?? 0) + (/1HP/i.test(name) ? 1 : 0)
  return { dimm: /DIMM/i.test(name), fan, curtain: /CURTAIN/i.test(name), gangs }
}
export const hasExtras = (name: string): boolean => { const e = extrasOf(name); return e.dimm || e.fan > 0 || e.curtain }
/** columns of the touches next to the fixed controls: one column for up to 2 touches, else two rows */
export const extrasKeyCols = (gangs: number): number => (gangs <= 2 ? 1 : Math.ceil(gangs / 2))

export function accessoriesFor(tab: number): string[] {
  return (VITRUM_ACCESSORIES[tab] ?? []).map(a => a.name)
}

/** Number of keys (buttons) an accessory shows on the panel: from the Vitrum list, else its leading number, else 1. */
export function keysFor(name: string): number {
  for (const list of Object.values(VITRUM_ACCESSORIES)) {
    const hit = list.find(a => a.name === name)
    if (hit) return hit.keys
  }
  const m = name.match(/^(\d+)\s/)
  return m ? Math.min(8, Number(m[1])) : 1
}

export interface Placed {
  id: string
  tab: number          // 2 / 4 / 6 Modular
  name: string
  span: number         // modules it occupies
  keys: number
}

export interface Wizard {
  panel: string
  material: string
  size: string
  sizeVariant: string
  accessories: Placed[]
  /** `${placedId}:${keyIndex}` → icon id */
  icons: Record<string, string>
  color: string
  technology: string
  qty: number
  note: string
  /** room / area this panel goes in (for the icon-chart PDF) */
  area?: string
  /** `${placedId}:${keyIndex}` → what that key switches, e.g. COB, FAN */
  loads?: Record<string, string>
  /** Elysia only: whether sockets go with this panel */
  socket?: '' | 'with' | 'without'
  /** socket name → how many, per panel */
  sockets?: Record<string, number>
  /** Touch Panel with ONE built-in socket: which side it sits on (two sockets are always one left, one right) */
  socketSide?: 'left' | 'right'
  /** Touch Panel with a socket: Universal (default) or Apple. Drawn the same; the PDF says "Apple socket" for Apple. */
  socketType?: 'none' | 'universal' | 'apple'
}

export const EMPTY_WIZARD: Wizard = {
  panel: '', material: '', size: '', sizeVariant: '', accessories: [], icons: {}, color: '', technology: '', qty: 1, note: '', area: '', loads: {}, socket: '', sockets: {},
}

export const moduleCount = (size: string) => Number(size.match(/^(\d+)/)?.[1] ?? 0)
export const usedModules = (list: Placed[]) => list.reduce((n, p) => n + p.span, 0)

/** Sockets built into a size variant, e.g. "6 Module 2 Socket (16A+6A)" -> ['16A', '6A']. */
export function socketsOf(variant: string): string[] {
  if (isProduct4M(variant) || isWide(variant)) return [] // drawn as part of the product plate
  if (!/Socket/i.test(variant)) return []
  const amps = variant.match(/\(([^)]+)\)/)?.[1].split('+').map(a => a.trim()) ?? []
  const count = Number(variant.match(/Module\s+(\d+)\s+Socket/i)?.[1] ?? 1)
  return Array.from({ length: count }, (_, i) => amps[i] ?? amps[0] ?? '6A')
}
/** Each socket takes 2 modules of the panel. */
export const SOCKET_MODULES = 2

/** Tabs that fit in the chosen size (a 4 Modular accessory needs at least a 4 Module panel). */
export const tabsFor = (size: string) => ACCESSORY_TABS.filter(t => t <= moduleCount(size))

export function placeAccessory(w: Wizard, tab: number, name: string): { next: Wizard; ok: boolean } {
  const modules = moduleCount(w.size)
  if (usedModules(w.accessories) + socketsOf(w.sizeVariant).length * SOCKET_MODULES + tab > modules) return { next: w, ok: false }
  const id = `a${Date.now().toString(36)}${w.accessories.length}`
  return { next: { ...w, accessories: [...w.accessories, { id, tab, name, span: tab, keys: keysFor(name) }] }, ok: true }
}

export function removeAccessory(w: Wizard, id: string): Wizard {
  const icons = Object.fromEntries(Object.entries(w.icons).filter(([k]) => !k.startsWith(`${id}:`)))
  return { ...w, accessories: w.accessories.filter(p => p.id !== id), icons }
}

export function isStepValid(step: number, w: Wizard): boolean {
  switch (step) {
    case 0: return !!w.panel
    case 1: return !!w.material
    case 2: return !!w.size
    case 3: return w.panel === 'Elysia' ? w.socket === 'without' || (w.socket === 'with' && socketCount(w) > 0) : w.accessories.length > 0
    case 4: return true
    case 5: return !!w.color
    case 6: return !!w.technology
    default: return false
  }
}

/** Short value shown above a finished step's circle. */
export function caption(step: number, w: Wizard): string {
  switch (step) {
    case 0: return w.panel
    case 1: return w.material
    case 2: return w.size
    case 3: return w.panel !== 'Elysia' || !w.socket ? '' : w.socket === 'with' ? 'With socket' : 'No socket'
    case 5: return w.color
    case 6: return w.technology
    default: return ''
  }
}

/** Resets one step's choices (and anything that depended on them). */
export function clearStep(step: number, w: Wizard): Wizard {
  switch (step) {
    case 0: return { ...w, panel: '' }
    case 1: return { ...w, material: '' }
    case 2: return { ...w, size: '', sizeVariant: '', accessories: [], icons: {} }
    case 3: return w.panel === 'Elysia' ? { ...w, socket: '', sockets: {} } : { ...w, accessories: [], icons: {} }
    case 4: return { ...w, icons: {} }
    case 5: return { ...w, color: '' }
    case 6: return { ...w, technology: '' }
    default: return { ...w, qty: 1, note: '' }
  }
}

/** "2 Modular: 2 Switch, Bell" lines for the order summary. */
export function accessorySummary(list: Placed[]): Array<{ group: string; items: string }> {
  const groups = new Map<string, string[]>()
  list.forEach(p => {
    const group = p.id === AUTO_TOUCHES ? 'Touches' : `${p.tab} Modular`
    groups.set(group, [...(groups.get(group) ?? []), p.id === AUTO_TOUCHES ? `${p.keys} touches` : p.name])
  })
  return [...groups].map(([group, names]) => ({ group, items: names.join(', ') }))
}

/** id of the one block that fills a Touch Panel plate */
export const AUTO_TOUCHES = 'auto'

/**
 * The touches of a Touch Panel, from its size alone: two per free module (a socket takes 2 modules),
 * at most 12 on a plate, or 10 when it carries a socket.
 */
export function autoTouches(size: string, variant: string): Placed[] {
  if ((size === '6 Module' || size === '8 Module' || size === '12 Module') && isWide(variant)) return [{ id: AUTO_TOUCHES, tab: moduleCount(size), name: variant, span: moduleCount(size), keys: wideKeys(variant) }]
  if (size === '4 Module' && KEYS_4M[variant]) return [{ id: AUTO_TOUCHES, tab: 4, name: variant, span: 4, keys: KEYS_4M[variant] }]
  if (size === '2 Module' && KEYS_2M[variant]) return [{ id: AUTO_TOUCHES, tab: 2, name: variant, span: 2, keys: KEYS_2M[variant] }]
  const free = moduleCount(size) - socketsOf(variant).length * SOCKET_MODULES
  if (free <= 0) return []
  const keys = Math.min(free * 2, socketsOf(variant).length ? 10 : 12)
  return [{ id: AUTO_TOUCHES, tab: free, name: 'Touch Panel', span: free, keys }]
}

/**
 * The live site shows a ₹ price (e.g. ₹ 4,345 for 6 Module / Touch Panel / Glass / 2 Switch / Black / Remote Based)
 * but its price list was not captured. Fill PRICE_RATES to switch the price on; until then it returns null.
 */
export const PRICE_RATES: null | { base: Record<string, number>; perAccessory: number; technology: Record<string, number> } = null

export function computePrice(w: Wizard): number | null {
  if (!PRICE_RATES || !w.size) return null
  const base = PRICE_RATES.base[w.size]
  if (base == null) return null
  return base + w.accessories.length * PRICE_RATES.perAccessory + (PRICE_RATES.technology[w.technology] ?? 0)
}

export const rupees = (n: number | null) => (n == null ? '₹ —' : `₹ ${n.toLocaleString('en-IN')}`)

/** Light colours need dark outlines on the preview. */
export function isLight(hex: string): boolean {
  const n = parseInt(hex.slice(1), 16)
  const lum = 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)
  return lum > 150
}

/** Which sockets go on the left and right of a panel. Two: one each. One: the chosen side (default right, like the real plate). */
export function socketSides(variant: string, side?: 'left' | 'right'): { left?: string; right?: string } {
  const list = socketsOf(variant)
  if (list.length >= 2) return { left: list[0], right: list[1] }
  if (list.length === 1) return side === 'left' ? { left: list[0] } : { right: list[0] }
  return {}
}

/** Any 12 Module panel with two sockets: ten round touches in two rows of five, both sockets along the bottom. */
export const socketsHorizontal = (variant: string): boolean => /^12\s*Module/i.test(variant) && socketsOf(variant).length === 2
