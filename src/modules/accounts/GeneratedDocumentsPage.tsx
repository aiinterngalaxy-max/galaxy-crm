import { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowLeft, ExternalLink, Loader2, Search } from 'lucide-react'
import { format } from 'date-fns'
import { Card } from '../../components/ui/Card'
import { Input } from '../../components/ui/Input'
import { formatDate } from '../../lib/utils'
import { db, collection, query, where, onSnapshot } from '../../lib/firebase'
import { filterGeneratedDocuments, documentTotal, savedDate } from './generatedDocuments'
import toast from 'react-hot-toast'
import type { AccountDocument } from '../../types'

function FileLink({ href, label }: { href?: string; label: string }) {
  if (!href) return null
  return (
    <a href={href} target="_blank" rel="noopener noreferrer"
      className="flex items-center gap-1 text-gray-400 hover:text-gold-400 transition-colors">
      <ExternalLink className="w-3 h-3" /> {label}
    </a>
  )
}

/** Invoices and packing lists that have been through Save & Confirm. Read-only. */
export function GeneratedDocumentsPage() {
  const navigate = useNavigate()
  const [docs, setDocs] = useState<AccountDocument[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')

  useEffect(() => {
    // Sorted in filterGeneratedDocuments rather than with orderBy, which would
    // need a composite index deployed separately from the web app.
    const q = query(collection(db, 'accountDocuments'), where('status', '==', 'saved'))
    return onSnapshot(q, snap => {
      setDocs(snap.docs.map(d => ({ id: d.id, ...d.data() }) as AccountDocument))
      setError(null)
      setLoading(false)
    }, err => {
      console.error('[generated-documents] listener failed', err)
      setError(err.message)
      setLoading(false)
      toast.error(`Could not load documents: ${err.message}`)
    })
  }, [])

  const shown = filterGeneratedDocuments(docs, { search, from, to }, d => format(d, 'yyyy-MM-dd'))
  const filtering = !!(search || from || to)

  return (
    <div className="space-y-6 max-w-5xl">
      <div className="flex items-center gap-4">
        <button onClick={() => navigate('/accounts')} aria-label="Back to Accounts"
          className="text-gray-400 hover:text-gray-200 transition-colors">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div>
          <h1 className="page-title">Generated Documents</h1>
          <p className="text-sm text-gray-500 mt-0.5">Saved invoices and packing lists</p>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto_auto] gap-3 items-end">
        <Input label="Search" placeholder="Buyer or invoice number" value={search}
          leftIcon={<Search className="w-4 h-4" />} onChange={e => setSearch(e.target.value)} />
        <Input label="Saved from" type="date" value={from} onChange={e => setFrom(e.target.value)} />
        <Input label="Saved to" type="date" value={to} onChange={e => setTo(e.target.value)} />
      </div>

      {loading && (
        <div className="flex items-center justify-center py-12 text-gray-600 text-sm gap-2">
          <Loader2 className="w-4 h-4 animate-spin" /> Loading…
        </div>
      )}

      {!loading && error && (
        <Card><p className="text-sm text-red-400 text-center py-6">Could not load documents: {error}</p></Card>
      )}

      {!loading && !error && shown.length === 0 && (
        <Card>
          <p className="text-sm text-gray-500 text-center py-6">
            {filtering
              ? 'No saved documents match this search.'
              : 'No saved documents yet. Open a file in Documents Upload, generate it, then click Save & Confirm.'}
          </p>
        </Card>
      )}

      {!loading && !error && shown.length > 0 && (
        <Card padding="none">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-800 text-left text-[11px] uppercase tracking-wider text-gray-500">
                  <th className="px-4 py-2">Invoice no.</th>
                  <th className="px-2 py-2">Buyer</th>
                  <th className="px-2 py-2">Date saved</th>
                  <th className="px-2 py-2 text-right">Amount</th>
                  <th className="px-2 py-2">Files</th>
                  <th className="px-4 py-2">Saved by</th>
                </tr>
              </thead>
              <tbody>
                {shown.map(d => (
                  <tr key={d.id} className="border-b border-gray-800/60 last:border-0 text-xs">
                    <td className="px-4 py-2.5">
                      <button onClick={() => navigate(`/accounts/documents/${d.id}`)}
                        className="text-gray-200 hover:text-gold-400 transition-colors text-left">
                        {d.invoiceNumber || 'No number'}
                      </button>
                    </td>
                    <td className="px-2 py-2.5 text-gray-300">{d.extractedData?.buyerName || '—'}</td>
                    <td className="px-2 py-2.5 text-gray-400 whitespace-nowrap">{formatDate(savedDate(d))}</td>
                    <td className="px-2 py-2.5 text-right text-gray-300 tabular-nums whitespace-nowrap">
                      ₹{documentTotal(d).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </td>
                    <td className="px-2 py-2.5">
                      <div className="flex items-center gap-3 whitespace-nowrap">
                        <FileLink href={d.invoicePdf?.driveViewUrl} label="Invoice" />
                        <FileLink href={d.packingListPdf?.driveViewUrl} label="Packing list" />
                        <FileLink href={d.driveViewUrl} label="Original" />
                      </div>
                    </td>
                    <td className="px-4 py-2.5 text-gray-500">{d.savedByName || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  )
}
