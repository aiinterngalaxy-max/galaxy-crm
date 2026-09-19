import { useState } from 'react'
import { X, Check } from 'lucide-react'
import { Button } from '../../components/ui/Button'
import { cn } from '../../lib/utils'

// Every group is independently multi-select — a project can want several
// Aluminium colours, several Skin colours, and several Vitrum combos all at
// once, plus both Icons and No Icons if different rooms use different panels.
export const ALUMINUM_COLORS = ['Black', 'White', 'Silver', 'Gold', 'Grey', 'Orange', 'Red', 'Blue']
export const SKIN_COLORS = ['Black', 'Grey', 'White', 'Brown']
export const VITRUM_COMBOS = ['Black/Gold', 'Black/Black', 'Black/Silver', 'White/Gold', 'White/White', 'White/Silver']

export interface ColorSelections {
  elysiaAluminum: string[]
  elysiaSkin: string[]
  vitrumGlass: string[]
  icons: boolean
  noIcons: boolean
}

export const emptyColorSelections: ColorSelections = {
  elysiaAluminum: [], elysiaSkin: [], vitrumGlass: [], icons: false, noIcons: false,
}

function toggle(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter(v => v !== value) : [...list, value]
}

function Chip({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors flex items-center gap-1.5',
        active
          ? 'bg-indigo-600/20 border-indigo-500 text-indigo-300'
          : 'bg-gray-800/50 border-gray-700 text-gray-400 hover:border-gray-600',
      )}
    >
      {active && <Check className="w-3 h-3" />}
      {label}
    </button>
  )
}

interface ColorsModalProps {
  initial: ColorSelections
  saving: boolean
  onSave: (value: ColorSelections) => void
  onClose: () => void
}

export function ColorsModal({ initial, saving, onSave, onClose }: ColorsModalProps) {
  const [value, setValue] = useState<ColorSelections>(initial)

  const setGroup = (key: 'elysiaAluminum' | 'elysiaSkin' | 'vitrumGlass', color: string) =>
    setValue(v => ({ ...v, [key]: toggle(v[key], color) }))

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.7)' }}>
      <div className="glass-card w-full max-w-2xl rounded-2xl p-6 space-y-6 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-100">Colors</h2>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300"><X className="w-5 h-5" /></button>
        </div>

        {/* ── Elysia ──────────────────────────────────────────────── */}
        <div className="space-y-4">
          <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide">Elysia</p>

          <div className="space-y-2">
            <p className="text-xs text-gray-500">Aluminum</p>
            <div className="flex flex-wrap gap-2">
              {ALUMINUM_COLORS.map(c => (
                <Chip key={c} label={c} active={value.elysiaAluminum.includes(c)} onClick={() => setGroup('elysiaAluminum', c)} />
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <p className="text-xs text-gray-500">Skin</p>
            <div className="flex flex-wrap gap-2">
              {SKIN_COLORS.map(c => (
                <Chip key={c} label={c} active={value.elysiaSkin.includes(c)} onClick={() => setGroup('elysiaSkin', c)} />
              ))}
            </div>
          </div>
        </div>

        {/* ── Vitrum Glass ────────────────────────────────────────── */}
        <div className="space-y-2">
          <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide">Vitrum Glass</p>
          <div className="flex flex-wrap gap-2">
            {VITRUM_COMBOS.map(c => (
              <Chip key={c} label={c} active={value.vitrumGlass.includes(c)} onClick={() => setGroup('vitrumGlass', c)} />
            ))}
          </div>
        </div>

        {/* ── Icons / No Icons ────────────────────────────────────── */}
        <div className="space-y-2">
          <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide">Finish</p>
          <div className="flex flex-wrap gap-2">
            <Chip label="Icons" active={value.icons} onClick={() => setValue(v => ({ ...v, icons: !v.icons }))} />
            <Chip label="No Icons" active={value.noIcons} onClick={() => setValue(v => ({ ...v, noIcons: !v.noIcons }))} />
          </div>
        </div>

        <div className="flex gap-3 pt-1">
          <Button variant="ghost" className="flex-1" onClick={onClose}>Cancel</Button>
          <Button variant="primary" className="flex-1" loading={saving} onClick={() => onSave(value)}>Save</Button>
        </div>
      </div>
    </div>
  )
}
