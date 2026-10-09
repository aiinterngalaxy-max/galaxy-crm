/**
 * Call recordings for lead follow-ups: upload the audio, turn the speech into text, and the rule that says which follow-ups
 * cannot be saved without one.
 */
import { uploadToCloudinary } from './cloudinaryUpload'
import { callClaude } from './ai'
import type { ActivityType, CallAnalysis } from '../types'

/** Phone recordings are large (an hour of m4a is ~60 MB); Cloudinary's free plan takes audio up to 100 MB. */
export const RECORDING_MAX_BYTES = 100 * 1024 * 1024
export const RECORDING_ACCEPT = 'audio/*,.mp3,.m4a,.wav,.ogg,.opus,.aac,.amr,.3gp,.mp4,.wma,.flac'

/**
 * Follow-ups that cannot be saved without a recording. None for now: the recording is optional (9 Oct 2026, the owner), but the
 * rule is kept in one place so it can be switched back on by listing 'call' / 'meeting' here.
 */
const RECORDING_REQUIRED: ActivityType[] = []
export function recordingRequiredFor(type: string): boolean {
  return (RECORDING_REQUIRED as string[]).includes(type)
}

export interface RecordingAttachment {
  url: string
  fileName: string
  /** English text of the call */
  transcript: string
  /** the call as spoken, when it was translated */
  transcriptOriginal?: string
  status: 'uploading' | 'transcribing' | 'analysing' | 'ready' | 'transcript-failed'
  /** the sentiment reading of the call (absent when it could not be made) */
  analysis?: CallAnalysis
  progress?: number
  error?: string
}

/** A recording that is safely uploaded (its text may still have failed: it can be retried later, the follow-up still saves). */
export function recordingReady(a: RecordingAttachment | null | undefined): a is RecordingAttachment {
  return !!a && !!a.url && (a.status === 'ready' || a.status === 'transcript-failed')
}

/** The fields saved on the activity. */
export function recordingFields(a: RecordingAttachment) {
  return {
    recordingUrl: a.url,
    recordingName: a.fileName,
    transcript: a.transcript || null,
    transcriptOriginal: a.transcriptOriginal || null,
    transcriptStatus: a.status === 'ready' ? 'done' : 'failed',
    analysis: a.analysis ?? null,
  }
}

export function checkRecordingFile(file: File): string | null {
  if (file.size > RECORDING_MAX_BYTES) return `${file.name} is ${(file.size / 1024 / 1024).toFixed(0)} MB — the limit is 100 MB.`
  const audio = file.type.startsWith('audio/') || /\.(mp3|m4a|wav|ogg|opus|aac|amr|3gp|mp4|wma|flac)$/i.test(file.name)
  return audio ? null : 'Choose an audio file (mp3, m4a, wav, ogg, aac, amr…).'
}

export function uploadRecording(file: File, onProgress: (fraction: number) => void): Promise<string> {
  return uploadToCloudinary(file, file.name, onProgress, RECORDING_MAX_BYTES).then(r => r.url)
}

/** Speech to text on the server (Whisper). Returns the text as spoken. */
export async function transcribeRecording(audioUrl: string): Promise<string> {
  const { auth } = await import('./firebase')
  const idToken = await auth.currentUser?.getIdToken()
  if (!idToken) throw new Error('You must be signed in')
  const res = await fetch('/api/ai/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken, audioUrl }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.error || `Speech-to-text failed (${res.status})`)
  return String(data.text || '')
}

const INDIC = /[ऀ-෿]/



const SENTIMENTS = ['positive', 'neutral', 'negative', 'mixed']
const INTERESTS = ['high', 'medium', 'low', 'none']
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(x => String(x).trim()).filter(Boolean).slice(0, 6) : [])

/** Reads the AI's JSON answer into a CallAnalysis; tolerates code fences and missing fields. Null when it is not usable. */
export function parseCallAnalysis(raw: string): CallAnalysis | null {
  const start = raw.indexOf('{'), end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let j: Record<string, unknown>
  try { j = JSON.parse(raw.slice(start, end + 1)) } catch { return null }
  const sentiment = String(j.sentiment || '').toLowerCase()
  const interest = String(j.interest || '').toLowerCase()
  if (!SENTIMENTS.includes(sentiment) || !INTERESTS.includes(interest)) return null
  return {
    sentiment: sentiment as CallAnalysis['sentiment'],
    interest: interest as CallAnalysis['interest'],
    tone: String(j.tone || '').trim(),
    summary: String(j.summary || '').trim(),
    positives: list(j.positives), concerns: list(j.concerns), ourMistakes: list(j.ourMistakes), nextSteps: list(j.nextSteps),
  }
}

/**
 * Sentiment reading of a call from what was said (the words — not the pitch of the voice): the customer's mood, how likely they
 * are to go ahead or buy again, what worries them, and anything on Galaxy's side that went wrong.
 */
export async function analyzeCall(transcript: string): Promise<CallAnalysis> {
  const text = transcript.length > 12000 ? transcript.slice(0, 12000) : transcript
  const raw = await callClaude(
    `Below is the transcript of a phone call between a Galaxy Home Automation team member and a customer / lead (speaker labels may be missing). Judge the CUSTOMER from their words and manner.

TRANSCRIPT:
${text}

Return ONLY this JSON, no markdown:
{"sentiment":"positive|neutral|negative|mixed","tone":"a few words on how the customer sounded, e.g. polite but hesitant","interest":"high|medium|low|none","summary":"2 sentences: what the call was about and where it stands","positives":[],"concerns":[],"ourMistakes":[],"nextSteps":[]}

Where:
- interest: how likely the customer is to go ahead now or buy more products / services in future
- positives: signs the customer is happy or interested (max 4, short)
- concerns: what worries or hesitates the customer: price, delay, trust, competitor, family decision (max 4, short)
- ourMistakes: anything Galaxy did wrong or the customer is unhappy about: delay, wrong item, no callback, poor service. Empty list when there is none. Never invent one
- nextSteps: what the team should do next (max 3, short)`,
    'You are a sales-call analyst. Be factual and use only what is in the transcript. Return only a JSON object.',
    1200,
    0,
  )
  const parsed = parseCallAnalysis(raw)
  if (!parsed) throw new Error('The AI answer could not be read')
  return parsed
}

/** The call in English: text already in Latin letters is kept as it is, Hindi (Devanagari) is translated. */
export async function toEnglish(text: string): Promise<{ english: string; original?: string }> {
  if (!INDIC.test(text)) return { english: text }
  const parts: string[] = []
  // translated in pieces so a long call stays within what the AI helper answers in one go
  for (let i = 0; i < text.length; i += 3500) {
    const chunk = text.slice(i, i + 3500)
    const out = await callClaude(
      `Translate this phone-call transcript into plain English. Keep names, numbers and product words as they are. Return only the translation.\n\n${chunk}`,
      'You translate call transcripts faithfully. No commentary.',
      2048,
      0,
    )
    parts.push(out.trim())
  }
  return { english: parts.join(' '), original: text }
}
