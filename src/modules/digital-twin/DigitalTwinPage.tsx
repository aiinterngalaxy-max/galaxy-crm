import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { Sparkles, Send, BookOpen, MessageCircleQuestion, CheckCircle2, Trash2, ThumbsDown, AlertTriangle } from 'lucide-react'
import { Card } from '../../components/ui/Card'
import { Button } from '../../components/ui/Button'
import { Textarea } from '../../components/ui/Textarea'
import { useAuth } from '../../contexts/AuthContext'
import {
  db, collection, query, orderBy, limit, getDocs, addDoc, updateDoc, deleteDoc, doc, serverTimestamp,
} from '../../lib/firebase'
import { describeFirestoreError } from '../../lib/errorMessage'
import { cn } from '../../lib/utils'
import { DT_KB, DT_CATEGORY_LABEL, DT_BASIS_LABEL, type DTCategory, type DTEntry } from '../../data/digitalTwinKB'
import { retrieve, buildSystemPrompt, parseReply, entryFromAnswered, tokenize } from '../../lib/digitalTwin'
import toast from 'react-hot-toast'

type Tab = 'ask' | 'playbook' | 'queue'

/** A question the twin could not answer (or answered badly), waiting for Krish. */
interface DTQuestion {
  id: string
  question: string
  kind: 'unanswered' | 'needs-better'
  twinAnswer?: string
  status: 'open' | 'answered'
  answer?: string
  category?: DTCategory
  askedByName?: string
}

interface ChatMsg {
  role: 'user' | 'twin'
  text: string
  sources?: DTEntry[]
  /** The question asked, kept on twin replies so "not how Krish would say it" can queue it. */
  forQuestion?: string
  queued?: boolean
}

const SUGGESTED = [
  'The customer says it is too expensive. What do I say?',
  'Will the switches work if the internet goes down?',
  'Should this client go wired or wireless?',
  'What is the difference between Elysia and Vitrum?',
  'How do I book the site visit?',
  'What happens in year 3 if a panel fails?',
  'Draft a reply: the client says my quote is higher than another vendor',
  'A lead has gone quiet after the quote. What do I do?',
]

const COLLECTION = 'dtQuestions'
const norm = (s: string) => tokenize(s).join(' ')

export function DigitalTwinPage() {
  const { user, isManagement } = useAuth()
  const [tab, setTab] = useState<Tab>('ask')
  const [questions, setQuestions] = useState<DTQuestion[]>([])
  const [loadingQ, setLoadingQ] = useState(true)

  // One bounded read on mount (not a live listener): the free Firestore quota
  // is shared by the whole company, and this list changes a few times a day.
  const loadQuestions = useCallback(async () => {
    setLoadingQ(true)
    try {
      const snap = await getDocs(query(collection(db, COLLECTION), orderBy('createdAt', 'desc'), limit(100)))
      setQuestions(snap.docs.map(d => ({ id: d.id, ...d.data() }) as DTQuestion))
    } catch (err) {
      // The twin still works from the built-in knowledge without the queue.
      console.error('Digital twin: could not load the question queue', err)
      toast.error(describeFirestoreError(err, 'Could not load the question queue'))
    } finally {
      setLoadingQ(false)
    }
  }, [])

  useEffect(() => { loadQuestions() }, [loadQuestions])

  const answered = useMemo(
    () => questions.filter(q => q.status === 'answered' && q.answer)
      .map(q => entryFromAnswered(q.id, q.question, q.answer!, q.category)),
    [questions],
  )
  // Krish's own answers go first so they outrank the file-derived drafts on ties.
  const knowledge = useMemo(() => [...answered, ...DT_KB], [answered])
  const open = useMemo(() => questions.filter(q => q.status === 'open'), [questions])

  const queueQuestion = useCallback(async (question: string, kind: DTQuestion['kind'], twinAnswer?: string) => {
    // Don't pile up duplicates when several people hit the same gap.
    if (questions.some(q => q.status === 'open' && q.kind === kind && norm(q.question) === norm(question))) return false
    try {
      const payload: Record<string, unknown> = {
        question, kind, status: 'open',
        askedBy: user?.id ?? null, askedByName: user?.name ?? null,
        createdAt: serverTimestamp(),
      }
      if (twinAnswer) payload.twinAnswer = twinAnswer
      const ref = await addDoc(collection(db, COLLECTION), payload)
      setQuestions(prev => [{ id: ref.id, question, kind, status: 'open', twinAnswer, askedByName: user?.name }, ...prev])
      return true
    } catch (err) {
      toast.error(describeFirestoreError(err, 'Could not add this to Krish\'s queue'))
      return false
    }
  }, [questions, user])

  return (
    <div className="space-y-5">
      <div>
        <h1 className="page-title flex items-center gap-2">
          <Sparkles className="w-6 h-6" style={{ color: '#C9A840' }} /> Digital Twin
        </h1>
        <p className="text-sm text-gray-500 mt-0.5">
          Ask how Krish would pitch it or answer it, any time. It only answers from what Krish has said or written, and queues the rest for him.
        </p>
      </div>

      <div className="flex gap-1 border-b border-gray-800">
        {([
          ['ask', 'Ask Krish', <Sparkles key="a" className="w-4 h-4" />],
          ['playbook', 'Playbook', <BookOpen key="p" className="w-4 h-4" />],
          ['queue', `Questions for Krish${open.length ? ` (${open.length})` : ''}`, <MessageCircleQuestion key="q" className="w-4 h-4" />],
        ] as [Tab, string, React.ReactNode][]).map(([id, label, icon]) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            className={cn(
              'flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors',
              tab === id ? 'border-yellow-500 text-yellow-400' : 'border-transparent text-gray-500 hover:text-gray-300',
            )}
          >
            {icon}{label}
          </button>
        ))}
      </div>

      {tab === 'ask' && <AskTab knowledge={knowledge} queueQuestion={queueQuestion} />}
      {tab === 'playbook' && <PlaybookTab knowledge={knowledge} />}
      {tab === 'queue' && (
        <QueueTab
          questions={questions}
          loading={loadingQ}
          canAnswer={isManagement}
          onChanged={loadQuestions}
        />
      )}
    </div>
  )
}

// ── Ask Krish ────────────────────────────────────────────────────────────────

function AskTab({ knowledge, queueQuestion }: {
  knowledge: DTEntry[]
  queueQuestion: (q: string, kind: DTQuestion['kind'], twinAnswer?: string) => Promise<boolean>
}) {
  const [messages, setMessages] = useState<ChatMsg[]>([])
  const [input, setInput] = useState('')
  const [thinking, setThinking] = useState(false)
  const bottomRef = useRef<HTMLDivElement>(null)

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: 'smooth' }) }, [messages, thinking])

  const ask = useCallback(async (text = input.trim()) => {
    if (!text || thinking) return
    setInput('')
    const prevUser = [...messages].reverse().find(m => m.role === 'user')?.text
    setMessages(m => [...m, { role: 'user', text }])
    setThinking(true)
    try {
      // A short follow-up ("and the cost?") has too few words to match on its
      // own, so borrow the previous question's words for retrieval only.
      const retrievalText = tokenize(text).length < 3 && prevUser ? `${prevUser} ${text}` : text
      const matches = retrieve(retrievalText, knowledge)

      let reply: ReturnType<typeof parseReply> = { noAnswer: true, text: '', sourceIds: [] }
      // Nothing relevant retrieved: don't ask the model at all. It cannot
      // hallucinate an answer it was never given the chance to give.
      if (matches.length > 0) {
        const recent = messages.slice(-4).map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text }))
        const res = await fetch('/api/ai/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: [
              { role: 'system', content: buildSystemPrompt(matches) },
              ...recent,
              { role: 'user', content: text },
            ],
            maxTokens: 1200,
            temperature: 0.2,
          }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(data?.error || `AI request failed (${res.status})`)
        reply = parseReply(String(data?.content ?? ''))
      }

      if (reply.noAnswer) {
        const queued = await queueQuestion(text, 'unanswered')
        setMessages(m => [...m, {
          role: 'twin',
          text: "Krish hasn't covered this yet, so I won't guess. " +
            (queued ? "I've added it to his queue; once he answers it, I'll be able to help next time." : 'It is already in his queue.'),
          forQuestion: text,
          queued: true,
        }])
      } else {
        const sources = reply.sourceIds
          .map(id => matches.find(e => e.id === id))
          .filter((e): e is DTEntry => !!e)
        setMessages(m => [...m, { role: 'twin', text: reply.text, sources: sources.length ? sources : matches.slice(0, 1), forQuestion: text }])
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error'
      setMessages(m => [...m, { role: 'twin', text: `⚠️ ${msg}` }])
    } finally {
      setThinking(false)
    }
  }, [input, thinking, messages, knowledge, queueQuestion])

  async function flagNotKrish(index: number) {
    const msg = messages[index]
    if (!msg.forQuestion || msg.queued) return
    const ok = await queueQuestion(msg.forQuestion, 'needs-better', msg.text)
    setMessages(m => m.map((x, i) => (i === index ? { ...x, queued: true } : x)))
    toast.success(ok ? 'Sent to Krish so he can answer it properly' : 'Already with Krish')
  }

  return (
    <Card padding="none" className="flex flex-col" >
      <div className="p-4 space-y-3 overflow-y-auto" style={{ minHeight: 360, maxHeight: '58vh' }}>
        {messages.length === 0 && (
          <div className="space-y-3">
            <p className="text-sm text-gray-500">Try asking:</p>
            <div className="flex flex-wrap gap-2">
              {SUGGESTED.map(s => (
                <button
                  key={s}
                  onClick={() => ask(s)}
                  className="text-left text-xs px-3 py-2 rounded-lg bg-gray-800 text-gray-300 hover:bg-gray-700 hover:text-yellow-400 transition-colors"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m, i) => (
          <div key={i} className={cn('flex', m.role === 'user' ? 'justify-end' : 'justify-start')}>
            <div className={cn(
              'max-w-[85%] rounded-2xl px-4 py-2.5 text-sm whitespace-pre-wrap',
              m.role === 'user' ? 'text-gray-950' : 'bg-gray-800 text-gray-100',
            )} style={m.role === 'user' ? { background: 'linear-gradient(135deg, #C9A840, #a07820)' } : undefined}>
              {m.role === 'twin' && <p className="text-[10px] uppercase tracking-wider text-yellow-500 mb-1">Krish's twin</p>}
              {m.text}
              {m.sources && m.sources.length > 0 && (
                <div className="mt-2 pt-2 border-t border-gray-700 space-y-1">
                  {m.sources.some(s => s.status === 'draft') && (
                    <p className="text-[11px] text-amber-400 flex items-center gap-1">
                      <AlertTriangle className="w-3 h-3" /> Draft: based on Krish's files, not yet reviewed by him.
                    </p>
                  )}
                  <p className="text-[11px] text-gray-500">
                    From: {m.sources.map(s => `${s.question}${s.status === 'approved' ? ' ✓' : ''}`).join(' · ')}
                  </p>
                </div>
              )}
              {m.role === 'twin' && m.forQuestion && !m.queued && m.sources && (
                <button
                  onClick={() => flagNotKrish(i)}
                  className="mt-2 text-[11px] text-gray-500 hover:text-red-400 flex items-center gap-1"
                >
                  <ThumbsDown className="w-3 h-3" /> Not how Krish would say it
                </button>
              )}
            </div>
          </div>
        ))}

        {thinking && <p className="text-xs text-gray-500 animate-pulse">Thinking like Krish…</p>}
        <div ref={bottomRef} />
      </div>

      <div className="p-3 border-t border-gray-800 flex gap-2">
        <input
          value={input}
          onChange={e => setInput(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask() } }}
          placeholder="Ask: if Krish were here, how would he handle this?"
          disabled={thinking}
          className="form-input flex-1"
        />
        <Button onClick={() => ask()} disabled={!input.trim() || thinking} icon={<Send className="w-4 h-4" />} variant="warning">
          Ask
        </Button>
      </div>
    </Card>
  )
}

// ── Playbook ─────────────────────────────────────────────────────────────────

function PlaybookTab({ knowledge }: { knowledge: DTEntry[] }) {
  const [cat, setCat] = useState<DTCategory | 'all'>('all')
  const [search, setSearch] = useState('')
  const [openId, setOpenId] = useState<string | null>(null)

  const shown = useMemo(() => {
    const s = search.trim().toLowerCase()
    return knowledge.filter(e =>
      (cat === 'all' || e.category === cat) &&
      (!s || e.question.toLowerCase().includes(s) || e.answer.toLowerCase().includes(s) || e.tags.some(t => t.toLowerCase().includes(s))),
    )
  }, [knowledge, cat, search])

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {(['all', ...Object.keys(DT_CATEGORY_LABEL)] as (DTCategory | 'all')[]).map(c => (
          <button
            key={c}
            onClick={() => setCat(c)}
            className={cn(
              'px-3 py-1.5 rounded-full text-xs font-medium transition-colors',
              cat === c ? 'bg-yellow-600 text-white' : 'bg-gray-800 text-gray-400 hover:text-gray-200',
            )}
          >
            {c === 'all' ? 'All' : DT_CATEGORY_LABEL[c]}
          </button>
        ))}
        <input
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Search the playbook…"
          className="form-input ml-auto max-w-xs"
        />
      </div>

      {shown.length === 0 && <Card><p className="text-sm text-gray-500 text-center py-6">Nothing matches.</p></Card>}

      <div className="space-y-2">
        {shown.map(e => (
          <Card key={e.id} padding="sm" hover onClick={() => setOpenId(openId === e.id ? null : e.id)}>
            <div className="flex items-start gap-3">
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-gray-100">{e.question}</p>
                {openId === e.id && (
                  <div className="mt-2 space-y-2">
                    <p className="text-sm text-gray-300 whitespace-pre-wrap">{e.answer}</p>
                    <p className="text-[11px] text-gray-600">
                      {DT_BASIS_LABEL[e.basis ?? 'script']} · Source: {e.source}
                    </p>
                  </div>
                )}
              </div>
              <span className="text-[10px] uppercase tracking-wide text-gray-500 shrink-0">{DT_CATEGORY_LABEL[e.category]}</span>
              <span className={cn(
                'text-[10px] px-2 py-0.5 rounded-full shrink-0',
                e.status === 'approved' ? 'text-green-400 bg-green-900/30' : 'text-amber-400 bg-amber-900/30',
              )}>
                {e.status === 'approved' ? 'Krish approved' : 'Draft'}
              </span>
            </div>
          </Card>
        ))}
      </div>
    </div>
  )
}

// ── Questions for Krish ──────────────────────────────────────────────────────

function QueueTab({ questions, loading, canAnswer, onChanged }: {
  questions: DTQuestion[]
  loading: boolean
  canAnswer: boolean
  onChanged: () => void
}) {
  const open = questions.filter(q => q.status === 'open')
  const done = questions.filter(q => q.status === 'answered')

  return (
    <div className="space-y-4">
      {!canAnswer && (
        <p className="text-xs text-gray-500">These are waiting for Krish. Once he answers, the twin can use the answer straight away.</p>
      )}
      {loading && <p className="text-sm text-gray-500">Loading…</p>}
      {!loading && open.length === 0 && (
        <Card><p className="text-sm text-gray-500 text-center py-6">Nothing waiting. Every question so far has an answer.</p></Card>
      )}
      {open.map(q => <QueueItem key={q.id} q={q} canAnswer={canAnswer} onChanged={onChanged} />)}

      {done.length > 0 && (
        <div className="space-y-2 pt-2">
          <p className="text-xs uppercase tracking-wide text-gray-500">Answered by Krish ({done.length})</p>
          {done.map(q => (
            <Card key={q.id} padding="sm">
              <p className="text-sm font-medium text-gray-200 flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-green-500 mt-0.5 shrink-0" />{q.question}
              </p>
              <p className="text-sm text-gray-400 mt-1 ml-6 whitespace-pre-wrap">{q.answer}</p>
            </Card>
          ))}
        </div>
      )}
    </div>
  )
}

function QueueItem({ q, canAnswer, onChanged }: { q: DTQuestion; canAnswer: boolean; onChanged: () => void }) {
  const [answer, setAnswer] = useState('')
  const [category, setCategory] = useState<DTCategory>('pitch')
  const [saving, setSaving] = useState(false)

  async function save() {
    if (!answer.trim()) return
    setSaving(true)
    try {
      await updateDoc(doc(db, COLLECTION, q.id), {
        status: 'answered', answer: answer.trim(), category, answeredAt: serverTimestamp(), updatedAt: serverTimestamp(),
      })
      toast.success('Saved. The twin will use this from now on.')
      onChanged()
    } catch (err) {
      toast.error(describeFirestoreError(err, 'Could not save the answer'))
    } finally {
      setSaving(false)
    }
  }

  async function dismiss() {
    setSaving(true)
    try {
      // Answering with nothing would pollute the KB, so a dismissed item is
      // simply removed.
      await deleteDoc(doc(db, COLLECTION, q.id))
      onChanged()
    } catch (err) {
      toast.error(describeFirestoreError(err, 'Could not remove this'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card padding="sm">
      <div className="flex items-start gap-2">
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium text-gray-100">{q.question}</p>
          <p className="text-[11px] text-gray-500 mt-0.5">
            {q.kind === 'needs-better' ? "Flagged: twin's answer wasn't how Krish would say it" : "Twin couldn't answer"}
            {q.askedByName ? ` · asked by ${q.askedByName}` : ''}
          </p>
          {q.twinAnswer && (
            <p className="text-xs text-gray-500 mt-2 p-2 rounded bg-gray-800/60 whitespace-pre-wrap">Twin said: {q.twinAnswer}</p>
          )}
        </div>
        {canAnswer && (
          <button onClick={dismiss} disabled={saving} title="Remove from the queue" className="text-gray-600 hover:text-red-400 p-1">
            <Trash2 className="w-4 h-4" />
          </button>
        )}
      </div>

      {canAnswer && (
        <div className="mt-3 space-y-2">
          <Textarea
            value={answer}
            onChange={e => setAnswer(e.target.value)}
            placeholder="Your answer, in your own words…"
            rows={3}
          />
          <div className="flex items-center gap-2">
            <select value={category} onChange={e => setCategory(e.target.value as DTCategory)} className="form-input max-w-[180px]">
              {Object.entries(DT_CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <Button onClick={save} loading={saving} disabled={!answer.trim()} variant="warning" size="sm">
              Save as Krish's answer
            </Button>
          </div>
        </div>
      )}
    </Card>
  )
}
