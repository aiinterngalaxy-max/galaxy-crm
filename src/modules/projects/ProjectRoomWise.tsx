import { useState, useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import { LayoutList, Upload, Link2, Download, Shapes } from 'lucide-react'
import toast from 'react-hot-toast'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { db, collection, getDocs } from '../../lib/firebase'
import { extractQuotationPdf } from '../../lib/quotationPdfExtraction'
import { fetchSoSheet } from '../../lib/soSheetParse'
import { cn } from '../../lib/utils'
import {
  groupByRoom, totals, buildRoomWisePdf,
  type SheetInput, type CatalogProduct,
} from '../../lib/roomWiseSheet'
import { derivePanels, panelToWizard } from './icons/iconChartFromSo'
import { buildIconChartPdf } from './icons/iconChartPdf'

type Mode = 'pdf' | 'link'

export function ProjectRoomWise({ soLink, projectName }: { soLink?: string; projectName: string }) {
  const navigate = useNavigate()
  const [mode, setMode] = useState<Mode>(soLink ? 'link' : 'pdf')
  const [view, setView] = useState<'sheet' | 'icons'>('sheet')
  const [file, setFile] = useState<File | null>(null)
  const [link, setLink] = useState(soLink || '')
  const [title, setTitle] = useState(projectName)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')
  const [items, setItems] = useState<SheetInput[] | null>(null)
  const [products, setProducts] = useState<CatalogProduct[]>([])

  const groups = useMemo(() => (items ? groupByRoom(items, products) : []), [items, products])
  const sum = useMemo(() => totals(groups), [groups])
  const withoutPhoto = groups.reduce((n, g) => n + g.lines.filter(l => !l.imageUrl).length, 0)

  const panels = useMemo(() => derivePanels(groups), [groups])
  const roomsWithoutPanel = groups.length - new Set(panels.map(p => p.room)).size

  const fetchItems = async (src: Mode = mode) => {
    setBusy(true); setItems(null); setProgress('')
    try {
      let list: SheetInput[]
      if (src === 'link') {
        if (!link.trim()) throw new Error('Paste the SO link first')
        list = (await fetchSoSheet(link.trim())).items.map(i => ({ room: i.room, label: i.label, altLabel: i.altLabel, quantity: i.quantity }))
      } else {
        if (!file) throw new Error('Choose the quotation PDF first')
        const res = await extractQuotationPdf(file, setProgress)
        list = res.items.map(i => ({ room: i.room, label: i.label, quantity: i.quantity }))
      }
      // Product photos come from the CRM catalog; if it can't be read the sheet still prints without photos.
      try {
        const snap = await getDocs(collection(db, 'products'))
        setProducts(snap.docs.map(d => ({ id: d.id, ...(d.data() as Omit<CatalogProduct, 'id'>) })))
      } catch {
        setProducts([])
        toast.error('Could not read the product catalog — photos will be blank')
      }
      if (!list.length) throw new Error('No products with a quantity were found')
      setItems(list)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not read the quotation')
    } finally {
      setBusy(false); setProgress('')
    }
  }

  const download = async () => {
    setBusy(true)
    try {
      const blob = await buildRoomWisePdf(groups, title.trim())
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `${(title.trim() || 'Quotation').replace(/[^\w\- ]+/g, '').trim() || 'Quotation'}-RoomWise.pdf`
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 5000)
    } catch {
      toast.error('Could not build the PDF')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-gray-200 flex items-center gap-2">
          <LayoutList className="w-4 h-4 text-amber-400" /> Room-wise Sheet
        </h3>
        <p className="text-xs text-gray-500 mt-0.5">Every room with its products, photos and quantities, from this project's SO link or a quotation PDF — download as PDF</p>
      </div>

      <Card>
        <div className="space-y-4">
          <div className="flex gap-2">
            {([['link', 'SO link', Link2], ['pdf', 'Quotation PDF', Upload]] as const).map(([m, label, Icon]) => (
              <button
                key={m}
                onClick={() => { setMode(m); setView('sheet') }}
                className={cn(
                  'px-3 py-1.5 rounded-full text-xs font-medium flex items-center gap-1.5 transition-colors',
                  view === 'sheet' && mode === m ? 'bg-indigo-600 text-white' : 'bg-gray-800 text-gray-400 hover:text-gray-200',
                )}
              >
                <Icon className="w-3.5 h-3.5" /> {label}
              </button>
            ))}
            <button
              onClick={() => {
                setView('icons')
                if (!items && !busy) {
                  if (link.trim()) { setMode('link'); void fetchItems('link') } else toast.error('Paste the SO link first, then click Icons')
                }
              }}
              className={cn(
                'px-3 py-1.5 rounded-full text-xs font-medium flex items-center gap-1.5 transition-colors',
                view === 'icons' ? 'bg-indigo-600 text-white' : 'bg-gray-800 text-gray-400 hover:text-gray-200',
              )}
            >
              <Shapes className="w-3.5 h-3.5" /> Icons
            </button>
          </div>

          {mode === 'link' ? (
            <input
              className="form-input text-sm w-full"
              placeholder="Paste the Google Sheet SO link (shared as “anyone with the link can view”)"
              value={link}
              onChange={e => setLink(e.target.value)}
            />
          ) : (
            <input
              type="file"
              accept="application/pdf"
              className="form-input text-sm w-full"
              onChange={e => setFile(e.target.files?.[0] ?? null)}
            />
          )}

          <input
            className="form-input text-sm w-full"
            placeholder="Client / project name (printed on the PDF and used as the file name)"
            value={title}
            onChange={e => setTitle(e.target.value)}
          />

          <div className="flex items-center gap-3 flex-wrap">
            <Button variant="primary" loading={busy && !items} onClick={() => fetchItems()} disabled={busy}>
              Fetch products
            </Button>
            {progress && <span className="text-xs text-gray-500">{progress}</span>}
          </div>
        </div>
      </Card>

      {view === 'icons' && (
        <Card>
          <div className="space-y-3">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <div>
                <div className="text-sm font-semibold text-gray-200">Icon chart from the SO</div>
                <div className="text-xs text-gray-500">Rooms, panels and wire load are read from the SO products — nothing to type.</div>
              </div>
              <div className="flex gap-2">
                <Button variant="ghost" size="sm" onClick={() => navigate('/projects/icons')}>Open icon builder</Button>
                <Button
                  variant="primary" icon={<Download className="w-4 h-4" />} loading={busy} disabled={!panels.length || busy}
                  onClick={async () => {
                    setBusy(true)
                    try {
                      const blob = await buildIconChartPdf(panels.map(panelToWizard), title.trim())
                      const a = document.createElement('a')
                      a.href = URL.createObjectURL(blob)
                      a.download = `${(title.trim() || 'Project').replace(/[^\w\- ]+/g, '').trim() || 'Project'}-IconChart.pdf`
                      a.click()
                      setTimeout(() => URL.revokeObjectURL(a.href), 5000)
                    } catch { toast.error('Could not build the icon chart') } finally { setBusy(false) }
                  }}
                >
                  Download Icon Chart PDF
                </Button>
              </div>
            </div>
            {!items && <p className="text-xs text-gray-500">{busy ? 'Reading the SO…' : 'Fetch the SO first (paste the link above and click Fetch products).'}</p>}
            {items && panels.length === 0 && (
              <p className="text-xs text-amber-400">No touch panels were found in the SO (looking for names like “4T-GREY-ALUMINIUM”), so there is nothing to chart.</p>
            )}
            {panels.length > 0 && (
              <ul className="divide-y divide-gray-800/50 text-xs">
                {panels.map((p, i) => (
                  <li key={i} className="py-2 flex items-center gap-3 flex-wrap">
                    <span className="w-40 font-semibold text-amber-300">{p.room}</span>
                    <span className="text-gray-200">{p.touches}T · {p.color || 'colour?'} · {p.material}</span>
                    <span className="flex gap-1 flex-wrap">
                      {p.loads.map((l, k) => <span key={k} className="px-1.5 py-0.5 rounded bg-gray-800 text-gray-300">{l}</span>)}
                      {p.loads.length === 0 && <span className="text-gray-600">no wire load found</span>}
                    </span>
                    {p.leftover.length > 0 && <span className="text-amber-400">+ {p.leftover.join(', ')} did not fit</span>}
                  </li>
                ))}
              </ul>
            )}
            {items && panels.length > 0 && roomsWithoutPanel > 0 && (
              <p className="text-xs text-gray-500">{roomsWithoutPanel} room{roomsWithoutPanel === 1 ? '' : 's'} in the SO have no touch panel and are left out.</p>
            )}
          </div>
        </Card>
      )}

      {view === 'sheet' && items && (
        <>
          <Card>
            <div className="flex items-center justify-between flex-wrap gap-3">
              <div className="flex gap-6 text-sm">
                <div><div className="text-2xl font-bold text-gray-100">{sum.rooms}</div><div className="text-xs text-gray-500">Rooms</div></div>
                <div><div className="text-2xl font-bold text-gray-100">{sum.products}</div><div className="text-xs text-gray-500">Products</div></div>
                <div><div className="text-2xl font-bold text-gray-100">{sum.qty}</div><div className="text-xs text-gray-500">Total qty</div></div>
              </div>
              <Button variant="primary" icon={<Download className="w-4 h-4" />} loading={busy} onClick={download}>
                Download PDF
              </Button>
            </div>
            {withoutPhoto > 0 && (
              <p className="text-xs text-amber-400 mt-3">{withoutPhoto} product{withoutPhoto === 1 ? '' : 's'} not found in the catalog — printed without a photo.</p>
            )}
          </Card>

          {groups.map(g => (
            <Card key={g.room} padding="none">
              <div className="px-4 py-2.5 border-b border-gray-800 flex justify-between">
                <span className="text-sm font-semibold text-amber-300">{g.room}</span>
                <span className="text-xs text-gray-500">{g.lines.length} product{g.lines.length === 1 ? '' : 's'} · qty {g.lines.reduce((s, l) => s + l.qty, 0)}</span>
              </div>
              <ul className="divide-y divide-gray-800/50">
                {g.lines.map(l => (
                  <li key={l.name} className="px-4 py-2 flex items-center gap-3">
                    {l.imageUrl
                      ? <img src={l.imageUrl} alt="" className="w-10 h-10 object-contain rounded bg-white" />
                      : <div className="w-10 h-10 rounded bg-gray-800 text-[9px] text-gray-600 flex items-center justify-center">no photo</div>}
                    <span className="flex-1 text-xs text-gray-200">{l.name}</span>
                    <span className="text-sm font-semibold text-amber-400">× {l.qty}</span>
                  </li>
                ))}
              </ul>
            </Card>
          ))}
        </>
      )}
    </div>
  )
}
