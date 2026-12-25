import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Plus, Search, X } from 'lucide-react'
import toast from 'react-hot-toast'
import { db, collection, addDoc, serverTimestamp } from '../../lib/firebase'
import { describeFirestoreError } from '../../lib/errorMessage'
import { cn } from '../../lib/utils'
import { filterClients, type CustomerOption } from './challan'

/** Long client lists are cut here; typing in the box reaches the rest. */
const SHOWN = 60

/** Saved like a client made anywhere else in the CRM, so it shows up on the Customers page too. */
async function createCustomer(name: string): Promise<CustomerOption> {
  const ref = await addDoc(collection(db, 'customers'), {
    name, phone: '', email: null, address: '', type: 'residential', tags: [],
    totalProjectValue: 0, totalPaid: 0, quotationIds: [], projectIds: [],
    createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
  })
  return { id: ref.id, name }
}

interface Props {
  customers: CustomerOption[]
  /** The picked client's name, '' when none. */
  value: string
  onPick: (c: CustomerOption) => void
  onClear: () => void
  /** Called after a new client was saved, so the parent can add it to its list. */
  onCreated: (c: CustomerOption) => void
}

/** Search-as-you-type client box with an "Add as new client" row when the name isn't in the list. */
export function ClientPicker({ customers, value, onPick, onClear, onCreated }: Props) {
  const [text, setText] = useState('')
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [open])

  const matches = useMemo(() => filterClients(customers, text, SHOWN), [customers, text])
  const typed = text.trim().replace(/\s+/g, ' ')
  const exact = customers.some(c => c.name.toLowerCase() === typed.toLowerCase())

  const pick = (c: CustomerOption) => { onPick(c); setText(''); setOpen(false) }
  const add = async () => {
    if (!typed || busy) return
    setBusy(true)
    try {
      const c = await createCustomer(typed)
      onCreated(c)
      toast.success(`Added client “${c.name}”`)
      pick(c)
    } catch (e) {
      toast.error(describeFirestoreError(e, 'Could not add the client'))
    } finally { setBusy(false) }
  }

  if (value) {
    return (
      <div className="mt-1 flex items-center gap-2 rounded-lg bg-gray-900 border border-gray-800 px-2.5 py-1.5 text-sm text-gray-100">
        <Check className="w-4 h-4 text-green-400 shrink-0" />
        <span className="flex-1 truncate">{value}</span>
        <button type="button" title="Change client" onClick={() => { onClear(); setOpen(true) }} className="p-0.5 text-gray-500 hover:text-gray-100">
          <X className="w-4 h-4" />
        </button>
      </div>
    )
  }

  return (
    <div ref={box} className="relative mt-1">
      <Search className="w-4 h-4 absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none" />
      <input
        value={text}
        onChange={e => { setText(e.target.value); setOpen(true) }}
        onFocus={() => setOpen(true)}
        onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); if (matches.length === 1) pick(matches[0]); else if (!exact && typed && matches.length === 0) add() }
          if (e.key === 'Escape') setOpen(false)
        }}
        placeholder="Search or add a client…"
        className="w-full rounded-lg bg-gray-900 border border-gray-800 pl-8 pr-2.5 py-1.5 text-sm text-gray-100 placeholder:text-gray-600"
        autoComplete="off"
      />
      {open && (
        <div className="absolute z-20 left-0 right-0 mt-1 max-h-64 overflow-y-auto rounded-lg border border-gray-700 bg-gray-900 shadow-xl">
          {matches.map(c => (
            <button key={c.id} type="button" onClick={() => pick(c)}
              className="block w-full text-left px-3 py-2 text-sm text-gray-100 hover:bg-gray-800">{c.name}</button>
          ))}
          {matches.length === 0 && !typed && <p className="px-3 py-2 text-sm text-gray-500">No clients yet. Type a name to add one.</p>}
          {matches.length === 0 && typed && <p className="px-3 py-2 text-sm text-gray-500">No client matches “{typed}”.</p>}
          {customers.length > SHOWN && !typed && <p className="px-3 py-1.5 text-xs text-gray-500 border-t border-gray-800">Showing the first {SHOWN}. Type to search the rest.</p>}
          {typed && !exact && (
            <button type="button" onClick={add} disabled={busy}
              className={cn('flex w-full items-center gap-2 px-3 py-2 text-sm text-left border-t border-gray-800 text-amber-300 hover:bg-gray-800', busy && 'opacity-60')}>
              <Plus className="w-4 h-4 shrink-0" /> {busy ? 'Adding…' : <>Add “{typed}” as a new client</>}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
