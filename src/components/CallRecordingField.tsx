import { useRef } from 'react'
import { Mic, Upload, Loader2, RotateCcw, X, AlertCircle, CheckCircle2 } from 'lucide-react'
import {
  RECORDING_ACCEPT, checkRecordingFile, uploadRecording, transcribeRecording, toEnglish, analyzeCall,
  type RecordingAttachment,
} from '../lib/callRecording'
import { reloadIfStaleChunk } from '../lib/staleChunk'
import { CallAnalysisCard } from './CallAnalysisCard'

interface Props {
  value: RecordingAttachment | null
  onChange: (v: RecordingAttachment | null) => void
  /** the follow-up cannot be saved without it */
  required?: boolean
}

/**
 * Upload a call recording; it is stored, then converted to English text on the spot. The parent only needs `value`:
 * recordingReady(value) says whether the follow-up may be saved.
 */
export function CallRecordingField({ value, onChange, required }: Props) {
  const fileRef = useRef<HTMLInputElement>(null)

  const transcribe = async (url: string, fileName: string) => {
    onChange({ url, fileName, transcript: '', status: 'transcribing' })
    try {
      const spoken = await transcribeRecording(url)
      if (!spoken.trim()) throw new Error('No speech was found in this recording.')
      const { english, original } = await toEnglish(spoken)
      const base = { url, fileName, transcript: english, ...(original ? { transcriptOriginal: original } : {}) }
      onChange({ ...base, status: 'analysing' })
      try {
        onChange({ ...base, status: 'ready', analysis: await analyzeCall(english) })
      } catch {
        // the text is there; the sentiment reading can be run again later from the timeline
        onChange({ ...base, status: 'ready' })
      }
    } catch (err) {
      if (reloadIfStaleChunk(err)) return
      onChange({ url, fileName, transcript: '', status: 'transcript-failed', error: err instanceof Error ? err.message : 'Speech to text failed' })
    }
  }

  const pick = async (file: File | undefined) => {
    if (!file) return
    const bad = checkRecordingFile(file)
    if (bad) { onChange({ url: '', fileName: file.name, transcript: '', status: 'transcript-failed', error: bad }); return }
    onChange({ url: '', fileName: file.name, transcript: '', status: 'uploading', progress: 0 })
    try {
      const url = await uploadRecording(file, f => onChange({ url: '', fileName: file.name, transcript: '', status: 'uploading', progress: f }))
      await transcribe(url, file.name)
    } catch (err) {
      if (reloadIfStaleChunk(err)) return
      onChange({ url: '', fileName: file.name, transcript: '', status: 'transcript-failed', error: err instanceof Error ? err.message : 'Upload failed' })
    }
  }

  // an upload that never finished: nothing is stored, so the picker is shown again with the reason
  const failedBeforeUpload = !!value && !value.url && value.status === 'transcript-failed'

  return (
    <div>
      <p className="text-xs font-medium text-gray-400 mb-2 flex items-center gap-1.5">
        <Mic className="w-3.5 h-3.5" /> Call recording {required ? <span className="text-red-400">*</span> : <span className="text-gray-600">(optional)</span>}
      </p>
      <input ref={fileRef} type="file" accept={RECORDING_ACCEPT} className="hidden"
        onChange={e => { void pick(e.target.files?.[0]); e.target.value = '' }} />

      {(!value || failedBeforeUpload) && (
        <>
          <button type="button" onClick={() => fileRef.current?.click()}
            className="w-full border border-dashed border-gray-700 hover:border-indigo-500 rounded-xl py-4 flex flex-col items-center gap-1 text-gray-400 hover:text-indigo-300 transition-colors">
            <Upload className="w-5 h-5" />
            <span className="text-sm font-medium">Upload recording</span>
            <span className="text-[11px] text-gray-600">mp3, m4a, wav, ogg, aac, amr — up to 100 MB</span>
          </button>
          {failedBeforeUpload && value?.error && (
            <p className="text-xs text-red-400 mt-1.5 flex items-start gap-1"><AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />{value.error}</p>
          )}
        </>
      )}

      {value && !failedBeforeUpload && (
        <div className="rounded-xl border border-gray-700 bg-gray-800/60 p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-gray-200 truncate" title={value.fileName}>{value.fileName}</p>
            {value.status !== 'uploading' && (
              <button type="button" onClick={() => onChange(null)} title="Remove this recording" className="text-gray-500 hover:text-red-400 p-0.5">
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          {value.status === 'uploading' && (
            <div>
              <div className="h-1.5 bg-gray-700 rounded-full overflow-hidden">
                <div className="h-full bg-indigo-500 transition-all" style={{ width: `${Math.round((value.progress ?? 0) * 100)}%` }} />
              </div>
              <p className="text-[11px] text-gray-500 mt-1">Uploading… {Math.round((value.progress ?? 0) * 100)}%</p>
            </div>
          )}

          {value.url && <audio controls preload="none" src={value.url} className="w-full h-9" />}

          {value.status === 'transcribing' && (
            <p className="text-xs text-indigo-300 flex items-center gap-1.5">
              <Loader2 className="w-3.5 h-3.5 animate-spin" /> Converting speech to text… this takes up to a minute for a long call.
            </p>
          )}
          {value.status === 'analysing' && (
            <p className="text-xs text-indigo-300 flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Reading the customer's mood and interest…</p>
          )}
          {(value.status === 'ready' || value.status === 'analysing') && value.transcript && (
            <div>
              <p className="text-[11px] text-emerald-400 flex items-center gap-1 mb-1"><CheckCircle2 className="w-3.5 h-3.5" /> Speech converted to text</p>
              <div className="max-h-40 overflow-auto rounded-lg bg-gray-900/70 p-2.5 text-xs text-gray-300 whitespace-pre-wrap leading-relaxed">{value.transcript}</div>
            </div>
          )}
          {value.analysis && <CallAnalysisCard analysis={value.analysis} />}
          {value.status === 'transcript-failed' && value.url && (
            <div className="text-xs text-amber-300 flex items-start gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <div>
                <p>The recording is saved, but its text could not be made{value.error ? `: ${value.error}` : ''}.</p>
                <button type="button" onClick={() => void transcribe(value.url, value.fileName)} className="mt-1 inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200">
                  <RotateCcw className="w-3 h-3" /> Try again
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
