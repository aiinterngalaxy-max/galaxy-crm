import { Phone, MessageSquare, Users, FileText, Clock, Mail, AlertCircle, Trash2, Mic } from 'lucide-react'
import { formatDateTime } from '../../lib/utils'
import type { LeadActivity, ActivityType } from '../../types'
import { cn } from '../../lib/utils'
import { CallAnalysisCard } from '../../components/CallAnalysisCard'

const TYPE_CONFIG: Record<ActivityType, { icon: React.ReactNode; color: string; label: string }> = {
  call:               { icon: <Phone className="w-3.5 h-3.5" />,        color: 'text-green-400 bg-green-900/30',   label: 'Call' },
  meeting:            { icon: <Users className="w-3.5 h-3.5" />,        color: 'text-blue-400 bg-blue-900/30',    label: 'Meeting' },
  note:               { icon: <FileText className="w-3.5 h-3.5" />,     color: 'text-gray-400 bg-gray-800',       label: 'Note' },
  status_change:      { icon: <AlertCircle className="w-3.5 h-3.5" />,  color: 'text-indigo-400 bg-indigo-900/30',label: 'Status' },
  floor_plan_upload:  { icon: <FileText className="w-3.5 h-3.5" />,     color: 'text-violet-400 bg-violet-900/30',label: 'Document' },
  follow_up:          { icon: <Clock className="w-3.5 h-3.5" />,        color: 'text-yellow-400 bg-yellow-900/30',label: 'Follow-up' },
  whatsapp:           { icon: <MessageSquare className="w-3.5 h-3.5" />,color: 'text-emerald-400 bg-emerald-900/30',label: 'WhatsApp' },
  email:              { icon: <Mail className="w-3.5 h-3.5" />,          color: 'text-sky-400 bg-sky-900/30',      label: 'Email' },
}

interface ActivityLogProps {
  activities: LeadActivity[]
  onDelete?: (activityId: string) => void
  /** run the sentiment reading on a call that was saved without one */
  onAnalyse?: (activity: LeadActivity) => void
  /** optional small label per entry, e.g. which lead it belongs to (used by the partner timeline) */
  contextLabel?: (activity: LeadActivity) => string | undefined
}

export function ActivityLog({ activities, onDelete, onAnalyse, contextLabel }: ActivityLogProps) {
  if (activities.length === 0) return null

  return (
    <div className="relative p-5">
      {/* Timeline line */}
      <div className="absolute left-9 top-8 bottom-8 w-px bg-gray-800" />

      <div className="space-y-5">
        {activities.map((act, i) => {
          const cfg = TYPE_CONFIG[act.type] ?? TYPE_CONFIG.note
          return (
            <div key={act.id} className="flex gap-4 relative">
              {/* Icon */}
              <div className={cn('w-8 h-8 rounded-full flex items-center justify-center shrink-0 z-10 ring-2 ring-gray-900', cfg.color)}>
                {cfg.icon}
              </div>

              {/* Content */}
              <div className="flex-1 min-w-0 pb-1">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <span className="text-xs font-semibold text-gray-300">{cfg.label}</span>
                    {act.outcome && (
                      <span className="ml-2 text-xs text-gray-500">· {act.outcome.replace('_', ' ')}</span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-xs text-gray-600 whitespace-nowrap">
                      {formatDateTime(act.createdAt)}
                    </span>
                    {onDelete && (
                      <button
                        onClick={() => onDelete(act.id)}
                        className="p-1 text-gray-700 hover:text-red-400 transition-colors"
                        title="Delete activity"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
                <p className="text-sm text-gray-300 mt-0.5">{act.description}</p>
                {act.recordingUrl && (
                  <div className="mt-2 rounded-lg border border-gray-800 bg-gray-900/60 p-2.5 space-y-2">
                    <p className="text-[11px] text-gray-500 flex items-center gap-1"><Mic className="w-3 h-3" /> Call recording{act.recordingName ? ` — ${act.recordingName}` : ''}</p>
                    <audio controls preload="none" src={act.recordingUrl} className="w-full h-9" />
                    {act.transcript ? (
                      <details className="text-xs">
                        <summary className="cursor-pointer text-indigo-300 hover:text-indigo-200">Read the conversation (speech to text)</summary>
                        <p className="mt-1.5 text-gray-300 whitespace-pre-wrap leading-relaxed max-h-60 overflow-auto">{act.transcript}</p>
                        {act.transcriptOriginal && (
                          <details className="mt-2">
                            <summary className="cursor-pointer text-gray-500 hover:text-gray-300">As spoken</summary>
                            <p className="mt-1 text-gray-400 whitespace-pre-wrap leading-relaxed max-h-60 overflow-auto">{act.transcriptOriginal}</p>
                          </details>
                        )}
                      </details>
                    ) : act.transcriptStatus === 'failed' ? (
                      <p className="text-[11px] text-amber-300">The text of this call could not be made — the recording is saved above.</p>
                    ) : null}
                    {act.analysis ? <CallAnalysisCard analysis={act.analysis} /> : act.transcript && onAnalyse ? (
                      <button type="button" onClick={() => onAnalyse(act)} className="text-xs text-indigo-300 hover:text-indigo-200 underline underline-offset-2">Read the customer's mood and interest from this call</button>
                    ) : null}
                  </div>
                )}
                <div className="flex items-center gap-3 mt-1">
                  <span className="text-xs text-gray-600">{act.performedByName}</span>
                  {contextLabel?.(act) && (
                    <span className="text-xs text-gray-500">· {contextLabel(act)}</span>
                  )}
                  {act.followUpDate && (
                    <span className="text-xs text-yellow-400 flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      Follow-up: {formatDateTime(act.followUpDate)}
                    </span>
                  )}
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
