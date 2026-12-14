import { lazy, Suspense } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Truck, Receipt } from 'lucide-react'
import { cn } from '../../lib/utils'
import { ShipmentsPage } from './ShipmentsPage'

/**
 * The FedEx section of Accounts: one place for everything FedEx.
 *
 * "Tracking" is the existing Shipments page, rendered exactly as it was — this
 * file only adds a tab strip above it. "Billing" is where FedEx invoices,
 * balance and per-shipment charges will live. The tab is kept in the address
 * (?tab=billing) so a refresh or a shared link lands on the same tab.
 */
const FedexBilling = lazy(() => import('./FedexBilling').then(m => ({ default: m.FedexBilling })))

type Tab = 'tracking' | 'billing'

const TABS: { id: Tab; label: string; icon: React.ReactNode }[] = [
  { id: 'tracking', label: 'Shipment tracking', icon: <Truck className="w-4 h-4" /> },
  { id: 'billing', label: 'Billing', icon: <Receipt className="w-4 h-4" /> },
]

export function FedexPage() {
  const [params, setParams] = useSearchParams()
  const tab: Tab = params.get('tab') === 'billing' ? 'billing' : 'tracking'

  const go = (next: Tab) => {
    // replace, so flipping tabs doesn't fill the back button's history
    setParams(next === 'tracking' ? {} : { tab: next }, { replace: true })
  }

  return (
    <div className="space-y-4">
      <div role="tablist" aria-label="FedEx" className="flex gap-1 border-b border-gray-800">
        {TABS.map(t => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => go(t.id)}
            className={cn(
              'flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors',
              tab === t.id
                ? 'border-indigo-500 text-indigo-400'
                : 'border-transparent text-gray-500 hover:text-gray-300',
            )}
          >
            {t.icon}{t.label}
          </button>
        ))}
      </div>

      {tab === 'tracking'
        ? <ShipmentsPage />
        : (
          <Suspense fallback={<p className="text-sm text-gray-500">Loading…</p>}>
            <FedexBilling />
          </Suspense>
        )}
    </div>
  )
}
