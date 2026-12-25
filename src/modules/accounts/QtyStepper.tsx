import { Minus, Plus } from 'lucide-react'
import { cn } from '../../lib/utils'
import { stepQty } from './challan'

interface Props {
  value: number
  onChange: (n: number) => void
  disabled?: boolean
  /** Order lines go out in whole units; other products may be a fraction. */
  whole?: boolean
}

/** A number box with big − and + buttons. The browser's own tiny spinner arrows are hidden. */
export function QtyStepper({ value, onChange, disabled, whole }: Props) {
  const btn = 'flex items-center justify-center w-9 shrink-0 text-gray-300 hover:bg-gray-800 hover:text-gray-50 disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-not-allowed'
  return (
    <div className={cn('flex items-stretch rounded-lg border border-gray-800 bg-gray-900 overflow-hidden', disabled && 'opacity-70')}>
      <button type="button" aria-label="Decrease quantity" className={cn(btn, 'border-r border-gray-800')} disabled={disabled || !(value > 1)}
        onClick={() => onChange(stepQty(value, -1))}><Minus className="w-4 h-4" /></button>
      <input
        type="number" inputMode={whole ? 'numeric' : 'decimal'} min={0} step={whole ? 1 : 0.01}
        value={Number.isFinite(value) ? value : ''} disabled={disabled}
        onChange={e => onChange(e.target.value === '' ? NaN : Number(e.target.value))}
        className="w-full min-w-0 bg-transparent px-1 py-1.5 text-sm text-center tabular-nums text-gray-100 focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
      />
      <button type="button" aria-label="Increase quantity" className={cn(btn, 'border-l border-gray-800')} disabled={disabled}
        onClick={() => onChange(stepQty(value, 1))}><Plus className="w-4 h-4" /></button>
    </div>
  )
}
