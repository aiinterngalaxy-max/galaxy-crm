import { useState, useEffect } from 'react'
import { isHiddenAssignee } from '../../lib/hiddenAssignees'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Input } from '../../components/ui/Input'
import { Select } from '../../components/ui/Select'
import { Textarea } from '../../components/ui/Textarea'
import { Button } from '../../components/ui/Button'
import { useAuth } from '../../contexts/AuthContext'
import { db, collection, addDoc, getDocs, serverTimestamp, query, where, limit } from '../../lib/firebase'
import { Timestamp } from 'firebase/firestore'
import { describeFirestoreError, stripUndefined } from '../../lib/errorMessage'
import { nextLeadCode } from '../../lib/counters'
import { calculateLeadScore, detectNegativeNote, inferStatusFromNote } from '../../lib/utils'
import { parsePhone, sanitizePhoneInput, duplicateCandidates, flagOf, lengthLabel } from '../../lib/phone'
import { CallRecordingField } from '../../components/CallRecordingField'
import { recordingReady, recordingFields, type RecordingAttachment } from '../../lib/callRecording'
import type { User, Partner } from '../../types'
import toast from 'react-hot-toast'

const schema = z.object({
  businessType: z.enum(['b2c', 'b2b']),
  name: z.string().min(2, 'Name required'),
  // Length is per-country, not a flat 10 — see src/lib/phone.ts.
  phone: z.string()
    .superRefine((v, ctx) => {
      const parsed = parsePhone(v)
      if (!parsed.valid) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: parsed.error ?? 'Enter a valid phone number' })
      }
    })
    .transform(v => parsePhone(v).digits),
  email: z.string().email('Invalid email').optional().or(z.literal('')),
  whatsapp: z.string().optional(),
  address: z.string().optional(),
  source: z.enum(['referral', 'partner', 'google_ads', 'linkedin', 'meta_ads', 'instagram', 'facebook', 'justdial', 'indiamart', 'cold_call', 'breville', 'other']),
  partnerId: z.string().optional(),
  projectType: z.string().optional(),
  propertySize: z.string().optional(),
  estimatedBudget: z.coerce.number().optional(),
  tier: z.enum(['T1', 'T2', 'T3', 'T4', 'T5', 'Ketan Shah']).optional(),
  assignedTo: z.string().min(1, 'Assign to someone'),
  demoGiven: z.boolean().optional(),
  notes: z.string().optional(),
  dateAdded: z.string().min(1, 'Date is required'),
})

type FormData = z.infer<typeof schema>

const CUSTOM_ASSIGNEE = '__custom__'
// Names that always show in the "Assign To" list even though they have no login
// (saved by name only, like "+ Add new name"). Add more entries here as needed.
const FIXED_ASSIGNEES = [{ value: '__fixed_ketan_shah__', name: 'Ketan Shah' }]

interface LeadFormProps {
  onSuccess: () => void
  onCancel: () => void
  defaultValues?: Partial<FormData>
}

const SOURCE_OPTIONS = [
  { value: 'referral',   label: 'Word of Mouth / Referral' },
  { value: 'partner',    label: 'B2B Partner' },
  { value: 'google_ads', label: 'Google Ads' },
  { value: 'linkedin',   label: 'LinkedIn' },
  { value: 'instagram',  label: 'Instagram' },
  { value: 'facebook',   label: 'Facebook' },
  { value: 'justdial',   label: 'JustDial' },
  { value: 'indiamart',  label: 'IndiaMART' },
  { value: 'cold_call',  label: 'Cold Calls / Msgs' },
  { value: 'breville',   label: 'Bellevie' },
  { value: 'other',      label: 'Other' },
]

export function LeadForm({ onSuccess, onCancel, defaultValues }: LeadFormProps) {
  const { user } = useAuth()
  const [loading, setLoading] = useState(false)
  const [bdUsers, setBdUsers] = useState<User[]>([])
  const [partners, setPartners] = useState<Partner[]>([])
  // Lets a lead be assigned to someone not in the users list (e.g. a new
  // hire not yet set up as a login) by typing a name instead of picking a
  // real user id — see the CUSTOM_ASSIGNEE branch in onSubmit.
  const [customAssigneeName, setCustomAssigneeName] = useState('')
  // The recording of the very first call with this lead (if there is one), attached while adding
  // them for the first time — same upload/transcribe component the Log Activity modal uses.
  const [recording, setRecording] = useState<RecordingAttachment | null>(null)

  const { register, handleSubmit, formState: { errors }, watch, setValue } = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: {
      businessType: 'b2c',
      source: 'referral',
      assignedTo: '',   // nobody pre-selected: the person adding the lead picks "Select team member" themselves
      ...defaultValues,
    },
  })

  const businessType = watch('businessType')

  // Live country readout under the phone field, so the person entering the lead
  // can see which country was detected and how many digits it expects.
  const phoneInput = watch('phone') || ''
  const phoneHint = (() => {
    if (!phoneInput) return 'Indian numbers as-is; for other countries start with + (e.g. +971)'
    const { country, national } = parsePhone(phoneInput)
    if (!country) return `Unknown country code · ${national.length} digits entered`
    return `${flagOf(country.iso)} ${country.name} (+${country.dial}) · ${national.length}/${lengthLabel(country)}`
  })()

  useEffect(() => {
    getDocs(collection(db, 'users')).then(snap => {
      const users = snap.docs.map(d => ({ id: d.id, ...d.data() }) as User)
      setBdUsers(users.filter(u =>
        ['bd_exec', 'dept_head', 'management', 'super_admin'].includes(u.role) &&
        !isHiddenAssignee(u.name)
      ))
    }).catch(err => {
      // Surface the failure instead of leaving the "Assign To" picker mysteriously
      // empty — an empty required dropdown otherwise looks like "no team members".
      console.error(err)
      toast.error("Couldn't load team members to assign. Please refresh or contact an admin.")
    })

    getDocs(collection(db, 'partners')).then(snap => {
      setPartners(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Partner))
    }).catch(console.error)
  }, [])

  // When switching to B2B, auto-set source to 'partner'
  useEffect(() => {
    if (businessType === 'b2b') setValue('source', 'partner')
    else if (businessType === 'b2c') setValue('source', 'referral')
  }, [businessType, setValue])

  /**
   * The date field is `type="date"` so it arrives as YYYY-MM-DD, but a pasted or
   * autofilled value can still be unparseable. Timestamp.fromDate() throws on an
   * Invalid Date, which would fail the whole save, so fall back to the server
   * clock rather than losing the lead over a bad date.
   *
   * When the picked date is today, use serverTimestamp() (the actual moment of
   * creation) rather than midnight UTC for that date — `new Date('2026-09-21')`
   * lands at 00:00 UTC (~5:30am IST), which sorted a lead added this afternoon
   * behind every lead added earlier the same day through the spreadsheet's
   * quick-add row (which already used serverTimestamp()), so new leads landed
   * in the middle of the list instead of at the top. A genuinely backdated
   * date (someone entering an old lead late) keeps that date, combined with
   * the current time of day so it still sorts sensibly among other backdated
   * entries rather than always colliding at midnight.
   */
  const createdAtValue = (dateAdded?: string) => {
    if (!dateAdded) return serverTimestamp()
    const picked = new Date(dateAdded)
    if (isNaN(picked.getTime())) return serverTimestamp()
    const now = new Date()
    const isToday = picked.getFullYear() === now.getFullYear()
      && picked.getMonth() === now.getMonth()
      && picked.getDate() === now.getDate()
    if (isToday) return serverTimestamp()
    picked.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds())
    return Timestamp.fromDate(picked)
  }

  const onSubmit = async (data: FormData) => {
    if (data.businessType === 'b2b' && !data.partnerId) {
      toast.error('Please select a B2B partner')
      return
    }
    if (data.assignedTo === CUSTOM_ASSIGNEE && !customAssigneeName.trim()) {
      toast.error('Type a name for the new assignee')
      return
    }
    if (recording && !recordingReady(recording)) {
      toast.error('Wait for the recording to finish uploading')
      return
    }
    setLoading(true)
    try {
      // Uniqueness check — new leads are stored digits-only. An international
      // entry is checked both with and without its calling code, because leads
      // saved earlier hold the bare national number.
      const normalizedPhone = data.phone
      for (const candidate of duplicateCandidates(normalizedPhone)) {
        const dupSnap = await getDocs(query(collection(db, 'leads'), where('phone', '==', candidate), limit(1)))
        if (!dupSnap.empty) {
          toast.error(`Phone ${candidate} is already used by lead "${dupSnap.docs[0].data().name}"`)
          setLoading(false)
          return
        }
      }

      const leadCode = await nextLeadCode()

      const isCustomAssignee = data.assignedTo === CUSTOM_ASSIGNEE
      const assignedUser = bdUsers.find(u => u.id === data.assignedTo)
      const fixedAssignee = FIXED_ASSIGNEES.find(f => f.value === data.assignedTo)
      const selectedPartner = partners.find(p => p.id === data.partnerId)

      const aiScore = calculateLeadScore({
        source: data.source,
        estimatedBudget: data.estimatedBudget,
        demoGiven: data.demoGiven,
      })

      // stripUndefined guards the whole payload: Firestore rejects a document
      // containing undefined anywhere, and one missed fallback fails the save
      // with a message that names no field the user can do anything about.
      const leadRef = await addDoc(collection(db, 'leads'), stripUndefined({
        leadCode,
        // A note like "not required" / "connected" on a brand-new lead sets its status straight away.
        status: inferStatusFromNote(data.notes, 'new') ?? 'new',
        flaggedNegative: detectNegativeNote(data.notes),
        businessType: data.businessType,
        source: data.source,
        name: data.name,
        phone: data.phone || null,
        email: data.email || null,
        whatsapp: data.whatsapp || null,
        address: data.address || null,
        projectType: data.projectType || null,
        propertySize: data.propertySize || null,
        estimatedBudget: data.estimatedBudget || null,
        tier: data.tier || null,
        assignedTo: isCustomAssignee || fixedAssignee ? '' : data.assignedTo,
        assignedToName: fixedAssignee
          ? fixedAssignee.name
          : isCustomAssignee ? customAssigneeName.trim() : (assignedUser?.name || null),
        partnerId: selectedPartner?.id || null,
        partnerName: selectedPartner ? (selectedPartner.firmName || selectedPartner.name) : null,
        notes: data.notes || null,
        demoGiven: data.demoGiven ?? false,
        callCount: 0,
        aiScore,
        aiScoreNote: 'Auto-scored from source, budget, demo, quotes and calls.',
        createdBy: user?.id ?? null,
        createdAt: createdAtValue(data.dateAdded),
        updatedAt: serverTimestamp(),
      }))

      // Same shape as logging a call from the lead's own page (LeadDetail's
      // submitActivity) — this just does it for the very first call, at
      // creation time, instead of making it a separate step right after.
      if (recordingReady(recording)) {
        await addDoc(collection(db, 'leads', leadRef.id, 'activities'), {
          leadId: leadRef.id,
          type: 'call',
          description: 'Initial call recording',
          performedBy: user?.id ?? '',
          performedByName: user?.name ?? '',
          createdAt: serverTimestamp(),
          ...recordingFields(recording),
        })
      }

      toast.success('Lead created!')
      onSuccess()
    } catch (err) {
      console.error('Create lead failed:', err)
      toast.error(describeFirestoreError(err, 'Failed to create lead'))
    } finally {
      setLoading(false)
    }
  }

  const userOptions = [
    ...bdUsers.map(u => ({ value: u.id, label: u.name })),
    ...FIXED_ASSIGNEES
      .filter(f => !bdUsers.some(u => u.name.trim().toLowerCase() === f.name.toLowerCase()))
      .map(f => ({ value: f.value, label: f.name })),
    { value: CUSTOM_ASSIGNEE, label: '+ Add new name' },
  ]
  const assignedTo = watch('assignedTo')
  const partnerOptions = partners
    .filter(p => p.status === 'active')
    .map(p => ({ value: p.id, label: p.firmName ? `${p.firmName} (${p.name})` : p.name }))

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
      {/* Business type toggle */}
      <div>
        <p className="form-label mb-2">Business Type *</p>
        <div className="flex gap-3">
          {(['b2c', 'b2b'] as const).map(type => (
            <label
              key={type}
              className={`flex-1 flex items-center justify-center gap-2 py-2.5 px-4 rounded-lg border cursor-pointer transition-all text-sm font-medium ${
                businessType === type
                  ? 'border-gold-500 bg-gold-500/10 text-gold-400'
                  : 'border-gray-700 text-gray-400 hover:border-gray-500'
              }`}
            >
              <input type="radio" className="sr-only" value={type} {...register('businessType')} />
              {type === 'b2c' ? 'B2C — Direct Client' : 'B2B — Via Partner'}
            </label>
          ))}
        </div>
      </div>

      {/* B2B partner picker */}
      {businessType === 'b2b' && (
        <div className="p-3 rounded-lg border border-gold-500/20 bg-gold-500/5">
          <Select
            label="Partner (Architect / Designer / Builder) *"
            options={partnerOptions}
            placeholder="Select partner"
            {...register('partnerId')}
          />
          {partnerOptions.length === 0 && (
            <p className="text-xs text-gray-500 mt-1">
              No active partners yet. <a href="/partners" className="text-gold-400 underline">Add a partner first.</a>
            </p>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Input
          label={businessType === 'b2b' ? 'Client Name *' : 'Full Name *'}
          placeholder={businessType === 'b2b' ? 'Mr. Sharma (client name only)' : 'Raj Sharma'}
          error={errors.name?.message}
          {...register('name')}
        />
        <Input
          label="Phone *"
          placeholder="9876543210 or +971 50 123 4567"
          type="tel"
          maxLength={16}
          error={errors.phone?.message}
          hint={phoneHint}
          {...register('phone')}
          onChange={e => {
            setValue('phone', sanitizePhoneInput(e.target.value), { shouldValidate: !!errors.phone })
          }}
        />
        {businessType === 'b2c' && (
          <>
            <Input label="Email" placeholder="raj@example.com" type="email" error={errors.email?.message} {...register('email')} />
            <Input label="WhatsApp" placeholder="9876543210" {...register('whatsapp')} />
          </>
        )}
      </div>

      <Input label="Address / Location" placeholder="3BHK, Andheri West, Mumbai" {...register('address')} />

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {businessType === 'b2c' && (
          <Select
            label="Lead Source *"
            options={SOURCE_OPTIONS.filter(s => s.value !== 'partner')}
            error={errors.source?.message}
            {...register('source')}
          />
        )}
        <div>
          <Select
            label="Assign To *"
            options={userOptions}
            placeholder="Select team member"
            error={errors.assignedTo?.message}
            {...register('assignedTo')}
          />
          {assignedTo === CUSTOM_ASSIGNEE && (
            <Input
              className="mt-2"
              placeholder="Type their name"
              value={customAssigneeName}
              onChange={e => setCustomAssigneeName(e.target.value)}
            />
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
        <Input label="Project Type" placeholder="Full home automation" {...register('projectType')} />
        <Input label="Property Size" placeholder="3BHK / 2000 sqft" {...register('propertySize')} />
        <Input
          label="Estimated Budget (₹)"
          placeholder="500000"
          type="number"
          error={errors.estimatedBudget?.message}
          {...register('estimatedBudget')}
        />
        <div>
          <label className="form-label block mb-1">Tier</label>
          <select
            {...register('tier')}
            className="w-full rounded-lg border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-gray-200 focus:outline-none focus:border-indigo-500"
          >
            <option value="">— Select —</option>
            <option value="T1">T1</option>
            <option value="T2">T2</option>
            <option value="T3">T3</option>
            <option value="T4">T4</option>
            <option value="T5">T5</option>
            <option value="Ketan Shah">Ketan Shah</option>
          </select>
        </div>
      </div>

      <Input
        label="Date Added *"
        type="date"
        error={errors.dateAdded?.message}
        {...register('dateAdded')}
      />

      {/* Demo toggle */}
  <div className="flex items-center justify-between p-3 rounded-xl border border-gray-700 bg-gray-800/40">
    <div>
      <p className="text-sm font-medium text-gray-200">Demo Given</p>
      <p className="text-xs text-gray-500">Has the client been shown a product demo?</p>
    </div>
    <label className="relative inline-flex items-center cursor-pointer">
      <input type="checkbox" className="sr-only peer" {...register('demoGiven')} />
      <div className="w-10 h-5 rounded-full bg-gray-700 peer-checked:bg-indigo-600 transition-colors after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:after:translate-x-5" />
    </label>
  </div>

  <Textarea label="Notes" placeholder="Any initial observations…" rows={2} {...register('notes')} />

  <CallRecordingField value={recording} onChange={setRecording} />

      <div className="flex items-center justify-end gap-3 pt-2">
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
        <Button type="submit" loading={loading} disabled={!!recording && !recordingReady(recording)}>Create Lead</Button>
      </div>
    </form>
  )
}
