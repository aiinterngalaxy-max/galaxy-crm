/**
 * Call recordings for lead follow-ups: upload the audio, turn the speech into text, and the rule that says which follow-ups
 * cannot be saved without one.
 */
import { uploadToCloudinary } from './cloudinaryUpload'
import { callClaude } from './ai'
import type { ActivityType } from '../types'

/** Phone recordings are large (an hour of m4a is ~60 MB); Cloudinary's free plan takes audio up to 100 MB. */
export const RECORDING_MAX_BYTES = 100 * 1024 * 1024
export const RECORDING_ACCEPT = 'audio/*,.mp3,.m4a,.wav,.ogg,.opus,.aac,.amr,.3gp,.mp4,.wma,.flac'

/** Follow-ups that happen by voice: saving one needs the recording. A written note, e-mail or WhatsApp does not. */
const RECORDING_REQUIRED: ActivityType[] = ['call', 'meeting']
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
  status: 'uploading' | 'transcribing' | 'ready' | 'transcript-failed'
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
