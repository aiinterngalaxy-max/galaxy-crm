import { X } from 'lucide-react'
import { moduleCount, usedModules, socketsOf, SOCKET_MODULES, isLight, COLORS, type Placed } from './iconsData'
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
}

export const colorHex = (name?: string) => COLORS.find(c => c.name === name)?.hex ?? '#000000'

/** keys inside a block: one row when they fit the block's modules, otherwise two rows */
const keyColumns = (keys: number, span: number) => (keys <= span ? keys : Math.ceil(keys / 2))

const SHEEN = 'linear-gradient(135deg, rgba(255,255,255,.28) 0%, rgba(255,255,255,0) 38%, rgba(0,0,0,.20) 100%)'

export function PanelPreview({ size, variant, placed, icons, color, onKey, onRemove, onClearIcon }: Props) {
  const modules = moduleCount(size) || 6
  const cols = Math.min(modules, 6)
  const sockets = socketsOf(variant ?? '')
  const free = Math.max(0, modules - usedModules(placed) - sockets.length * SOCKET_MODULES)
  const hex = colorHex(color)
  const light = isLight(hex)
  // the block, key and label tones follow the plate colour so a white plate still reads as a real one
  const recess = light ? 'rgba(0,0,0,.07)' : 'rgba(255,255,255,.07)'
  const edge = light ? 'rgba(0,0,0,.16)' : 'rgba(255,255,255,.14)'
  const ink = light ? 'rgba(0,0,0,.65)' : 'rgba(255,255,255,.8)'
  const iconFilter = light ? 'invert(.8)' : undefined

  return (
    <div
      className="w-full max-w-[560px]"
      style={{
        background: `${SHEEN}, ${hex}`,
        borderRadius: 16,
        padding: 14,
        boxShadow: '0 14px 28px rgba(0,0,0,.55), 0 2px 4px rgba(0,0,0,.4), inset 0 1px 0 rgba(255,255,255,.4), inset 0 -2px 5px rgba(0,0,0,.3)',
        border: light ? '1px solid #8b8b8b' : '1px solid rgba(255,255,255,.08)',
      }}
    >
      <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
        {sockets.map((amp, i) => (
          <div
            key={`socket-${i}`}
            className="rounded-lg flex flex-col items-center justify-center gap-1.5 py-3"
            style={{ gridColumn: `span ${Math.min(SOCKET_MODULES, cols)}`, background: recess, border: `1px solid ${edge}`, minHeight: 112 }}
            title={`${amp} Socket`}
          >
            <div
              className="relative w-[64px] h-[64px] rounded-xl"
              style={{ background: 'linear-gradient(145deg,#fafafa,#d4d4d8)', boxShadow: '0 2px 5px rgba(0,0,0,.45), inset 0 0 0 2px #a1a1aa' }}
            >
              <span className="absolute left-1/2 top-[11px] -translate-x-1/2 w-2 h-3 rounded-sm bg-gray-800" />
              <span className="absolute left-[14px] bottom-[11px] w-2 h-3 rounded-sm bg-gray-800" />
              <span className="absolute right-[14px] bottom-[11px] w-2 h-3 rounded-sm bg-gray-800" />
            </div>
            <span className="text-[10px] font-semibold tracking-wide" style={{ color: ink }}>{amp} SOCKET</span>
          </div>
        ))}

        {placed.map(p => {
          const kc = keyColumns(p.keys, p.span)
          return (
            <div
              key={p.id}
              className="relative rounded-lg p-1.5 grid gap-1.5"
              style={{ gridColumn: `span ${Math.min(p.span, cols)}`, gridTemplateColumns: `repeat(${kc}, minmax(0, 1fr))`, background: recess, border: `1px solid ${edge}`, minHeight: 112 }}
              title={p.name}
            >
              {Array.from({ length: p.keys }, (_, k) => {
                const icon = iconById(icons[`${p.id}:${k}`] ?? '')
                return (
                  <div key={k} className="relative flex">
                  <button
                    type="button"
                    onClick={() => onKey?.(p.id, k)}
                    className="relative w-full rounded-md flex items-center justify-center min-h-[76px] hover:brightness-125 transition"
                    style={{
                      background: light ? 'linear-gradient(160deg,rgba(255,255,255,.9),rgba(0,0,0,.06))' : 'linear-gradient(160deg,rgba(255,255,255,.10),rgba(255,255,255,.02))',
                      boxShadow: light ? 'inset 0 1px 0 #fff, inset 0 -1px 2px rgba(0,0,0,.2)' : 'inset 0 1px 0 rgba(255,255,255,.12), inset 0 -2px 3px rgba(0,0,0,.45)',
                      border: `1px solid ${edge}`,
                    }}
                    aria-label={`${p.name} key ${k + 1}`}
                  >
                    {icon && <img src={icon.src} alt={icon.name} className="w-7 h-7 object-contain" style={{ filter: iconFilter, opacity: .95 }} />}
                    <span
                      className="absolute bottom-1.5 left-1/2 -translate-x-1/2 w-3.5 h-[3px] rounded-full"
                      style={{ background: icon ? '#7dd3fc' : light ? 'rgba(0,0,0,.25)' : 'rgba(255,255,255,.25)', boxShadow: icon ? '0 0 6px #38bdf8' : undefined }}
                    />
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
          <div key={`free-${i}`} className="rounded-lg" style={{ minHeight: 112, border: `1px dashed ${edge}`, opacity: .7 }} />
        ))}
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
  size: string, placed: Placed[], color?: string, variant?: string, icons: Record<string, string> = {},
): Promise<string> {
  const modules = moduleCount(size) || 6
  const cols = Math.min(modules, 6)
  const rows = Math.ceil(modules / cols)
  const slotW = 120, slotH = 130, gap = 8, pad = 20
  const W = pad * 2 + cols * slotW + (cols - 1) * gap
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
    return { x: pad + col * (slotW + gap), y: pad + r * (slotH + gap), w: span * slotW + (span - 1) * gap }
  }
  const block = (x: number, y: number, w: number) => {
    g.fillStyle = recess; g.beginPath(); g.roundRect(x, y, w, slotH, 10); g.fill()
    g.strokeStyle = edge; g.lineWidth = 1; g.setLineDash([]); g.beginPath(); g.roundRect(x, y, w, slotH, 10); g.stroke()
  }

  let slot = 0
  for (const amp of socketsOf(variant ?? '')) {
    const { x, y, w } = cell(slot, SOCKET_MODULES)
    block(x, y, w)
    const sx = x + w / 2 - 32, sy = y + 18
    g.fillStyle = '#e4e4e7'; g.beginPath(); g.roundRect(sx, sy, 64, 64, 12); g.fill()
    g.strokeStyle = '#a1a1aa'; g.lineWidth = 2; g.beginPath(); g.roundRect(sx, sy, 64, 64, 12); g.stroke()
    g.fillStyle = '#27272a'
    g.fillRect(sx + 28, sy + 11, 8, 12); g.fillRect(sx + 14, sy + 41, 8, 12); g.fillRect(sx + 42, sy + 41, 8, 12)
    g.fillStyle = ink; g.font = 'bold 11px sans-serif'; g.textAlign = 'center'; g.fillText(`${amp} SOCKET`, x + w / 2, y + slotH - 14)
    slot += SOCKET_MODULES
  }

  for (const p of placed) {
    const { x, y, w } = cell(slot, p.span)
    block(x, y, w)
    const kc = keyColumns(p.keys, p.span)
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
        const s = Math.min(36, kw - 16, kh - 24)
        if (light) g.filter = 'invert(0.8)'
        g.drawImage(img, kx + kw / 2 - s / 2, ky + kh / 2 - s / 2 - 4, s, s)
        g.filter = 'none'
      }
      g.fillStyle = img ? '#7dd3fc' : light ? 'rgba(0,0,0,.25)' : 'rgba(255,255,255,.25)'
      g.beginPath(); g.roundRect(kx + kw / 2 - 7, ky + kh - 9, 14, 3, 2); g.fill()
    }
    slot += p.span
  }

  for (; slot < modules; slot++) {
    const { x, y } = cell(slot, 1)
    g.strokeStyle = edge; g.setLineDash([5, 4]); g.beginPath(); g.roundRect(x, y, slotW, slotH, 10); g.stroke()
  }
  return c.toDataURL('image/png')
}
