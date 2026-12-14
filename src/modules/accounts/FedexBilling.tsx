import { Receipt } from 'lucide-react'

/**
 * FedEx Billing — placeholder until the data feed is agreed.
 *
 * Nothing is read or written here yet. It is only the place the invoice
 * balance, past-due amounts and per-shipment duties will appear.
 */
export function FedexBilling() {
  return (
    <div className="space-y-3">
      <h1 className="page-title">FedEx billing</h1>
      <div className="rounded-xl border border-gray-800 p-6 flex items-start gap-3 text-sm text-gray-400">
        <Receipt className="w-5 h-5 mt-0.5 text-gray-500 shrink-0" />
        <p>
          Billing isn't connected yet. Invoice balance, past-due amounts and the duties paid
          on each shipment will show here once FedEx's billing emails are linked in.
        </p>
      </div>
    </div>
  )
}
