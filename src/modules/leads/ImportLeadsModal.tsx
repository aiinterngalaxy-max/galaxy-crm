import { useState, useMemo, useEffect } from 'react'
import { Modal } from '../../components/ui/Modal'
import { Button } from '../../components/ui/Button'
import { Select } from '../../components/ui/Select'
import { db, collection, getDocs, addDoc, serverTimestamp } from '../../lib/firebase'
import { stripUndefined } from '../../lib/errorMessage'
import { nextLeadCode } from '../../lib/counters'
import { calculateLeadScore } from '../../lib/utils'
import { parsePhone } from '../../lib/phone'
import { useAuth } from '../../contexts/AuthContext'
import type { User, LeadSource } from '../../types'
import toast from 'react-hot-toast'

interface ImportLeadsModalProps {
  onClose: () => void
  onImported: () => void
}

// Any of these words in a Status/Stage-like column marks the row dead —
// filtered out of the import entirely rather than created and left to
// clutter the pipeline.
const DEAD_KEYWORDS = ['not required', 'not req', 'no requirement', 'rejected', 'lost', 'closed', 'dead']

const SOURCE_KEYWORDS: [RegExp, LeadSource][] = [
  [/indiamart/i, 'indiamart'],
  [/justdial/i, 'justdial'],
  [/google/i, 'google_ads'],
  [/meta|fb ads|facebook ads/i, 'meta_ads'],
  [/instagram/i, 'instagram'],
  [/facebook/i, 'facebook'],
  [/linkedin/i, 'linkedin'],
  [/partner/i, 'partner'],
  [/cold.?call/i, 'cold_call'],
  [/referral|word of mouth/i, 'referral'],
  [/bellevie|breville/i, 'breville'],
]

function guessSource(value: string): LeadSource {
  for (const [re, source] of SOURCE_KEYWORDS) if (re.test(value)) return source
  return 'other'
}

const FIELD_OPTIONS = [
  { value: '', label: '— Ignore this column —' },
  { value: 'name', label: 'Name' },
  { value: 'phone', label: 'Phone' },
  { value: 'source', label: 'Source' },
  { value: 'status', label: 'Status / Stage (filters dead leads)' },
  { value: 'assignedTo', label: 'Assigned To' },
  { value: 'address', label: 'Address / Location' },
  { value: 'tier', label: 'Tier (T1–T5)' },
  { value: 'notes', label: 'Notes' },
]
type FieldKey = 'name' | 'phone' | 'source' | 'status' | 'assignedTo' | 'address' | 'tier' | 'notes'

const HEADER_HINTS: Record<FieldKey, RegExp> = {
  name: /^name$/i,
  phone: /phone|number|mobile|contact/i,
  source: /source|platform/i,
  status: /status|stage|remark/i,
  assignedTo: /assign|visitor|owner|bd exec/i,
  address: /address|location|city/i,
  tier: /^tier$/i,
  notes: /note|comment/i,
}

function parseSheet(raw: string): string[][] {
  const lines = raw.split('\n').map(l => l.replace(/\r$/, '')).filter(l => l.trim() !== '')
  // Tab-separated is what a normal copy-paste from Excel/Sheets produces;
  // fall back to comma only if there isn't a single tab anywhere in the paste.
  const delim = raw.includes('\t') ? '\t' : ','
  return lines.map(l => l.split(delim).map(c => c.trim()))
}

export function ImportLeadsModal({ onClose, onImported }: ImportLeadsModalProps) {
  const { user } = useAuth()
  const [raw, setRaw] = useState('')
  const [hasHeader, setHasHeader] = useState(true)
  const [colMap, setColMap] = useState<Record<number, FieldKey | ''>>({})
  const [bdUsers, setBdUsers] = useState<User[]>([])
  const [existingPhones, setExistingPhones] = useState<Set<string>>(new Set())
  const [importing, setImporting] = useState(false)
  const [progress, setProgress] = useState(0)

  useEffect(() => {
    getDocs(collection(db, 'users')).then(snap => {
      const users = snap.docs.map(d => ({ id: d.id, ...d.data() }) as User)
      setBdUsers(users.filter(u => ['bd_exec', 'dept_head', 'management', 'super_admin'].includes(u.role)))
    }).catch(() => {})
    getDocs(collection(db, 'leads')).then(snap => {
      setExistingPhones(new Set(snap.docs.map(d => (d.data().phone || '') as string).filter(Boolean)))
    }).catch(() => {})
  }, [])

  const rows = useMemo(() => parseSheet(raw), [raw])
  const header = hasHeader ? rows[0] : null
  const dataRows = hasHeader ? rows.slice(1) : rows
  const colCount = Math.max(0, ...rows.map(r => r.length))

  // Auto-guess the column mapping from header text the first time real data
  // shows up, without clobbering a mapping the user already adjusted by hand.
  useEffect(() => {
    if (!header || colCount === 0) return
    setColMap(prev => {
      if (Object.keys(prev).length > 0) return prev
      const guess: Record<number, FieldKey | ''> = {}
      header.forEach((h, i) => {
        const hit = (Object.entries(HEADER_HINTS) as [FieldKey, RegExp][]).find(([, re]) => re.test(h))
        guess[i] = hit ? hit[0] : ''
      })
      return guess
    })
  }, [header?.join('|'), colCount])

  function fieldCol(field: FieldKey): number | null {
    const entry = Object.entries(colMap).find(([, v]) => v === field)
    return entry ? Number(entry[0]) : null
  }

  const nameCol = fieldCol('name')
  const phoneCol = fieldCol('phone')
  const sourceCol = fieldCol('source')
  const statusCol = fieldCol('status')
  const assignedCol = fieldCol('assignedTo')
  const addressCol = fieldCol('address')
  const tierCol = fieldCol('tier')
  const notesCol = fieldCol('notes')

  const preview = useMemo(() => {
    if (nameCol === null || phoneCol === null) return { valid: [] as typeof dataRows, deadCount: 0, dupCount: 0, missingCount: 0 }
    let deadCount = 0, dupCount = 0, missingCount = 0
    const seenPhones = new Set<string>()
    const valid: typeof dataRows = []
    for (const row of dataRows) {
      const name = (row[nameCol] || '').trim()
      const phoneRaw = (row[phoneCol] || '').trim()
      if (!name || !phoneRaw) { missingCount++; continue }
      const parsed = parsePhone(phoneRaw)
      const phone = parsed.valid ? parsed.digits : phoneRaw.replace(/\D/g, '')
      if (!phone) { missingCount++; continue }
      const status = statusCol !== null ? (row[statusCol] || '').toLowerCase() : ''
      if (DEAD_KEYWORDS.some(k => status.includes(k))) { deadCount++; continue }
      if (existingPhones.has(phone) || seenPhones.has(phone)) { dupCount++; continue }
      seenPhones.add(phone)
      valid.push(row)
    }
    return { valid, deadCount, dupCount, missingCount }
  }, [dataRows, nameCol, phoneCol, statusCol, existingPhones])

  async function runImport() {
    if (nameCol === null || phoneCol === null) {
      toast.error('Map at least the Name and Phone columns')
      return
    }
    if (preview.valid.length === 0) {
      toast.error('Nothing to import')
      return
    }
    setImporting(true)
    setProgress(0)
    let created = 0
    let failed = 0
    for (const row of preview.valid) {
      const name = row[nameCol].trim()
      const phone = (() => { const p = parsePhone(row[phoneCol]); return p.valid ? p.digits : row[phoneCol].replace(/\D/g, '') })()
      const sourceText = sourceCol !== null ? (row[sourceCol] || '') : ''
      const assignedText = assignedCol !== null ? (row[assignedCol] || '').trim() : ''
      const assignedUser = assignedText
        ? bdUsers.find(u => u.name.toLowerCase().includes(assignedText.toLowerCase()) || assignedText.toLowerCase().includes(u.name.toLowerCase()))
        : undefined
      const tierText = tierCol !== null ? (row[tierCol] || '').trim().toUpperCase() : ''
      const tier = ['T1', 'T2', 'T3', 'T4', 'T5'].includes(tierText) ? tierText : undefined
      const notes = notesCol !== null ? (row[notesCol] || '').trim() : ''
      const address = addressCol !== null ? (row[addressCol] || '').trim() : ''

      try {
        const leadCode = await nextLeadCode()
        const source = guessSource(sourceText)
        const aiScore = calculateLeadScore({ source, estimatedBudget: undefined, demoGiven: false })
        await addDoc(collection(db, 'leads'), stripUndefined({
          leadCode,
          status: 'new',
          businessType: 'b2c',
          source,
          name,
          phone,
          address: address || null,
          assignedTo: assignedUser?.id || user?.id || '',
          assignedToName: assignedUser?.name || null,
          tier: tier || null,
          notes: notes || null,
          demoGiven: false,
          callCount: 0,
          aiScore,
          aiScoreNote: 'Imported from spreadsheet — auto-scored from source.',
          createdBy: user?.id ?? null,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        }))
        created++
      } catch {
        failed++
      }
      setProgress(p => p + 1)
    }
    setImporting(false)
    toast.success(`Imported ${created} lead${created === 1 ? '' : 's'}${failed ? ` (${failed} failed)` : ''}`)
    onImported()
  }

  return (
    <Modal
      open
      onClose={importing ? () => {} : onClose}
      title="Import Leads"
      footer={
        <div className="flex gap-2 justify-end">
          <Button variant="ghost" onClick={onClose} disabled={importing}>Cancel</Button>
          <Button onClick={runImport} loading={importing} disabled={preview.valid.length === 0}>
            {importing ? `Importing ${progress}/${preview.valid.length}…` : `Import ${preview.valid.length} Lead${preview.valid.length === 1 ? '' : 's'}`}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <div>
          <label className="form-label mb-1">Paste your spreadsheet</label>
          <textarea
            className="form-input min-h-[140px] font-mono text-xs resize-y"
            placeholder="Copy rows from Excel/Google Sheets and paste here…"
            value={raw}
            onChange={e => { setRaw(e.target.value); setColMap({}) }}
          />
          <label className="flex items-center gap-2 mt-2 text-xs text-gray-400">
            <input type="checkbox" checked={hasHeader} onChange={e => { setHasHeader(e.target.checked); setColMap({}) }} />
            First row is a header
          </label>
        </div>

        {colCount > 0 && (
          <div>
            <p className="form-label mb-2">Map columns</p>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {Array.from({ length: colCount }).map((_, i) => (
                <div key={i}>
                  <p className="text-[10px] text-gray-500 truncate mb-0.5">
                    {header?.[i] || `Column ${i + 1}`}
                  </p>
                  <Select
                    options={FIELD_OPTIONS}
                    value={colMap[i] || ''}
                    onChange={e => setColMap(prev => ({ ...prev, [i]: e.target.value as FieldKey | '' }))}
                  />
                </div>
              ))}
            </div>
          </div>
        )}

        {dataRows.length > 0 && nameCol !== null && phoneCol !== null && (
          <div className="bg-gray-800/50 rounded-xl p-3 text-xs space-y-1">
            <p className="text-green-400 font-medium">{preview.valid.length} will be imported</p>
            {preview.deadCount > 0 && <p className="text-gray-500">{preview.deadCount} skipped — marked not required / dead</p>}
            {preview.dupCount > 0 && <p className="text-gray-500">{preview.dupCount} skipped — duplicate phone number</p>}
            {preview.missingCount > 0 && <p className="text-gray-500">{preview.missingCount} skipped — missing name or phone</p>}
          </div>
        )}
        {dataRows.length > 0 && (nameCol === null || phoneCol === null) && (
          <p className="text-xs text-yellow-500">Map a Name column and a Phone column to see the import preview.</p>
        )}
      </div>
    </Modal>
  )
}
