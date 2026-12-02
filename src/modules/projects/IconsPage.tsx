import { useState } from 'react'
import { ArrowLeft, Check } from 'lucide-react'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { useGoBack } from '../../hooks/useGoBack'
import { cn } from '../../lib/utils'

// "Create your own panel" builder. Only the first step (Panel) is built so far.
const STEPS = ['Panel', 'Material', 'Size', 'Accessories', 'Icons', 'Color', 'Technology', 'Cart'] as const

const PANEL_TYPES = ['Touch Panel'] as const
const EDGES = ['Royal Edge'] as const

interface Selection {
  panelType: string
  edge: string
}

const EMPTY: Selection = { panelType: PANEL_TYPES[0], edge: EDGES[0] }

export function IconsPage() {
  const goBack = useGoBack('/projects')
  const [step, setStep] = useState(0)
  const [sel, setSel] = useState<Selection>(EMPTY)

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <button onClick={goBack} className="p-1.5 rounded-lg text-gray-400 hover:text-gray-100 hover:bg-gray-800" aria-label="Back to projects">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <h1 className="page-title">Create your own panel</h1>
      </div>

      {/* Step bar */}
      <div className="flex flex-wrap gap-2">
        {STEPS.map((label, i) => (
          <button
            key={label}
            onClick={() => i <= step && setStep(i)}
            disabled={i > step}
            className={cn(
              'px-3 py-1.5 rounded-full text-xs font-medium flex items-center gap-1.5 transition-colors',
              i === step ? 'bg-yellow-600 text-white' : i < step ? 'bg-gray-800 text-gray-200 hover:bg-gray-700' : 'bg-gray-900 text-gray-600 cursor-not-allowed',
            )}
          >
            <span className="text-[10px] opacity-70">{i < step ? <Check className="w-3 h-3" /> : i + 1}</span>
            {label}
          </button>
        ))}
      </div>

      <Card>
        {step === 0 ? (
          <div className="space-y-6">
            <div>
              <p className="text-xs uppercase tracking-wider text-gray-500 mb-2">Panel</p>
              <div className="flex flex-wrap gap-3">
                {PANEL_TYPES.map(t => (
                  <button
                    key={t}
                    onClick={() => setSel(s => ({ ...s, panelType: t }))}
                    className={cn('px-5 py-3 rounded-xl border text-sm font-medium transition-colors',
                      sel.panelType === t ? 'border-yellow-500 bg-yellow-500/10 text-yellow-300' : 'border-gray-800 text-gray-300 hover:border-gray-600')}
                  >
                    {t}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <p className="text-xs uppercase tracking-wider text-gray-500 mb-2">Edge</p>
              <div className="flex flex-wrap gap-3">
                {EDGES.map(e => (
                  <button
                    key={e}
                    onClick={() => setSel(s => ({ ...s, edge: e }))}
                    className={cn('px-5 py-3 rounded-xl border text-sm font-medium transition-colors',
                      sel.edge === e ? 'border-yellow-500 bg-yellow-500/10 text-yellow-300' : 'border-gray-800 text-gray-300 hover:border-gray-600')}
                  >
                    {e}
                  </button>
                ))}
              </div>
            </div>

            <button onClick={() => setSel({ panelType: '', edge: '' })} className="text-xs text-gray-500 hover:text-gray-200 underline">
              Clear Selection
            </button>
          </div>
        ) : (
          <p className="py-16 text-center text-sm text-gray-500">{STEPS[step]} step — coming next.</p>
        )}
      </Card>

      <div className="flex justify-between">
        <Button variant="secondary" onClick={() => setStep(s => Math.max(0, s - 1))} disabled={step === 0}>Back</Button>
        <Button
          variant="warning"
          onClick={() => setStep(s => Math.min(STEPS.length - 1, s + 1))}
          disabled={step === 0 ? !(sel.panelType && sel.edge) : step === STEPS.length - 1}
        >
          Next
        </Button>
      </div>
    </div>
  )
}
