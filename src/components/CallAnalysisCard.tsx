import { Smile, Meh, Frown, TrendingUp, AlertTriangle, ThumbsUp, ListChecks, Wrench } from 'lucide-react'
import type { CallAnalysis } from '../types'

const SENTIMENT = {
  positive: { label: 'Positive', color: 'text-emerald-300 bg-emerald-900/30 border-emerald-800/50', icon: <Smile className="w-3.5 h-3.5" /> },
  neutral: { label: 'Neutral', color: 'text-gray-300 bg-gray-800 border-gray-700', icon: <Meh className="w-3.5 h-3.5" /> },
  mixed: { label: 'Mixed', color: 'text-yellow-300 bg-yellow-900/30 border-yellow-800/50', icon: <Meh className="w-3.5 h-3.5" /> },
  negative: { label: 'Negative', color: 'text-red-300 bg-red-900/30 border-red-800/50', icon: <Frown className="w-3.5 h-3.5" /> },
} as const

const INTEREST = {
  high: { label: 'Very likely to go ahead', color: 'text-emerald-300 bg-emerald-900/30 border-emerald-800/50' },
  medium: { label: 'May go ahead', color: 'text-yellow-300 bg-yellow-900/30 border-yellow-800/50' },
  low: { label: 'Unlikely to go ahead', color: 'text-orange-300 bg-orange-900/30 border-orange-800/50' },
  none: { label: 'Not interested', color: 'text-red-300 bg-red-900/30 border-red-800/50' },
} as const

function Block({ icon, title, tone, items }: { icon: React.ReactNode; title: string; tone: string; items: string[] }) {
  if (!items.length) return null
  return (
    <div>
      <p className={`text-[11px] font-semibold flex items-center gap-1 mb-1 ${tone}`}>{icon}{title}</p>
      <ul className="space-y-0.5">{items.map((t, i) => <li key={i} className="text-xs text-gray-300 flex gap-1.5"><span className="text-gray-600">•</span><span>{t}</span></li>)}</ul>
    </div>
  )
}

/** What the call says about the customer: mood, how likely they are to go ahead, concerns, our own mistakes, next steps. */
export function CallAnalysisCard({ analysis: a }: { analysis: CallAnalysis }) {
  const s = SENTIMENT[a.sentiment] ?? SENTIMENT.neutral
  const i = INTEREST[a.interest] ?? INTEREST.medium
  return (
    <div className="rounded-lg border border-gray-700 bg-gray-900/70 p-3 space-y-2.5">
      <p className="text-[11px] uppercase tracking-wide text-gray-500">Customer mood &amp; interest (from the words of the call)</p>
      <div className="flex flex-wrap gap-2">
        <span className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-xs font-semibold ${s.color}`}>{s.icon}{s.label}{a.tone ? ` — ${a.tone}` : ''}</span>
        <span className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-xs font-semibold ${i.color}`}><TrendingUp className="w-3.5 h-3.5" />{i.label}</span>
      </div>
      {a.summary && <p className="text-xs text-gray-300 leading-relaxed">{a.summary}</p>}
      <div className="grid gap-2.5 sm:grid-cols-2">
        <Block icon={<ThumbsUp className="w-3 h-3" />} title="Good signs" tone="text-emerald-400" items={a.positives} />
        <Block icon={<AlertTriangle className="w-3 h-3" />} title="Worries / hesitation" tone="text-yellow-400" items={a.concerns} />
        <Block icon={<Wrench className="w-3 h-3" />} title="Our side to fix" tone="text-red-400" items={a.ourMistakes} />
        <Block icon={<ListChecks className="w-3 h-3" />} title="Next steps" tone="text-indigo-300" items={a.nextSteps} />
      </div>
    </div>
  )
}
