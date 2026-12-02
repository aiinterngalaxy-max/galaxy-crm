import { X } from 'lucide-react'
import { moduleCount, usedModules, isLight, COLORS, type Placed } from './iconsData'
import { iconById } from './iconLibrary'

interface Props {
  size: string
  placed: Placed[]
  icons: Record<string, string>
  /** chosen colour name; the panel is black until one is picked */
  color?: string
  /** clicking a key (for assigning an icon) */
  onKey?: (placedId: string, keyIndex: number) => void
  /** clicking the small x on a block */
  onRemove?: (placedId: string) => void
}

export const colorHex = (name?: string) => COLORS.find(c => c.name === name)?.hex ?? '#000000'

export function PanelPreview({ size, placed, icons, color, onKey, onRemove }: Props) {
  const modules = moduleCount(size) || 6
  const cols = Math.min(modules, 6)
  const free = Math.max(0, modules - usedModules(placed))
  const hex = colorHex(color)
  const line = isLight(hex) ? 'rgba(0,0,0,.55)' : 'rgba(255,255,255,.85)'

  return (
    <div className="rounded-2xl p-4 w-full max-w-[540px]" style={{ background: hex, boxShadow: '0 4px 18px rgba(0,0,0,.45)', border: isLight(hex) ? '1px solid #555' : 'none' }}>
      <div
        className="grid gap-2 rounded-lg p-2 min-h-[130px]"
        style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, border: `1.5px dashed ${line}` }}
      >
        {placed.map(p => (
          <div
            key={p.id}
            className="relative rounded-md flex items-center justify-center gap-1.5 flex-wrap p-2"
            style={{ gridColumn: `span ${Math.min(p.span, cols)}`, border: `1px dashed ${line}` }}
            title={p.name}
          >
            {Array.from({ length: p.keys }, (_, k) => {
              const icon = iconById(icons[`${p.id}:${k}`] ?? '')
              const Glyph = icon && typeof icon.glyph !== 'string' ? icon.glyph : null
              return (
                <button
                  key={k}
                  type="button"
                  onClick={() => onKey?.(p.id, k)}
                  style={{ background: '#3b82f6' }}
                  className="w-9 h-9 rounded-lg hover:brightness-110 text-white flex items-center justify-center text-sm font-semibold"
                  aria-label={`${p.name} key ${k + 1}`}
                >
                  {Glyph ? <Glyph className="w-4 h-4" /> : icon ? String(icon.glyph) : null}
                </button>
              )
            })}
            {onRemove && (
              <button
                type="button"
                onClick={() => onRemove(p.id)}
                className="absolute -top-2 -right-2 w-4 h-4 rounded-full bg-red-500 text-white flex items-center justify-center"
                aria-label={`Remove ${p.name}`}
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        ))}
        {Array.from({ length: free }, (_, i) => (
          <div key={`free-${i}`} className="rounded-md min-h-[84px]" style={{ border: `1px dashed ${line}` }} />
        ))}
      </div>
    </div>
  )
}

/** Draws the same preview to a PNG for "Download Preview". */
export function previewToPng(size: string, placed: Placed[], color?: string): string {
  const modules = moduleCount(size) || 6
  const cols = Math.min(modules, 6)
  const rows = Math.ceil(modules / cols)
  const slot = 90, gap = 10, pad = 24
  const W = pad * 2 + cols * slot + (cols - 1) * gap + 16
  const H = pad * 2 + rows * slot + (rows - 1) * gap + 16
  const c = document.createElement('canvas')
  c.width = W; c.height = H
  const g = c.getContext('2d')!
  const hex = colorHex(color)
  const line = isLight(hex) ? 'rgba(0,0,0,.55)' : 'rgba(255,255,255,.85)'
  g.fillStyle = hex
  g.beginPath(); g.roundRect(0, 0, W, H, 22); g.fill()
  g.strokeStyle = line; g.setLineDash([6, 5]); g.lineWidth = 1.5
  g.strokeRect(pad - 8, pad - 8, W - 2 * (pad - 8), H - 2 * (pad - 8))

  let slotIndex = 0
  const cell = (i: number, span: number) => {
    const r = Math.floor(i / cols), col = i % cols
    return { x: pad + col * (slot + gap), y: pad + r * (slot + gap), w: span * slot + (span - 1) * gap }
  }
  placed.forEach(p => {
    const { x, y, w } = cell(slotIndex, p.span)
    g.strokeStyle = line; g.strokeRect(x, y, w, slot)
    g.setLineDash([])
    for (let k = 0; k < p.keys; k++) {
      const kx = x + 10 + k * 38
      g.fillStyle = '#3b82f6'; g.beginPath(); g.roundRect(kx, y + slot / 2 - 16, 32, 32, 8); g.fill()
    }
    g.setLineDash([6, 5])
    slotIndex += p.span
  })
  for (; slotIndex < modules; slotIndex++) {
    const { x, y } = cell(slotIndex, 1)
    g.strokeStyle = line; g.strokeRect(x, y, slot, slot)
  }
  return c.toDataURL('image/png')
}
