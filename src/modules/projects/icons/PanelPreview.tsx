import { Fragment, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { moduleCount, usedModules, socketsOf, socketSides, socketsHorizontal, extrasOf, hasExtras, extrasKeyCols, isStacked, SOCKET_2M, FAN_2M, isProduct4M, rightOf4M, wideLayout, elysiaGrid, elysiaSlabs, elysiaTri, elysiaColumns, SOCKET_MODULES, isLight, COLORS, type Placed } from './iconsData'
import { iconById } from './iconLibrary'

interface Props {
  size: string
  /** chosen size variant; may include built-in sockets */
  variant?: string
  placed: Placed[]
  icons: Record<string, string>
  /** chosen colour name; the panel is black until one is picked */
  color?: string
  /** clicking a key (for assigning an icon) */
  onKey?: (placedId: string, keyIndex: number) => void
  /** clicking the small x on a block */
  onRemove?: (placedId: string) => void
  /** clicking the small x on a key that has an icon (to take the icon off) */
  onClearIcon?: (placedId: string, keyIndex: number) => void
  /** with one socket: which side it is on (two sockets are always one each side) */
  socketSide?: 'left' | 'right'
  /** drag the single socket to the other side (or tap its arrows) */
  onSocketSide?: (side: 'left' | 'right') => void
}

/** Curtain touch symbol: open = arrows pointing apart, close = arrows pointing together, a thin line between */
function CurtainSymbol({ kind, color }: { kind: 'open' | 'close'; color: string }) {
  const open = kind === 'open'
  return (
    <svg width="26" height="26" viewBox="0 0 26 26" fill={color} aria-hidden>
      <polygon points={open ? '4,13 10,8.5 10,17.5' : '10,13 4,8.5 4,17.5'} />
      <polygon points={open ? '22,13 16,8.5 16,17.5' : '16,13 22,8.5 22,17.5'} />
      <rect x="12.4" y="7" width="1.2" height="12" />
    </svg>
  )
}

/** Fan touch symbol: three blades round a hub */
function FanSymbol({ color }: { color: string }) {
  return (
    <svg width="26" height="26" viewBox="0 0 26 26" fill={color} aria-hidden>
      <circle cx="13" cy="13" r="2.2" />
      {[0, 120, 240].map(a => (
        <path key={a} transform={`rotate(${a} 13 13)`} d="M13 11 C9 6 12 2.5 14.5 4.5 C16.5 6.5 15 9.5 13.8 11 Z" />
      ))}
    </svg>
  )
}

/** Right half of a 4M product: a universal socket, with a C type and a USB port beside it when `usb` */
function SocketFace4M({ usb, light, px = 92 }: { usb: boolean; light: boolean; px?: number }) {
  const w = usb ? 150 : 100
  // on a light plate the real socket is a white face with black pins; on a dark plate a dark face with pale pins
  const face = light ? '#fbfaf6' : '#1c1c20', pin = light ? '#1c1c20' : '#cfcfd2', hub = light ? '#4a4a50' : '#8a8a90', port = light ? '#fbfaf6' : '#0c0c0f'
  return (
    <svg width={usb ? px * 1.35 : px} height={px} viewBox={`0 0 ${w} 100`} aria-label={usb ? 'Socket with USB and C type' : 'Socket'}>
      <rect x="1" y="1" width={w - 2} height="98" rx="5" fill={light ? '#dcd8cc' : '#4a4a50'} />
      <rect x="7" y="7" width={w - 14} height="86" rx="3" fill={face} />
      <rect x="47" y="16" width="6" height="18" rx="2" fill={pin} />
      <circle cx="50" cy="52" r="4.5" fill={hub} />
      <rect x="22" y="70" width="18" height="6" rx="2" fill={pin} />
      <rect x="60" y="70" width="18" height="6" rx="2" fill={pin} />
      {usb && (
        <g>
          <line x1="98" y1="14" x2="98" y2="86" stroke={light ? '#c9c5b8' : '#3a3a40'} strokeWidth="1" />
          <rect x="108" y="22" width="26" height="10" rx="5" fill={port} stroke={pin} strokeWidth="1.5" />
          <rect x="110" y="52" width="22" height="30" rx="2" fill={port} stroke={pin} strokeWidth="1.5" />
          <rect x="114" y="58" width="14" height="5" fill={pin} />
        </g>
      )}
    </svg>
  )
}

/** Plate widths in px, in proportion to the real Vitrum plates (a 2 Module plate is square, 12 Module is the widest) */
const VITRUM_WIDTH: Record<number, number> = { 2: 190, 3: 250, 4: 330, 6: 470, 8: 560, 12: 560 }

export const colorHex = (name?: string) => COLORS.find(c => c.name === name)?.hex ?? '#000000'
/** frame colour of a two-tone plate (Black + White, Black + Silver); none for plain colours */
export const colorFrame = (name?: string) => COLORS.find(c => c.name === name)?.frame

/** keys inside a block: one row when they fit the block's modules, otherwise two rows */
const keyColumns = (keys: number, span: number) => (keys <= span ? keys : Math.ceil(keys / 2))

/** icon colour: orange when the key is off, white when it is on (dark on light plates, which would hide white) */
const OFF = '#ff8a1f'
const onColor = (light: boolean) => (light ? '#1f2937' : '#ffffff')

const SHEEN = 'linear-gradient(135deg, rgba(255,255,255,.28) 0%, rgba(255,255,255,0) 38%, rgba(0,0,0,.20) 100%)'

/** engraving colour on an 8 Touch plate: white, except on pale plates where white would vanish */
export const engraveInk = (hex: string) => (['#ffffff', '#c0c0c0'].includes(hex) ? '#26262b' : '#ffffff')

/** width / height of one slab of the 8 Touch plate, measured from a picture of the real one */
const WIDE_RATIO = 2.2

/** Elysia 8 Touch: two wide slabs with a dark gap, an icon in each corner. */
function WidePlate({ hex, icons, on, onKey, onClearIcon }: {
  hex: string; icons: Record<string, string>; on: Record<string, boolean>
  onKey: (id: string, k: number) => void; onClearIcon?: (id: string, k: number) => void
}) {
  const [hover, setHover] = useState<string | null>(null)
  const slab = hex === '#000000' ? '#2b2b2f' : hex
  const ink = engraveInk(hex)
  return (
    <div className="w-full flex flex-col gap-3" style={{ maxWidth: 340, background: '#0b0b10', borderRadius: 4, padding: 4, boxShadow: '0 14px 28px rgba(0,0,0,.55)' }}>
      {[0, 1].map(si => (
        <div
          key={si}
          className="grid grid-cols-2 grid-rows-2"
          style={{ aspectRatio: `${WIDE_RATIO}`, borderRadius: 3, background: `linear-gradient(165deg, rgba(255,255,255,.26), rgba(255,255,255,.03) 45%, rgba(0,0,0,.22)), ${slab}` }}
        >
          {[0, 1, 2, 3].map(q => {
            const k = si * 4 + q
            const id = 'touch'
            const icon = iconById(icons[`${id}:${k}`] ?? '')
            const tone = on[`${id}:${k}`] || hover === `${id}:${k}` ? OFF : ink
            return (
              <div key={q} className="relative min-h-0" onMouseEnter={() => setHover(`${id}:${k}`)} onMouseLeave={() => setHover(null)}>
                <button type="button" onClick={() => onKey(id, k)} className="absolute inset-0 flex items-center justify-center hover:bg-white/5" aria-label={`Touch ${k + 1}`}>
                  {icon ? (
                    <span
                      role="img"
                      aria-label={icon.name}
                      className="block w-7 h-7"
                      style={{
                        background: tone,
                        WebkitMaskImage: `url(${icon.src})`, maskImage: `url(${icon.src})`,
                        WebkitMaskSize: 'contain', maskSize: 'contain', WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
                        WebkitMaskPosition: 'center', maskPosition: 'center',
                      } as React.CSSProperties}
                    />
                  ) : (
                    <span className="block w-1.5 h-1.5 rounded-full" style={{ background: ink, opacity: .6 }} />
                  )}
                </button>
                {icon && onClearIcon && (
                  <button
                    type="button"
                    onClick={() => onClearIcon(id, k)}
                    className="absolute top-1 right-1 w-4 h-4 rounded-full bg-red-500 hover:bg-red-400 text-white flex items-center justify-center shadow"
                    aria-label={`Remove icon from touch ${k + 1}`}
                    title="Remove this icon"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            )
          })}
        </div>
      ))}
    </div>
  )
}

/** Elysia 4 / 8 Touch: stacked glass slabs, a touch zone (LED dot + icon) in each corner. */
function SlabPlate({ slabs, hex, light, icons, on, onKey, onClearIcon }: {
  slabs: number; hex: string; light: boolean; icons: Record<string, string>; on: Record<string, boolean>
  onKey: (id: string, k: number) => void; onClearIcon?: (id: string, k: number) => void
}) {
  const [hover, setHover] = useState<string | null>(null)
  const slab = hex === '#000000' ? '#2b2b2f' : hex
  const lineEdge = light ? 'rgba(0,0,0,.2)' : 'rgba(255,255,255,.1)'
  const corner = [
    { v: 'top', h: 'left' }, { v: 'top', h: 'right' }, { v: 'bottom', h: 'left' }, { v: 'bottom', h: 'right' },
  ] as const
  return (
    <div
      className="w-full"
      style={{
        maxWidth: slabs === 1 ? 240 : 300, background: `${SHEEN}, ${hex}`, borderRadius: 6, padding: 8,
        boxShadow: '0 14px 28px rgba(0,0,0,.55), 0 2px 4px rgba(0,0,0,.4), inset 0 1px 0 rgba(255,255,255,.25)',
        border: light ? '1px solid #8b8b8b' : '1px solid rgba(255,255,255,.06)',
      }}
    >
      <div className="flex flex-col gap-1">
        {Array.from({ length: slabs }, (_, si) => (
          <div
            key={si}
            className="relative w-full"
            style={{
              aspectRatio: slabs === 1 ? '1 / 1' : '2 / 1', borderRadius: 3, border: `1px solid ${lineEdge}`,
              background: `linear-gradient(165deg, rgba(255,255,255,.16), rgba(255,255,255,.03) 45%, rgba(0,0,0,.28)), ${slab}`,
              boxShadow: 'inset 0 1px 0 rgba(255,255,255,.18), inset 0 -1px 2px rgba(0,0,0,.5)',
            }}
          >
            {corner.map((c, q) => {
              const k = si * 4 + q
              const id = 'touch'
              const icon = iconById(icons[`${id}:${k}`] ?? '')
              const lit = !!on[`${id}:${k}`] || hover === `${id}:${k}`
              const tone = icon ? (lit ? onColor(light) : OFF) : light ? 'rgba(0,0,0,.55)' : 'rgba(255,255,255,.9)'
              const pos = { [c.v]: 0, [c.h]: 0 } as Record<string, number>
              return (
                <div key={q} className="absolute w-1/2 h-1/2" style={pos} onMouseEnter={() => setHover(`${id}:${k}`)} onMouseLeave={() => setHover(null)}>
                  <button
                    type="button"
                    onClick={() => onKey(id, k)}
                    className="absolute inset-0 hover:bg-white/5 transition-colors"
                    aria-label={`Touch ${k + 1}`}
                  >
                    {icon && (
                      <span
                        role="img"
                        aria-label={icon.name}
                        className="absolute w-7 h-7 block transition-colors"
                        style={{
                          [c.v]: '28%', [c.h]: '26%', background: tone,
                          WebkitMaskImage: `url(${icon.src})`, maskImage: `url(${icon.src})`,
                          WebkitMaskSize: 'contain', maskSize: 'contain', WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
                          WebkitMaskPosition: 'center', maskPosition: 'center',
                          filter: `drop-shadow(0 0 4px ${lit && !light ? 'rgba(255,255,255,.6)' : 'rgba(255,138,31,.5)'})`,
                        } as React.CSSProperties}
                      />
                    )}
                  </button>
                  {icon && onClearIcon && (
                    // sits on the icon's top corner nearest the slab centre, so it never floats in the middle
                    <div className="absolute w-7 h-7 pointer-events-none" style={{ [c.v]: '28%', [c.h]: '26%' } as React.CSSProperties}>
                      <button
                        type="button"
                        onClick={() => onClearIcon(id, k)}
                        className="pointer-events-auto absolute -top-2 w-4 h-4 rounded-full bg-red-500 hover:bg-red-400 text-white flex items-center justify-center shadow"
                        style={{ [c.h === 'left' ? 'right' : 'left']: -8 } as React.CSSProperties}
                        aria-label={`Remove icon from touch ${k + 1}`}
                        title="Remove this icon"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        ))}
      </div>
    </div>
  )
}

/** width / height of one tall slab of the 6 Touch plate, measured from a photo of the real one */
const COL_RATIO = 0.36

/** Elysia 6 Touch: three tall slabs side by side. Keys run along the top row (0-2), then the bottom row (3-5). */
function ColumnPlate({ cols, hex, light, icons, on, onKey, onClearIcon }: {
  cols: number; hex: string; light: boolean; icons: Record<string, string>; on: Record<string, boolean>
  onKey: (id: string, k: number) => void; onClearIcon?: (id: string, k: number) => void
}) {
  const [hover, setHover] = useState<string | null>(null)
  const slab = hex === '#000000' ? '#2b2b2f' : hex
  return (
    <div
      className="w-full grid gap-1"
      style={{
        maxWidth: 300, gridTemplateColumns: `repeat(${cols}, 1fr)`, background: '#0b0b10', borderRadius: 3, padding: 2,
        boxShadow: '0 14px 28px rgba(0,0,0,.55), 0 2px 4px rgba(0,0,0,.4)',
      }}
    >
      {Array.from({ length: cols }, (_, c) => (
        <div
          key={c}
          className="flex flex-col"
          style={{
            aspectRatio: `${COL_RATIO}`, borderRadius: 2,
            border: `1px solid ${light ? 'rgba(0,0,0,.2)' : 'rgba(255,255,255,.12)'}`,
            background: `linear-gradient(165deg, rgba(255,255,255,.16), rgba(255,255,255,.03) 45%, rgba(0,0,0,.22)), ${slab}`,
          }}
        >
          {[c, c + cols].map(k => {
            const id = 'touch'
            const icon = iconById(icons[`${id}:${k}`] ?? '')
            const lit = !!on[`${id}:${k}`] || hover === `${id}:${k}`
            const tone = lit ? onColor(light) : OFF
            return (
              <div key={k} className="relative flex-1" onMouseEnter={() => setHover(`${id}:${k}`)} onMouseLeave={() => setHover(null)}>
                <button
                  type="button"
                  onClick={() => onKey(id, k)}
                  className="absolute inset-0 flex items-center justify-center hover:bg-white/5 transition-colors"
                  aria-label={`Touch ${k + 1}`}
                >
                  {icon ? (
                    <span
                      role="img"
                      aria-label={icon.name}
                      className="block w-8 h-8 transition-colors"
                      style={{
                        background: tone,
                        WebkitMaskImage: `url(${icon.src})`, maskImage: `url(${icon.src})`,
                        WebkitMaskSize: 'contain', maskSize: 'contain', WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
                        WebkitMaskPosition: 'center', maskPosition: 'center',
                        filter: `drop-shadow(0 0 4px ${lit && !light ? 'rgba(255,255,255,.6)' : 'rgba(255,138,31,.5)'})`,
                      } as React.CSSProperties}
                    />
                  ) : (
                    <span className="block w-1.5 h-1.5 rounded-full" style={{ background: light ? 'rgba(0,0,0,.35)' : 'rgba(255,255,255,.55)' }} />
                  )}
                </button>
                {icon && onClearIcon && (
                  <button
                    type="button"
                    onClick={() => onClearIcon(id, k)}
                    className="absolute top-1 right-1 w-4 h-4 rounded-full bg-red-500 hover:bg-red-400 text-white flex items-center justify-center shadow"
                    aria-label={`Remove icon from touch ${k + 1}`}
                    title="Remove this icon"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            )
          })}
        </div>
      ))}
    </div>
  )
}

/** Elysia 1 / 2 / 3 Touch: a square plate cut into 1, 2 (tall halves) or 3 (two left + one tall right) touches. */
function TriPlate({ n, hex, light, icons, on, onKey, onClearIcon }: {
  n: number; hex: string; light: boolean; icons: Record<string, string>; on: Record<string, boolean>
  onKey: (id: string, k: number) => void; onClearIcon?: (id: string, k: number) => void
}) {
  const [hover, setHover] = useState<string | null>(null)
  const glass = hex === '#000000' ? '#2b2b2f' : hex
  const edge = light ? 'rgba(0,0,0,.2)' : 'rgba(255,255,255,.12)'
  // key 0 top-left, key 1 bottom-left, key 2 the tall one on the right
  const cells = n === 1 ? [{ col: 1, row: '1 / 2' }]
    : n === 2 ? [{ col: 1, row: '1 / 2' }, { col: 2, row: '1 / 2' }]
    : [{ col: 1, row: '1 / 2' }, { col: 1, row: '2 / 3' }, { col: 2, row: '1 / 3' }]
  return (
    <div
      className="w-full"
      style={{
        maxWidth: 240, aspectRatio: '1 / 1', background: `${SHEEN}, ${hex}`, borderRadius: 6, padding: 8,
        boxShadow: '0 14px 28px rgba(0,0,0,.55), 0 2px 4px rgba(0,0,0,.4), inset 0 1px 0 rgba(255,255,255,.25)',
        border: light ? '1px solid #8b8b8b' : '1px solid rgba(255,255,255,.06)',
      }}
    >
      <div className="grid w-full h-full gap-1" style={{ gridTemplateColumns: n === 1 ? '1fr' : '1fr 1fr', gridTemplateRows: n === 3 ? '1fr 1fr' : '1fr' }}>
        {cells.map((c, k) => {
          const id = 'touch'
          const icon = iconById(icons[`${id}:${k}`] ?? '')
          const lit = !!on[`${id}:${k}`] || hover === `${id}:${k}`
          const tone = lit ? onColor(light) : OFF
          return (
            <div
              key={k}
              className="relative"
              style={{ gridColumn: c.col, gridRow: c.row }}
              onMouseEnter={() => setHover(`${id}:${k}`)}
              onMouseLeave={() => setHover(null)}
            >
              <button
                type="button"
                onClick={() => onKey(id, k)}
                className="absolute inset-0 flex items-center justify-center hover:brightness-110 transition"
                style={{
                  borderRadius: 3, border: `1px solid ${edge}`,
                  background: `linear-gradient(165deg, rgba(255,255,255,.16), rgba(255,255,255,.03) 45%, rgba(0,0,0,.28)), ${glass}`,
                  boxShadow: 'inset 0 1px 0 rgba(255,255,255,.18), inset 0 -1px 2px rgba(0,0,0,.5)',
                }}
                aria-label={`Touch ${k + 1}`}
              >
                {icon && (
                  <span
                    role="img"
                    aria-label={icon.name}
                    className="block w-8 h-8 transition-colors"
                    style={{
                      background: tone,
                      WebkitMaskImage: `url(${icon.src})`, maskImage: `url(${icon.src})`,
                      WebkitMaskSize: 'contain', maskSize: 'contain', WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
                      WebkitMaskPosition: 'center', maskPosition: 'center',
                      filter: `drop-shadow(0 0 4px ${lit && !light ? 'rgba(255,255,255,.6)' : 'rgba(255,138,31,.5)'})`,
                    } as React.CSSProperties}
                  />
                )}
              </button>
              {icon && onClearIcon && (
                <button
                  type="button"
                  onClick={() => onClearIcon(id, k)}
                  className="absolute top-1 right-1 w-4 h-4 rounded-full bg-red-500 hover:bg-red-400 text-white flex items-center justify-center shadow"
                  aria-label={`Remove icon from touch ${k + 1}`}
                  title="Remove this icon"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function PanelPreview({ size, variant, placed, icons, color, onKey, onRemove, onClearIcon, socketSide, onSocketSide }: Props) {
  const [on, setOn] = useState<Record<string, boolean>>({})
  const [hover, setHover] = useState<string | null>(null)
  const modules = moduleCount(size) || 6
  // an Elysia plate is laid out by its touch grid, not by modules
  const touch = placed.length === 1 && placed[0].id === 'touch' ? elysiaGrid(placed[0].keys) : null
  const sockets = socketsOf(variant ?? '')
  // 12 Module "Socket H": the two sockets sit side by side along the bottom, under the keys
  const horiz = socketsHorizontal(variant ?? '')
  const sides = horiz ? {} as { left?: string; right?: string } : socketSides(variant ?? '', socketSide)
  // sockets stand in their own columns on the left / right; the keys sit between them
  const sideCols = horiz ? 0 : sockets.length * SOCKET_MODULES
  const cols = touch ? touch[0] : horiz ? 6 : Math.min(modules - sideCols, 6) || Math.min(modules, 6)
  const free = horiz ? Math.max(0, 6 - usedModules(placed)) : Math.max(0, modules - usedModules(placed) - sideCols)
  const hex = colorHex(color)
  const frame = colorFrame(color)
  const light = isLight(hex)
  // the block, key and label tones follow the plate colour so a white plate still reads as a real one
  const recess = light ? 'rgba(0,0,0,.07)' : 'rgba(255,255,255,.07)'
  const edge = light ? 'rgba(0,0,0,.16)' : 'rgba(255,255,255,.14)'
  const ink = light ? 'rgba(0,0,0,.65)' : 'rgba(255,255,255,.8)'

  // with two sockets, one sits on the far left and the other on the far right
  const movable = sockets.length === 1 && !!onSocketSide
  // a panel with sockets looks like the real one: bare plate, big socket faces at the ends, small outlined keys between
  const photo = !(placed.length === 1 && placed[0].id === 'touch') // every Vitrum Touch Panel size; Elysia keeps its own plates
  // Pointer-based drag (mouse, finger or pen): the socket follows the pointer; where it is let go decides the side.
  const gridRef = useRef<HTMLDivElement>(null)
  const dragFrom = useRef<number | null>(null)
  const [dragDx, setDragDx] = useState<number | null>(null)
  const socketBox = (amp: string, i: number, side: 'left' | 'right', tight = false) => (
          <div
            key={`socket-${i}-${amp}`}
            className={`rounded-lg flex flex-col items-center justify-center gap-1.5 py-3 ${movable ? 'cursor-grab active:cursor-grabbing' : ''}`}
            style={{ background: photo ? 'transparent' : recess, border: photo ? 'none' : `1px solid ${edge}`, minHeight: photo ? (tight ? 130 : 168) : 112, ...(movable ? { touchAction: 'none', userSelect: 'none', position: 'relative', zIndex: dragDx !== null ? 10 : undefined, transform: dragDx !== null ? `translateX(${dragDx}px)` : undefined, boxShadow: dragDx !== null ? '0 8px 20px rgba(0,0,0,.5)' : undefined } : {}) }}
            title={movable ? `${amp} Socket - drag to the left or right` : `${amp} Socket`}
            onPointerDown={movable ? e => {
              if ((e.target as HTMLElement).closest('button')) return
              dragFrom.current = e.clientX; setDragDx(0)
              e.currentTarget.setPointerCapture(e.pointerId)
            } : undefined}
            onPointerMove={movable ? e => { if (dragFrom.current !== null) setDragDx(e.clientX - dragFrom.current) } : undefined}
            onPointerUp={movable ? e => {
              if (dragFrom.current === null) return
              const r = gridRef.current?.getBoundingClientRect()
              if (r) onSocketSide!(e.clientX < r.left + r.width / 2 ? 'left' : 'right')
              dragFrom.current = null; setDragDx(null)
            } : undefined}
            onPointerCancel={movable ? () => { dragFrom.current = null; setDragDx(null) } : undefined}
          >
            {photo ? (
              // Vitrum socket: a dark square set in a pale (or, on a dark plate, grey) frame, with the universal pin slots
              <div className="w-[128px] h-[128px] flex items-center justify-center">
              <div
                className="relative w-[92px] h-[92px] rounded-[3px]"
                style={{ background: light ? '#efe9dc' : '#4a4a50', boxShadow: '0 1px 2px rgba(0,0,0,.45)', transform: 'scale(1.38)' }}
              >
                <div className="absolute inset-[7px] rounded-[2px]" style={{ background: '#1c1c20' }}>
                  <span className="absolute left-1/2 top-[10px] -translate-x-1/2 w-1.5 h-4 rounded-[2px]" style={{ background: '#cfcfd2' }} />
                  <span className="absolute left-1/2 top-[30px] -translate-x-1/2 w-2 h-2 rounded-full" style={{ background: '#8a8a90' }} />
                  <span className="absolute left-[13px] bottom-[14px] w-4 h-1.5 rounded-[2px]" style={{ background: '#cfcfd2' }} />
                  <span className="absolute right-[13px] bottom-[14px] w-4 h-1.5 rounded-[2px]" style={{ background: '#cfcfd2' }} />
                </div>
              </div>
              </div>
            ) : (
              <>
                <div
                  className="relative w-[64px] h-[64px] rounded-xl"
                  style={{ background: 'linear-gradient(145deg,#fafafa,#d4d4d8)', boxShadow: '0 2px 5px rgba(0,0,0,.45), inset 0 0 0 2px #a1a1aa' }}
                >
                  <span className="absolute left-1/2 top-[11px] -translate-x-1/2 w-2 h-3 rounded-sm bg-gray-800" />
                  <span className="absolute left-[14px] bottom-[11px] w-2 h-3 rounded-sm bg-gray-800" />
                  <span className="absolute right-[14px] bottom-[11px] w-2 h-3 rounded-sm bg-gray-800" />
                </div>
                <span className="text-[10px] font-semibold tracking-wide" style={{ color: ink }}>{amp} SOCKET</span>
              </>
            )}
            {movable && (
              <button type="button" onClick={() => onSocketSide!(side === 'left' ? 'right' : 'left')}
                className="text-[10px] px-1.5 rounded border" style={{ color: ink, borderColor: edge }}
                aria-label={`Move socket to the ${side === 'left' ? 'right' : 'left'}`}>
                {side === 'left' ? 'Move right →' : '← Move left'}
              </button>
            )}
          </div>
  )

  const isTouchPlate = placed.length === 1 && placed[0].id === 'touch'
  const toggleOrPlace = (id: string, k: number) =>
    icons[`${id}:${k}`] ? setOn(o => ({ ...o, [`${id}:${k}`]: !o[`${id}:${k}`] })) : onKey?.(id, k)
  if (isTouchPlate && elysiaTri(placed[0].keys)) return (
    <TriPlate n={placed[0].keys} hex={hex} light={light} icons={icons} on={on} onKey={toggleOrPlace} onClearIcon={onClearIcon} />
  )
  const columns = isTouchPlate ? elysiaColumns(placed[0].keys) : 0
  if (columns) return (
    <ColumnPlate cols={columns} hex={hex} light={light} icons={icons} on={on} onKey={toggleOrPlace} onClearIcon={onClearIcon} />
  )
  const slabs = isTouchPlate ? elysiaSlabs(placed[0].keys) : 0
  if (slabs === 2) return <WidePlate hex={hex} icons={icons} on={on} onKey={toggleOrPlace} onClearIcon={onClearIcon} />
  if (slabs) return (
    <SlabPlate
      slabs={slabs} hex={hex} light={light} icons={icons} on={on}
      onKey={(id, k) => (icons[`${id}:${k}`] ? setOn(o => ({ ...o, [`${id}:${k}`]: !o[`${id}:${k}`] })) : onKey?.(id, k))}
      onClearIcon={onClearIcon}
    />
  )

  // 2M SOCKET: a small touch on top and the socket filling the rest of the square plate
  if ((variant ?? '') === SOCKET_2M && placed[0]) {
    const id = `${placed[0].id}:0`
    const icon = iconById(icons[id] ?? '')
    const lit = !!on[id] || hover === id
    const ring2 = light ? 'rgba(60,60,60,.8)' : 'rgba(215,215,215,.65)'
    return (
      <div className="w-full" style={{ maxWidth: 190, background: `${SHEEN}, ${hex}`, borderRadius: 16, padding: '18px 14px 10px',
        boxShadow: '0 14px 28px rgba(0,0,0,.55), 0 2px 4px rgba(0,0,0,.4), inset 0 1px 0 rgba(255,255,255,.4), inset 0 -2px 5px rgba(0,0,0,.3)',
        border: frame ? `5px solid ${frame}` : light ? '1px solid #8b8b8b' : '1px solid rgba(255,255,255,.08)' }}>
        <div className="flex justify-center relative mb-2" onMouseEnter={() => setHover(id)} onMouseLeave={() => setHover(null)}>
          <div className="relative">
          <button type="button" onClick={() => toggleOrPlace(placed[0].id, 0)} aria-label="Socket plate touch"
            className="w-[56px] h-[24px] rounded-md flex items-center justify-center hover:brightness-125 transition" style={{ background: 'transparent', border: `1.5px solid ${ring2}` }}>
            {icon && (
              <span role="img" aria-label={icon.name} className="w-4 h-4 block"
                style={{ background: lit ? onColor(light) : OFF, WebkitMaskImage: `url(${icon.src})`, maskImage: `url(${icon.src})`, WebkitMaskSize: 'contain', maskSize: 'contain', WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat', WebkitMaskPosition: 'center', maskPosition: 'center' }} />
            )}
          </button>
          {icon && onClearIcon && (
            <button type="button" onClick={() => onClearIcon(placed[0].id, 0)} title="Remove this icon" aria-label="Remove this icon"
              className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-red-500 hover:bg-red-400 text-white flex items-center justify-center shadow">
              <X className="w-3 h-3" />
            </button>
          )}
          </div>
        </div>
        <div className="flex justify-center">{socketBox(sockets[0], 0, 'left', true)}</div>
      </div>
    )
  }

  // 2M 2 GANG + 1 FAN, like the real plate: touches down the left, fan up / down on the right,
  // and a middle row with a dot, the fan symbol and the speed bars
  if (((variant ?? '') === FAN_2M || isProduct4M(variant ?? '') || wideLayout(variant ?? '')) && placed[0]) {
    const ring2 = light ? 'rgba(60,60,60,.8)' : 'rgba(215,215,215,.65)'
    const ink2 = light ? 'rgba(60,60,60,.85)' : 'rgba(225,225,225,.85)'
    const touchBtn = (k: number, opts?: { round?: boolean; hp?: boolean }) => {
      const id = `${placed[0].id}:${k}`
      const icon = iconById(icons[id] ?? '')
      const lit = !!on[id] || hover === id
      return (
        <div className="flex justify-center" onMouseEnter={() => setHover(id)} onMouseLeave={() => setHover(null)}>
          <div className="relative">
          <button type="button" onClick={() => toggleOrPlace(placed[0].id, k)} aria-label={`Fan plate touch ${k + 1}`}
            className={`w-[44px] h-[44px] ${opts?.round ? 'rounded-full' : 'rounded-lg'} flex items-center justify-center hover:brightness-125 transition`} style={{ background: 'transparent', border: `1.5px solid ${ring2}` }}>
            {!icon && opts?.hp && <span className="text-[10px] font-bold" style={{ color: ink2 }}>HP</span>}
            {icon && (
              <span role="img" aria-label={icon.name} className="w-5 h-5 block"
                style={{ background: lit ? onColor(light) : OFF, WebkitMaskImage: `url(${icon.src})`, maskImage: `url(${icon.src})`, WebkitMaskSize: 'contain', maskSize: 'contain', WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat', WebkitMaskPosition: 'center', maskPosition: 'center' }} />
            )}
          </button>
          {icon && onClearIcon && (
            <button type="button" onClick={() => onClearIcon(placed[0].id, k)} title="Remove this icon" aria-label="Remove this icon"
              className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-red-500 hover:bg-red-400 text-white flex items-center justify-center shadow">
              <X className="w-3 h-3" />
            </button>
          )}
          </div>
        </div>
      )
    }
    const fanBtn = (up: boolean) => (
      <div className="flex justify-center">
        <div className="w-[44px] h-[44px] rounded-lg flex items-center justify-center" title={up ? 'Fan speed up' : 'Fan speed down'} style={{ border: `1.5px solid ${ring2}` }}>
          <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke={ink2} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <polyline points={up ? '4,12 9,6 14,12' : '4,6 9,12 14,6'} />
          </svg>
        </div>
      </div>
    )
    const wide = wideLayout(variant ?? '')
    if (wide) {
      // two key rows with a gap between them; fan up / down, the fan bar and the dimmer slider sit in their own columns
      const red = '#e5484d'
      const rowOf = (r: 0 | 1 | 2 | 3) => [1, 3, 5, 6][r]
      const tall = { gridRow: '1 / span 3' } as const
      const P12 = { x0: 23, dx: 13.75, rows: [18.5, 37.5, 60.5, 82.5] }
      return (
        <div className="w-full" style={{ maxWidth: VITRUM_WIDTH[modules] ?? 470, background: `${SHEEN}, ${hex}`, borderRadius: 16, padding: '22px 26px',
          boxShadow: '0 14px 28px rgba(0,0,0,.55), 0 2px 4px rgba(0,0,0,.4), inset 0 1px 0 rgba(255,255,255,.4), inset 0 -2px 5px rgba(0,0,0,.3)',
          border: frame ? `5px solid ${frame}` : light ? '1px solid #8b8b8b' : '1px solid rgba(255,255,255,.08)' }}>
          <div className={wide.sockets2 ? 'relative' : 'grid items-center justify-items-center'} style={wide.sockets2 ? { aspectRatio: '1.53 / 1', margin: '-22px -26px' } : { gridTemplateColumns: `repeat(${wide.cols}, 1fr)${wide.socket ? ' 1.5fr' : ''}`, gridTemplateRows: '44px 26px 44px', rowGap: 4, columnGap: 8 }}>
            {wide.items.map((it, n) => {
              // 12 Module plates place everything by percentage on a 3:2 plate; the others sit on a grid
              const at = wide.sockets2
                ? { position: 'absolute' as const, left: `${P12.x0 + it.col * P12.dx}%`, top: `${P12.rows[it.row]}%`, transform: 'translate(-50%, -50%)' }
                : { gridColumn: it.col + 1, gridRow: rowOf(it.row) }
              if (it.kind === 'key' || it.kind === 'hp') return <div key={n} style={at}>{touchBtn(it.key!, { round: wide.round, hp: it.kind === 'hp' })}</div>
              if (it.kind === 'fanUp' || it.kind === 'fanDown') {
                return (
                  <Fragment key={n}>
                    <div style={at}>{fanBtn(it.kind === 'fanUp')}</div>
                    {it.kind === 'fanUp' && !wide.sockets2 && !wide.items.some(o => o.kind === 'fanSym') && <div style={{ gridColumn: it.col + 1, gridRow: 2 }}><FanSymbol color={red} /></div>}
                  </Fragment>
                )
              }
              if (it.kind === 'fanSym') return <div key={n} className="w-[44px] h-[44px] rounded-lg flex items-center justify-center" style={{ ...at, border: `1.5px solid ${ring2}` }} title="Fan"><FanSymbol color={red} /></div>
              if (it.kind === 'curtainOpen' || it.kind === 'curtainClose') {
                return <div key={n} className="w-[44px] h-[44px] rounded-lg flex items-center justify-center" style={{ ...at, border: `1.5px solid ${ring2}` }} title={it.kind === 'curtainOpen' ? 'Curtain open' : 'Curtain close'}><CurtainSymbol kind={it.kind === 'curtainOpen' ? 'open' : 'close'} color={ink2} /></div>
              }
              if (it.kind === 'ind') return <div key={n} className="w-[44px] h-[44px] rounded-lg" style={{ ...at, border: `1.5px solid ${ring2}` }} />
              if (it.kind === 'fanBar') {
                return (
                  <div key={n} className="w-[44px] rounded-full flex flex-col items-center justify-center gap-2 self-stretch" style={{ gridColumn: it.col + 1, ...tall, border: `1.5px solid ${ring2}` }} title="Fan">
                    <span className="block rounded-full" style={{ width: 5, height: 5, background: red }} />
                    <FanSymbol color={red} />
                    <span className="block rounded-full" style={{ width: 5, height: 5, background: red }} />
                  </div>
                )
              }
              return (
                <div key={n} className="w-[46px] rounded-xl flex flex-col items-center justify-center gap-[7px] self-stretch" style={{ gridColumn: it.col + 1, ...tall, border: `1.5px solid ${ring2}` }} title="Dimmer">
                  {Array.from({ length: 8 }, (_, i) => <span key={i} className="block" style={{ width: 20, height: 1.5, background: ink2 }} />)}
                </div>
              )
            })}
            {wide.sockets2 && [0, wide.cols - 1].map(c => <div key={'s' + c} style={{ position: 'absolute', left: `${P12.x0 + c * P12.dx}%`, top: '71%', transform: 'translate(-50%, -50%)' }}><SocketFace4M usb={false} light={light} px={118} /></div>)}
            {wide.socket && <div style={{ gridColumn: wide.cols + 1, ...tall }} className="flex items-center"><SocketFace4M usb={false} light={light} /></div>}
          </div>
        </div>
      )
    }
    if (isProduct4M(variant ?? '')) {
      const right = rightOf4M(variant ?? '')
      const dot = <div className="flex justify-center"><span className="block rounded-full" style={{ width: 6, height: 6, background: ink2 }} /></div>
      const fanMid = <div className="flex justify-center" style={{ height: 26 }}><FanSymbol color="#e5484d" /></div>
      const twoFan = !right
      const isFanProduct = /FAN/i.test(variant ?? '')
      return (
        <div className="w-full flex items-center justify-around gap-3" style={{ maxWidth: twoFan ? 330 : 340, background: `${SHEEN}, ${hex}`, borderRadius: 16, padding: '20px 22px', aspectRatio: '2 / 1',
          boxShadow: '0 14px 28px rgba(0,0,0,.55), 0 2px 4px rgba(0,0,0,.4), inset 0 1px 0 rgba(255,255,255,.4), inset 0 -2px 5px rgba(0,0,0,.3)',
          border: frame ? `5px solid ${frame}` : light ? '1px solid #8b8b8b' : '1px solid rgba(255,255,255,.08)' }}>
          {twoFan ? (
            <div className="grid grid-cols-4 gap-x-3 gap-y-3 items-center w-full">
              {variant === '4M 8 GANG' ? (
                <>{touchBtn(0)}{touchBtn(1)}{touchBtn(2)}{touchBtn(3)}<div className="col-span-4" style={{ height: 26 }} />{touchBtn(4)}{touchBtn(5)}{touchBtn(6)}{touchBtn(7)}</>
              ) : variant === '4M 6 GANG + 1 FAN' ? (
                <>
                  {touchBtn(0)}{touchBtn(1)}{touchBtn(2)}{fanBtn(true)}
                  <div /><div /><div />{fanMid}
                  {touchBtn(3)}{touchBtn(4)}{touchBtn(5)}{fanBtn(false)}
                </>
              ) : (
                <>
                  {fanBtn(true)}{touchBtn(0)}{touchBtn(1)}{fanBtn(true)}
                  {fanMid}<div />{<div />}{fanMid}
                  {fanBtn(false)}{touchBtn(2)}{touchBtn(3)}{fanBtn(false)}
                </>
              )}
            </div>
          ) : (
            <>
              {variant === '4M 2 GANG + SOCKET' ? (
                <div className="grid grid-cols-1 gap-y-3 items-center" style={{ width: 54 }}>{touchBtn(0)}{touchBtn(1)}</div>
              ) : (
              <div className="grid grid-cols-2 gap-x-3 gap-y-3 items-center" style={{ width: 112 }}>
                {touchBtn(0)}{isFanProduct ? fanBtn(true) : touchBtn(1)}
                {isFanProduct ? <div className="col-span-2 flex justify-center">{fanMid}</div> : <>{dot}<div /></>}
                {isFanProduct ? touchBtn(1) : touchBtn(2)}{isFanProduct ? fanBtn(false) : touchBtn(3)}
              </div>
              )}
              <SocketFace4M usb={right === 'usb'} light={light} />
            </>
          )}
        </div>
      )
    }
    return (
      <div className="w-full" style={{ maxWidth: 190, background: `${SHEEN}, ${hex}`, borderRadius: 16, padding: '20px 24px', aspectRatio: '1 / 1', display: 'flex', alignItems: 'center',
        boxShadow: '0 14px 28px rgba(0,0,0,.55), 0 2px 4px rgba(0,0,0,.4), inset 0 1px 0 rgba(255,255,255,.4), inset 0 -2px 5px rgba(0,0,0,.3)',
        border: frame ? `5px solid ${frame}` : light ? '1px solid #8b8b8b' : '1px solid rgba(255,255,255,.08)' }}>
        <div className="grid grid-cols-2 gap-x-3 gap-y-3 items-center w-full">
          {touchBtn(0)}{fanBtn(true)}
          <div className="flex justify-center"><span className="block rounded-full" style={{ width: 6, height: 6, background: ink2 }} /></div>
          <div className="relative flex flex-col items-center justify-center gap-[3px]" style={{ height: 26 }}>
            {[0, 1, 2].map(i => <span key={i} className="block rounded-full" style={{ width: 4, height: 4, background: '#e5484d' }} />)}
            <span className="absolute" style={{ left: 'calc(50% - 51px)', top: 0 }}><FanSymbol color="#e5484d" /></span>
          </div>
          {touchBtn(1)}{fanBtn(false)}
        </div>
      </div>
    )
  }

  // 12 Module with two sockets: ten round touches always in two rows of five at the top, the sockets below them
  if (horiz) {
    const flat = placed.flatMap(p => Array.from({ length: p.keys }, (_, k) => ({ p, k })))
    const ring = light ? 'rgba(60,60,60,.8)' : 'rgba(215,215,215,.65)'
    return (
      <div
        className="w-full"
        style={{
          maxWidth: 560, background: `${SHEEN}, ${hex}`, borderRadius: 16, padding: '26px 18px 14px',
          boxShadow: '0 14px 28px rgba(0,0,0,.55), 0 2px 4px rgba(0,0,0,.4), inset 0 1px 0 rgba(255,255,255,.4), inset 0 -2px 5px rgba(0,0,0,.3)',
          border: frame ? `5px solid ${frame}` : light ? '1px solid #8b8b8b' : '1px solid rgba(255,255,255,.08)',
        }}
      >
        <div className="grid mx-auto" style={{ width: '58%', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', rowGap: 26, justifyItems: 'center' }}>
          {Array.from({ length: Math.max(10, flat.length) }, (_, i) => {
            const f = flat[i]
            if (!f) return <div key={`slot-${i}`} className="w-[48px] h-[48px] rounded-lg" style={{ border: `1.5px dashed ${edge}`, opacity: .5 }} />
            const id = `${f.p.id}:${f.k}`
            const icon = iconById(icons[id] ?? '')
            const lit = !!on[id] || hover === id
            return (
              <div key={id} className="relative" onMouseEnter={() => setHover(id)} onMouseLeave={() => setHover(null)}>
                <button type="button" onClick={() => toggleOrPlace(f.p.id, f.k)} aria-label={`${f.p.name} key ${f.k + 1}`}
                  className="w-[48px] h-[48px] rounded-lg flex items-center justify-center hover:brightness-125 transition"
                  style={{ background: 'transparent', border: `1.5px solid ${ring}` }}>
                  {icon && (
                    <span role="img" aria-label={icon.name} className="w-6 h-6 block"
                      style={{
                        background: lit ? onColor(light) : OFF,
                        WebkitMaskImage: `url(${icon.src})`, maskImage: `url(${icon.src})`,
                        WebkitMaskSize: 'contain', maskSize: 'contain', WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
                        WebkitMaskPosition: 'center', maskPosition: 'center',
                      }} />
                  )}
                </button>
                {icon && onClearIcon && (
                  <button type="button" onClick={() => onClearIcon(f.p.id, f.k)} title="Remove this icon" aria-label={`Remove icon from key ${f.k + 1}`}
                    className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-red-500 hover:bg-red-400 text-white flex items-center justify-center shadow">
                    <X className="w-3 h-3" />
                  </button>
                )}
                {onRemove && f.k === 0 && (
                  <button type="button" onClick={() => onRemove(f.p.id)} title={`Remove ${f.p.name}`} aria-label={`Remove ${f.p.name}`}
                    className="absolute -top-2 -left-2 w-4 h-4 rounded-full bg-red-500 hover:bg-red-400 text-white flex items-center justify-center shadow">
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            )
          })}
        </div>
        <div className="grid mt-6 mx-auto" style={{ width: '72%', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
          <div style={{ display: 'flex', justifyContent: 'center' }}>{socketBox(sockets[0], 0, 'left')}</div>
          <div style={{ display: 'flex', justifyContent: 'center' }}>{socketBox(sockets[1], 1, 'right')}</div>
        </div>
      </div>
    )
  }

  return (
    <div
      className="w-full"
      style={{
        maxWidth: touch ? touch[0] * 128 + 32 : photo ? (VITRUM_WIDTH[modules] ?? 560) : 560,
        background: `${SHEEN}, ${hex}`,
        borderRadius: 16,
        padding: 14,
        boxShadow: '0 14px 28px rgba(0,0,0,.55), 0 2px 4px rgba(0,0,0,.4), inset 0 1px 0 rgba(255,255,255,.4), inset 0 -2px 5px rgba(0,0,0,.3)',
        border: frame ? `5px solid ${frame}` : light ? '1px solid #8b8b8b' : '1px solid rgba(255,255,255,.08)',
      }}
    >
      <div
        className="grid gap-2"
        style={{ gridTemplateColumns: `${sides.left ? 'minmax(0,2fr) ' : ''}minmax(0,${cols}fr)${sides.right ? ' minmax(0,2fr)' : ''}` }}
        ref={gridRef}
      >
        {sides.left && socketBox(sides.left, 0, 'left')}
        <div className="grid gap-2 content-start" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
        {placed.map(p => {
          const ex = !touch && photo && hasExtras(p.name) ? extrasOf(p.name) : null
          // touches in the first columns, then the fixed controls: dimmer slider, fan touch(es), curtain open / close
          const exKc = ex ? extrasKeyCols(p.keys) : 0
          const exRows = ex ? Math.max(ex.dimm ? 2 : 1, Math.ceil(p.keys / exKc)) : 1
          const exCols = ex ? [ex.dimm && 'dimm', ex.fan > 0 && 'fan', ex.curtain && 'curtain'].filter(Boolean) as string[] : []
          const kc = touch ? touch[0] : ex ? exKc : isStacked(p.name) ? 1 : keyColumns(p.keys, p.span)
          const ring = light ? 'rgba(60,60,60,.8)' : 'rgba(215,215,215,.65)'
          const inkc = light ? 'rgba(60,60,60,.85)' : 'rgba(225,225,225,.8)'
          return (
            <div
              key={p.id}
              className="relative rounded-lg p-1.5 grid gap-1.5"
              style={{ gridColumn: `span ${touch ? cols : Math.min(p.span, cols)}`, gridTemplateColumns: ex ? `repeat(${kc}, minmax(0, 1fr)) ${exCols.map(c => (c === 'dimm' ? '40px' : '48px')).join(' ')}` : `repeat(${kc}, minmax(0, 1fr))`, background: photo ? 'transparent' : recess, border: photo ? 'none' : `1px solid ${edge}`, minHeight: photo ? 168 : 112, ...(photo ? { alignContent: 'center', rowGap: 14 } : {}) }}
              title={p.name}
            >
              {Array.from({ length: p.keys }, (_, k) => {
                const icon = iconById(icons[`${p.id}:${k}`] ?? '')
                const lit = !!on[`${p.id}:${k}`] || hover === `${p.id}:${k}`
                return (
                  <div key={k} className={`relative flex ${photo ? 'justify-center' : ''} `} style={ex ? { gridColumn: (k % kc) + 1, gridRow: Math.floor(k / kc) + 1, alignSelf: 'center' } : undefined} onMouseEnter={() => setHover(`${p.id}:${k}`)} onMouseLeave={() => setHover(null)}>
                  <button
                    type="button"
                    onClick={() => (icon ? setOn(o => ({ ...o, [`${p.id}:${k}`]: !o[`${p.id}:${k}`] })) : onKey?.(p.id, k))}
                    className={`relative ${photo ? 'w-[44px] h-[44px]' : 'w-full min-h-[76px]'} rounded-md flex items-center justify-center hover:brightness-125 transition${touch ? ' aspect-square' : ''}`}
                    style={photo ? {
                      // like the real Vitrum glass: a thin rounded outline, no fill
                      background: 'transparent', boxShadow: 'none',
                      border: `1.5px solid ${light ? 'rgba(60,60,60,.8)' : 'rgba(215,215,215,.65)'}`, borderRadius: 8,
                    } : {
                      background: light ? 'linear-gradient(160deg,rgba(255,255,255,.9),rgba(0,0,0,.06))' : 'linear-gradient(160deg,rgba(255,255,255,.10),rgba(255,255,255,.02))',
                      boxShadow: light ? 'inset 0 1px 0 #fff, inset 0 -1px 2px rgba(0,0,0,.2)' : 'inset 0 1px 0 rgba(255,255,255,.12), inset 0 -2px 3px rgba(0,0,0,.45)',
                      border: `1px solid ${edge}`,
                    }}
                    aria-label={`${p.name} key ${k + 1}`}
                  >
                    {icon && (
                      <span
                        role="img"
                        aria-label={icon.name}
                        className={`${photo ? 'w-6 h-6' : 'w-8 h-8'} block transition-colors`}
                        style={{
                          background: lit ? onColor(light) : OFF,
                          WebkitMaskImage: `url(${icon.src})`, maskImage: `url(${icon.src})`,
                          WebkitMaskSize: 'contain', maskSize: 'contain', WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
                          WebkitMaskPosition: 'center', maskPosition: 'center',
                          filter: lit && !light ? 'drop-shadow(0 0 5px rgba(255,255,255,.7))' : 'drop-shadow(0 0 4px rgba(255,138,31,.5))',
                        }}
                      />
                    )}
                  </button>
                  {icon && onClearIcon && (
                    <button
                      type="button"
                      onClick={() => onClearIcon(p.id, k)}
                      className="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-red-500 hover:bg-red-400 text-white flex items-center justify-center shadow"
                      aria-label={`Remove icon from key ${k + 1}`}
                      title="Remove this icon"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                  </div>
                )
              })}
              {ex && ex.dimm && p.keys === 1 && (
                <div className="flex justify-center self-start" style={{ gridColumn: 1, gridRow: 2 }}>
                  <div className="w-[44px] h-[44px] rounded-md" style={{ border: `1.5px solid ${ring}` }} />
                </div>
              )}
              {ex && exCols.map((c, ci) => (
                <div key={c} className="flex flex-col items-center justify-center gap-3" style={{ gridColumn: kc + ci + 1, gridRow: `1 / span ${exRows}` }}>
                  {c === 'dimm' && (
                    <div className="flex flex-col justify-between rounded-lg px-2 py-2" aria-label="Dimmer slider" title="Dimmer"
                      style={{ width: 38, height: exRows > 1 ? 118 : 100, border: `1.5px solid ${ring}` }}>
                      {Array.from({ length: 8 }, (_, i) => <span key={i} className="block rounded-full" style={{ height: 2, background: ring }} />)}
                    </div>
                  )}
                  {c === 'fan' && p.name === '2M 2 GANG + 1 FAN' && (
                    <div className="flex gap-1" aria-label="Fan speed">
                      {[0, 1, 2].map(i => <span key={i} className="block rounded-full" style={{ width: 4, height: 9, background: ring }} />)}
                    </div>
                  )}
                  {c === 'fan' && Array.from({ length: ex.fan }, (_, i) => (
                    <div key={i} className="w-[44px] h-[44px] rounded-lg flex items-center justify-center" title="Fan" style={{ border: `1.5px solid ${ring}` }}>
                      <FanSymbol color={inkc} />
                    </div>
                  ))}
                  {c === 'curtain' && (['open', 'close'] as const).map(kind => (
                    <div key={kind} className="w-[44px] h-[44px] rounded-lg flex items-center justify-center" title={kind === 'open' ? 'Curtain open' : 'Curtain close'} style={{ border: `1.5px solid ${ring}` }}>
                      <CurtainSymbol kind={kind} color={inkc} />
                    </div>
                  ))}
                </div>
              ))}
              {onRemove && (
                <button
                  type="button"
                  onClick={() => onRemove(p.id)}
                  className="absolute -top-2 -right-2 w-4 h-4 rounded-full bg-red-500 text-white flex items-center justify-center shadow"
                  aria-label={`Remove ${p.name}`}
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          )
        })}

        {Array.from({ length: free }, (_, i) => (
          <div key={`free-${i}`} className="rounded-lg" style={{ minHeight: photo ? 168 : 112, border: `1px dashed ${edge}`, opacity: .7 }} />
        ))}

        </div>
        {horiz && (
          <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(6, minmax(0, 1fr))' }}>
            <div style={{ gridColumn: 'span 2', display: 'flex' }} className="[&>*]:flex-1">{socketBox(sockets[0], 0, 'left')}</div>
            <div style={{ gridColumn: 'span 2' }} />
            <div style={{ gridColumn: 'span 2', display: 'flex' }} className="[&>*]:flex-1">{socketBox(sockets[1], 1, 'right')}</div>
          </div>
        )}
        {sides.right && socketBox(sides.right, 1, 'right')}
      </div>
    </div>
  )
}

const loadImage = (src: string) =>
  new Promise<HTMLImageElement | null>(resolve => {
    const im = new Image()
    im.onload = () => resolve(im)
    im.onerror = () => resolve(null)
    im.src = src
  })

/** Draws the same look to a PNG for "Download Preview". */
export async function previewToPng(
  size: string, placed: Placed[], color?: string, variant?: string, icons: Record<string, string> = {}, socketSide?: 'left' | 'right',
): Promise<string> {
  if (placed.length === 1 && placed[0].id === 'touch' && elysiaTri(placed[0].keys)) {
    const hx = colorHex(color)
    const S = 280, pd = 10, gp = 4, cell3 = (S - gp) / 2
    const cv = document.createElement('canvas'); cv.width = cv.height = S + pd * 2
    const x = cv.getContext('2d')!
    x.fillStyle = hx; x.beginPath(); x.roundRect(0, 0, S + pd * 2, S + pd * 2, 8); x.fill()
    const nT = placed[0].keys
    const zones = nT === 1 ? [[pd, pd, S, S]]
      : nT === 2 ? [[pd, pd, cell3, S], [pd + cell3 + gp, pd, cell3, S]]
      : [[pd, pd, cell3, cell3], [pd, pd + cell3 + gp, cell3, cell3], [pd + cell3 + gp, pd, cell3, S]]
    for (let k = 0; k < nT; k++) {
      const [zx, zy, zw, zh] = zones[k]
      x.fillStyle = hx === '#000000' ? '#2b2b2f' : hx; x.beginPath(); x.roundRect(zx, zy, zw, zh, 4); x.fill()
      const gr = x.createLinearGradient(zx, zy, zx + zw * .4, zy + zh)
      gr.addColorStop(0, 'rgba(255,255,255,.16)'); gr.addColorStop(.45, 'rgba(255,255,255,.03)'); gr.addColorStop(1, 'rgba(0,0,0,.28)')
      x.fillStyle = gr; x.beginPath(); x.roundRect(zx, zy, zw, zh, 4); x.fill()
      const ic = iconById(icons[`touch:${k}`] ?? '')
      const img = ic ? await loadImage(ic.src) : null
      if (img) {
        const tint = document.createElement('canvas'); tint.width = tint.height = 128
        const tg = tint.getContext('2d')!
        tg.drawImage(img, 0, 0, 128, 128); tg.globalCompositeOperation = 'source-in'; tg.fillStyle = OFF; tg.fillRect(0, 0, 128, 128)
        x.drawImage(tint, zx + zw / 2 - 16, zy + zh / 2 - 16, 32, 32)
      }
    }
    return cv.toDataURL('image/png')
  }
  const colCount = placed.length === 1 && placed[0].id === 'touch' ? elysiaColumns(placed[0].keys) : 0
  if (colCount) {
    const hx = colorHex(color)
    const CW = 101, CH = Math.round(CW / COL_RATIO), gp = 5, pd = 3
    const cv = document.createElement('canvas')
    cv.width = colCount * CW + (colCount - 1) * gp + pd * 2; cv.height = CH + pd * 2
    const x = cv.getContext('2d')!
    x.fillStyle = '#0b0b10'; x.beginPath(); x.roundRect(0, 0, cv.width, cv.height, 4); x.fill()
    for (let c = 0; c < colCount; c++) {
      const sx = pd + c * (CW + gp)
      x.fillStyle = hx === '#000000' ? '#2b2b2f' : hx; x.beginPath(); x.roundRect(sx, pd, CW, CH, 3); x.fill()
      const gr = x.createLinearGradient(sx, pd, sx + CW, pd + CH)
      gr.addColorStop(0, 'rgba(255,255,255,.16)'); gr.addColorStop(.45, 'rgba(255,255,255,.03)'); gr.addColorStop(1, 'rgba(0,0,0,.22)')
      x.fillStyle = gr; x.beginPath(); x.roundRect(sx, pd, CW, CH, 3); x.fill()
      for (const [half, k] of [c, c + colCount].entries()) {
        const ic = iconById(icons[`touch:${k}`] ?? '')
        const img = ic ? await loadImage(ic.src) : null
        if (!img) continue
        const tint = document.createElement('canvas'); tint.width = tint.height = 128
        const tg = tint.getContext('2d')!
        tg.drawImage(img, 0, 0, 128, 128); tg.globalCompositeOperation = 'source-in'; tg.fillStyle = OFF; tg.fillRect(0, 0, 128, 128)
        x.drawImage(tint, sx + CW / 2 - 18, pd + CH * (half ? .75 : .25) - 18, 36, 36)
      }
    }
    return cv.toDataURL('image/png')
  }
  const slabCount = placed.length === 1 && placed[0].id === 'touch' ? elysiaSlabs(placed[0].keys) : 0
  if (slabCount === 2) {
    const hx = colorHex(color), ink = engraveInk(hx)
    const SW = 330, SH = Math.round(SW / WIDE_RATIO), gp = 14, pd = 4
    const cv = document.createElement('canvas'); cv.width = SW + pd * 2; cv.height = SH * 2 + gp + pd * 2
    const x = cv.getContext('2d')!
    x.fillStyle = '#0b0b10'; x.fillRect(0, 0, cv.width, cv.height)
    for (let k = 0; k < 8; k++) {
      const sy = pd + Math.floor(k / 4) * (SH + gp)
      if (k % 4 === 0) {
        x.fillStyle = hx === '#000000' ? '#2b2b2f' : hx; x.fillRect(pd, sy, SW, SH)
        const gr = x.createLinearGradient(pd, sy, pd + SW * .4, sy + SH)
        gr.addColorStop(0, 'rgba(255,255,255,.26)'); gr.addColorStop(.45, 'rgba(255,255,255,.03)'); gr.addColorStop(1, 'rgba(0,0,0,.22)')
        x.fillStyle = gr; x.fillRect(pd, sy, SW, SH)
      }
      const ic = iconById(icons[`touch:${k}`] ?? '')
      const img = ic ? await loadImage(ic.src) : null
      if (!img) continue
      const cx = pd + SW * (k % 2 ? .75 : .25), cy = sy + SH * (k % 4 < 2 ? .28 : .72)
      const tint = document.createElement('canvas'); tint.width = tint.height = 128
      const tg = tint.getContext('2d')!
      tg.drawImage(img, 0, 0, 128, 128); tg.globalCompositeOperation = 'source-in'; tg.fillStyle = ink; tg.fillRect(0, 0, 128, 128)
      x.drawImage(tint, cx - 18, cy - 18, 36, 36)
    }
    return cv.toDataURL('image/png')
  }
  if (slabCount) {
    const hx = colorHex(color)
    const SW = 280, SH = slabCount === 1 ? 280 : 140, pad2 = 10, gap2 = 4
    const W2 = SW + pad2 * 2, H2 = slabCount * SH + (slabCount - 1) * gap2 + pad2 * 2
    const cv = document.createElement('canvas'); cv.width = W2; cv.height = H2
    const x = cv.getContext('2d')!
    x.fillStyle = hx; x.beginPath(); x.roundRect(0, 0, W2, H2, 8); x.fill()
    for (let si = 0; si < slabCount; si++) {
      const sx = pad2, sy = pad2 + si * (SH + gap2)
      x.fillStyle = hx === '#000000' ? '#2b2b2f' : hx; x.beginPath(); x.roundRect(sx, sy, SW, SH, 4); x.fill()
      const gr = x.createLinearGradient(sx, sy, sx + SW * .4, sy + SH)
      gr.addColorStop(0, 'rgba(255,255,255,.16)'); gr.addColorStop(.45, 'rgba(255,255,255,.03)'); gr.addColorStop(1, 'rgba(0,0,0,.28)')
      x.fillStyle = gr; x.beginPath(); x.roundRect(sx, sy, SW, SH, 4); x.fill()
      for (let q = 0; q < 4; q++) {
        const right = q % 2 === 1, bottom = q >= 2
        const cx0 = sx + (right ? SW / 2 : 0), cy0 = sy + (bottom ? SH / 2 : 0)
        const ic = iconById(icons[`touch:${si * 4 + q}`] ?? '')
        const img = ic ? await loadImage(ic.src) : null
        if (img) {
          const tint = document.createElement('canvas'); tint.width = tint.height = 128
          const tg = tint.getContext('2d')!
          tg.drawImage(img, 0, 0, 128, 128); tg.globalCompositeOperation = 'source-in'; tg.fillStyle = OFF; tg.fillRect(0, 0, 128, 128)
          const is = 28
          x.drawImage(tint, right ? cx0 + SW / 2 - SW / 2 * .26 - is : cx0 + SW / 2 * .26, bottom ? cy0 + SH / 2 - SH / 2 * .28 - is : cy0 + SH / 2 * .28, is, is)
        }
      }
    }
    return cv.toDataURL('image/png')
  }
  const modules = moduleCount(size) || 6
  const touch = placed.length === 1 && placed[0].id === 'touch' ? elysiaGrid(placed[0].keys) : null
  const sidesPng = socketSides(variant ?? '', socketSide)
  const sideModules = socketsOf(variant ?? '').length * SOCKET_MODULES
  const cols = touch ? touch[0] : Math.min(modules - sideModules, 6) || Math.min(modules, 6)
  const rows = touch ? 1 : Math.ceil((modules - sideModules) / cols)
  const slotW = touch ? 124 : 120, gap = 8, pad = 20
  const slotH = touch ? touch[1] * 124 : 130
  const leftW = sidesPng.left ? SOCKET_MODULES * slotW + (SOCKET_MODULES - 1) * gap + gap : 0
  const rightW = sidesPng.right ? SOCKET_MODULES * slotW + (SOCKET_MODULES - 1) * gap + gap : 0
  const W = pad * 2 + leftW + rightW + cols * slotW + (cols - 1) * gap
  const H = pad * 2 + rows * slotH + (rows - 1) * gap
  const c = document.createElement('canvas')
  c.width = W; c.height = H
  const g = c.getContext('2d')!
  const hex = colorHex(color)
  const light = isLight(hex)
  const recess = light ? 'rgba(0,0,0,.07)' : 'rgba(255,255,255,.07)'
  const edge = light ? 'rgba(0,0,0,.2)' : 'rgba(255,255,255,.16)'
  const ink = light ? 'rgba(0,0,0,.65)' : 'rgba(255,255,255,.8)'

  // faceplate
  g.fillStyle = hex
  g.beginPath(); g.roundRect(0, 0, W, H, 18); g.fill()
  const sheen = g.createLinearGradient(0, 0, W, H)
  sheen.addColorStop(0, 'rgba(255,255,255,.28)'); sheen.addColorStop(.4, 'rgba(255,255,255,0)'); sheen.addColorStop(1, 'rgba(0,0,0,.2)')
  g.fillStyle = sheen
  g.beginPath(); g.roundRect(0, 0, W, H, 18); g.fill()

  const cell = (i: number, span: number) => {
    const r = Math.floor(i / cols), col = i % cols
    return { x: pad + leftW + col * (slotW + gap), y: pad + r * (slotH + gap), w: span * slotW + (span - 1) * gap }
  }
  const block = (x: number, y: number, w: number) => {
    g.fillStyle = recess; g.beginPath(); g.roundRect(x, y, w, slotH, 10); g.fill()
    g.strokeStyle = edge; g.lineWidth = 1; g.setLineDash([]); g.beginPath(); g.roundRect(x, y, w, slotH, 10); g.stroke()
  }

  const drawSocket = (amp: string, x: number) => {
    const y = pad, w = SOCKET_MODULES * slotW + (SOCKET_MODULES - 1) * gap, fullH = H - pad * 2
    g.fillStyle = recess; g.beginPath(); g.roundRect(x, y, w, fullH, 10); g.fill()
    g.strokeStyle = edge; g.lineWidth = 1; g.setLineDash([]); g.beginPath(); g.roundRect(x, y, w, fullH, 10); g.stroke()
    const sx = x + w / 2 - 32, sy = y + fullH / 2 - 46
    g.fillStyle = '#e4e4e7'; g.beginPath(); g.roundRect(sx, sy, 64, 64, 12); g.fill()
    g.strokeStyle = '#a1a1aa'; g.lineWidth = 2; g.beginPath(); g.roundRect(sx, sy, 64, 64, 12); g.stroke()
    g.fillStyle = '#27272a'
    g.fillRect(sx + 28, sy + 11, 8, 12); g.fillRect(sx + 14, sy + 41, 8, 12); g.fillRect(sx + 42, sy + 41, 8, 12)
    g.fillStyle = ink; g.font = 'bold 11px sans-serif'; g.textAlign = 'center'; g.fillText(`${amp} SOCKET`, x + w / 2, sy + 64 + 18)
  }
  // sockets stand in their own columns: left and/or right of the keys
  let slot = 0
  if (sidesPng.left) drawSocket(sidesPng.left, pad)

  for (const p of placed) {
    const { x, y, w } = cell(slot, touch ? cols : p.span)
    block(x, y, w)
    const kc = touch ? touch[0] : keyColumns(p.keys, p.span)
    const kr = Math.ceil(p.keys / kc)
    const kw = (w - 12 - (kc - 1) * 6) / kc
    const kh = (slotH - 12 - (kr - 1) * 6) / kr
    for (let k = 0; k < p.keys; k++) {
      const kx = x + 6 + (k % kc) * (kw + 6)
      const ky = y + 6 + Math.floor(k / kc) * (kh + 6)
      const tile = g.createLinearGradient(kx, ky, kx + kw, ky + kh)
      tile.addColorStop(0, light ? 'rgba(255,255,255,.9)' : 'rgba(255,255,255,.12)')
      tile.addColorStop(1, light ? 'rgba(0,0,0,.06)' : 'rgba(255,255,255,.02)')
      g.fillStyle = tile; g.beginPath(); g.roundRect(kx, ky, kw, kh, 8); g.fill()
      g.strokeStyle = edge; g.beginPath(); g.roundRect(kx, ky, kw, kh, 8); g.stroke()
      const icon = iconById(icons[`${p.id}:${k}`] ?? '')
      const img = icon ? await loadImage(icon.src) : null
      if (img) {
        // keys are off in the downloaded image, so the icon is orange
        const s = Math.min(36, kw - 16, kh - 24)
        const tint = document.createElement('canvas'); tint.width = tint.height = 128
        const tg = tint.getContext('2d')!
        tg.drawImage(img, 0, 0, 128, 128)
        tg.globalCompositeOperation = 'source-in'; tg.fillStyle = OFF; tg.fillRect(0, 0, 128, 128)
        g.drawImage(tint, kx + kw / 2 - s / 2, ky + kh / 2 - s / 2 - 4, s, s)
      }
    }
    slot += touch ? modules : p.span
  }

  for (; slot < modules - sideModules; slot++) {
    const { x, y } = cell(slot, 1)
    g.strokeStyle = edge; g.setLineDash([5, 4]); g.beginPath(); g.roundRect(x, y, slotW, slotH, 10); g.stroke()
  }
  if (sidesPng.right) drawSocket(sidesPng.right, pad + leftW + cols * slotW + (cols - 1) * gap + gap)
  return c.toDataURL('image/png')
}
