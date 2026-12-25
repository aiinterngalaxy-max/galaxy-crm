import { useEffect, useMemo, useRef, useState } from 'react'
import { cn } from '../../lib/utils'
import { filterProducts, type ProductOption } from './productSuggest'

/**
 * A product name box that suggests items as you type (like picking a stock item in Tally). Arrow keys and Enter
 * pick, a click picks, Esc closes. Anything typed that is not on the list is kept as typed.
 */
interface Props {
  value: string
  onChange: (text: string) => void
  onPick: (p: ProductOption) => void
  /** Called the first time the box is used, so the list can be loaded only when needed. */
  onFirstUse?: () => void
  options: ProductOption[]
  placeholder?: string
  className?: string
}

export function ProductNameInput({ value, onChange, onPick, onFirstUse, options, placeholder, className }: Props) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const used = useRef(false)
  const matches = useMemo(() => filterProducts(options, value), [options, value])

  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [open])
  useEffect(() => { setActive(0) }, [value])

  const touch = () => { if (!used.current) { used.current = true; onFirstUse?.() } }
  const pick = (p: ProductOption) => { onPick(p); setOpen(false) }

  const onKey = (e: React.KeyboardEvent) => {
    if (!open || matches.length === 0) return
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(a => Math.min(a + 1, matches.length - 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(a => Math.max(a - 1, 0)) }
    else if (e.key === 'Enter') { e.preventDefault(); pick(matches[active]) }
    else if (e.key === 'Escape') { e.stopPropagation(); setOpen(false) }
  }

  return (
    <div ref={box} className="relative flex-1">
      <input value={value} placeholder={placeholder} autoComplete="off" className={className}
        onFocus={() => { touch(); setOpen(true) }}
        onChange={e => { touch(); onChange(e.target.value); setOpen(true) }}
        onKeyDown={onKey} />
      {open && matches.length > 0 && (
        <ul role="listbox" className="absolute z-20 left-0 right-0 mt-1 max-h-64 overflow-y-auto rounded-lg border border-gray-700 bg-gray-900 shadow-xl">
          {matches.map((p, i) => (
            <li key={`${p.source}:${p.code ?? ''}:${p.name}`} role="option" aria-selected={i === active}
              onMouseDown={e => { e.preventDefault(); pick(p) }} onMouseEnter={() => setActive(i)}
              className={cn('px-3 py-2 cursor-pointer text-sm', i === active ? 'bg-gray-800' : '')}>
              <span className="block text-gray-100 break-words">{p.name}</span>
              <span className="block text-[11px] text-gray-500">{[p.code, p.category?.replace(/_/g, ' ').toLowerCase(), p.source === 'stock' ? 'in stock list' : 'catalog'].filter(Boolean).join(' · ')}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
