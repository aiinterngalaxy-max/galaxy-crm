import { useState, useEffect } from 'react'
import { useParams } from 'react-router-dom'
import { Star, CheckCircle2, AlertTriangle } from 'lucide-react'
import { db, doc, getDoc, updateDoc, serverTimestamp } from '../../lib/firebase'
import { Button } from '../../components/ui/Button'
import { Textarea } from '../../components/ui/Textarea'
import toast from 'react-hot-toast'

type LinkState = 'loading' | 'invalid' | 'ready' | 'submitting' | 'done'

// Public, unauthenticated page opened from a WhatsApp-shared link
// (LeadDetail.tsx's "Share via WhatsApp" button) so a client can rate and
// review their own demo without a Galaxy account. The doc id is the secret
// token; firestore.rules only allows flipping it from unused -> used exactly
// once, so a link that's already been submitted (or never existed) always
// shows the same "no longer valid" state — nothing left for a second visit
// to accidentally overwrite or misuse.
export function DemoFeedbackPage() {
  const { token } = useParams<{ token: string }>()
  const [state, setState] = useState<LinkState>('loading')
  const [leadName, setLeadName] = useState('')
  const [rating, setRating] = useState(0)
  const [feedback, setFeedback] = useState('')

  useEffect(() => {
    if (!token) { setState('invalid'); return }
    getDoc(doc(db, 'demoFeedbackLinks', token))
      .then(snap => {
        if (!snap.exists() || snap.data().used) { setState('invalid'); return }
        setLeadName(snap.data().leadName || '')
        setState('ready')
      })
      .catch(() => setState('invalid'))
  }, [token])

  const submit = async () => {
    if (!token) return
    if (rating < 1) { toast.error('Please pick a star rating'); return }
    setState('submitting')
    try {
      await updateDoc(doc(db, 'demoFeedbackLinks', token), {
        used: true,
        rating,
        feedback: feedback.trim(),
        submittedAt: serverTimestamp(),
      })
      setState('done')
    } catch {
      toast.error('Could not submit feedback — please try again')
      setState('ready')
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center p-4 bg-gray-950">
      <div className="w-full max-w-md rounded-2xl p-8 space-y-5" style={{
        background: 'rgba(255,255,255,0.05)',
        backdropFilter: 'blur(48px) saturate(200%)',
        border: '1px solid rgba(255,255,255,0.10)',
      }}>
        <div className="flex items-center gap-3">
          <img src="/galaxy-logo.png" alt="Galaxy" className="w-10 h-10 object-contain shrink-0" />
          <div>
            <h1 className="text-base font-bold leading-none" style={{ color: '#C9A840' }}>Galaxy</h1>
            <p className="text-xs text-gray-500 mt-0.5">Home Automation CRM</p>
          </div>
        </div>

        {state === 'loading' && (
          <p className="text-sm text-gray-400 text-center py-8">Loading…</p>
        )}

        {state === 'invalid' && (
          <div className="text-center py-6 space-y-2">
            <AlertTriangle className="w-8 h-8 text-amber-400 mx-auto" />
            <p className="text-sm font-medium text-gray-200">This link is no longer valid</p>
            <p className="text-xs text-gray-500">It's either already been used or has expired. Please contact Galaxy Home Automation if you still want to share feedback.</p>
          </div>
        )}

        {(state === 'ready' || state === 'submitting') && (
          <div className="space-y-4">
            <div>
              <h2 className="text-lg font-semibold text-gray-100">How was your demo{leadName ? `, ${leadName}` : ''}?</h2>
              <p className="text-sm text-gray-400 mt-1">Your feedback helps us improve — this takes less than a minute.</p>
            </div>

            <div>
              <p className="text-xs font-medium text-gray-400 mb-2">Your Rating</p>
              <div className="flex gap-1">
                {[1, 2, 3, 4, 5].map(n => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setRating(n)}
                    disabled={state === 'submitting'}
                    className="p-0.5 cursor-pointer"
                  >
                    <Star className={`w-8 h-8 transition-colors ${n <= rating ? 'fill-gold-400 text-gold-400' : 'text-gray-600'}`} />
                  </button>
                ))}
              </div>
            </div>

            <Textarea
              label="Feedback (optional)"
              placeholder="Did you understand the demo? How did you like it? Anything you didn't understand?"
              rows={4}
              value={feedback}
              onChange={e => setFeedback(e.target.value)}
              disabled={state === 'submitting'}
            />

            <Button className="w-full justify-center" loading={state === 'submitting'} onClick={submit}>
              Submit Feedback
            </Button>
          </div>
        )}

        {state === 'done' && (
          <div className="text-center py-6 space-y-2">
            <CheckCircle2 className="w-8 h-8 text-green-400 mx-auto" />
            <p className="text-sm font-medium text-gray-200">Thank you for your feedback!</p>
            <p className="text-xs text-gray-500">Galaxy Home Automation appreciates you taking the time.</p>
          </div>
        )}
      </div>
    </div>
  )
}
