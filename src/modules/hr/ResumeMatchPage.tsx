import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  ArrowLeft, Upload, FileText, Sparkles, CheckCircle2, AlertCircle, MinusCircle, XCircle, RotateCcw, Check, Download,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { reloadIfStaleChunk } from '../../lib/staleChunk'
import { Button } from '../../components/ui/Button'
import { callClaude } from '../../lib/ai'
import { extractRawText } from '../../lib/documentExtraction'
import { downloadResumeScorePdf } from './downloadResumeScore'
import type { HireRecommendation, ScoreBreakdown } from '../../types'

interface ScoreResult {
  candidateName?: string
  jobTitle?: string
  score: number
  breakdown: ScoreBreakdown
  breakdownReasoning?: { skills: string; experience: string; education: string }
  strengths: string[]
  gaps: string[]
  summary: string
  recommendation: HireRecommendation
}

const REC: Record<HireRecommendation, { label: string; verdict: string; color: string; bg: string; icon: React.ReactNode }> = {
  strong_yes: { label: 'Strong Hire', verdict: 'Yes — hire this candidate', color: 'text-green-400', bg: 'bg-green-900/30 border-green-800/50', icon: <CheckCircle2 className="w-5 h-5" /> },
  yes: { label: 'Hire', verdict: 'Yes — a good fit', color: 'text-emerald-400', bg: 'bg-emerald-900/30 border-emerald-800/50', icon: <CheckCircle2 className="w-5 h-5" /> },
  maybe: { label: 'Maybe', verdict: 'Maybe — interview to decide', color: 'text-yellow-400', bg: 'bg-yellow-900/30 border-yellow-800/50', icon: <MinusCircle className="w-5 h-5" /> },
  no: { label: 'Do Not Hire', verdict: 'No — not a fit for this role', color: 'text-red-400', bg: 'bg-red-900/30 border-red-800/50', icon: <XCircle className="w-5 h-5" /> },
}

const MAX_CHARS = 20000
const trim = (t: string) => (t.length > MAX_CHARS ? t.slice(0, MAX_CHARS) + '\n[...truncated...]' : t)

function ScoreCircle({ score }: { score: number }) {
  const radius = 44
  const circumference = 2 * Math.PI * radius
  const offset = circumference - (score / 100) * circumference
  const color = score >= 75 ? '#4ade80' : score >= 50 ? '#facc15' : score >= 30 ? '#fb923c' : '#f87171'
  return (
    <div className="flex flex-col items-center gap-1">
      <svg width="120" height="120" viewBox="0 0 110 110">
        <circle cx="55" cy="55" r={radius} fill="none" stroke="#1f2937" strokeWidth="8" />
        <circle cx="55" cy="55" r={radius} fill="none" stroke={color} strokeWidth="8" strokeLinecap="round"
          strokeDasharray={circumference} strokeDashoffset={offset} transform="rotate(-90 55 55)" />
        <text x="55" y="58" textAnchor="middle" fill={color} fontSize="22" fontWeight="bold">{score}</text>
        <text x="55" y="72" textAnchor="middle" fill="#6b7280" fontSize="10">/100</text>
      </svg>
      <p className="text-xs text-gray-500 font-medium">Overall Score</p>
    </div>
  )
}

function Bar({ label, value, why }: { label: string; value: number; why?: string }) {
  const color = value >= 75 ? 'bg-green-500' : value >= 50 ? 'bg-yellow-500' : value >= 30 ? 'bg-orange-500' : 'bg-red-500'
  return (
    <div>
      <div className="flex justify-between text-xs mb-1">
        <span className="text-gray-400">{label}</span>
        <span className="text-gray-300 font-medium">{value}/100</span>
      </div>
      <div className="h-2 bg-gray-800 rounded-full overflow-hidden">
        <div className={`h-full rounded-full ${color}`} style={{ width: `${value}%` }} />
      </div>
      {why && <p className="text-[11px] text-gray-500 mt-1 leading-snug">{why}</p>}
    </div>
  )
}

interface UploadBoxProps {
  title: string
  hint: string
  fileName: string
  text: string
  reading: boolean
  onFile: (f: File) => void
  onText: (t: string) => void
  disabled?: boolean
}

function UploadBox({ title, hint, fileName, text, reading, onFile, onText, disabled }: UploadBoxProps) {
  const ref = useRef<HTMLInputElement>(null)
  const [paste, setPaste] = useState(false)
  return (
    <div className={`glass-card p-5 space-y-3 ${disabled ? 'opacity-50 pointer-events-none' : ''}`}>
      <div className="flex items-center gap-2">
        {text ? <Check className="w-4 h-4 text-green-400" /> : <FileText className="w-4 h-4 text-gold-400" />}
        <h3 className="font-semibold text-gray-100 text-sm">{title}</h3>
      </div>
      <input
        ref={ref}
        type="file"
        accept=".pdf,.doc,.docx,.txt,image/*"
        className="hidden"
        onChange={e => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = '' }}
      />
      {text && !paste ? (
        <div className="space-y-2">
          <p className="text-xs text-green-400">{fileName ? `${fileName} — ` : ''}{text.length.toLocaleString()} characters read</p>
          <p className="text-xs text-gray-500 line-clamp-3 whitespace-pre-line">{text.slice(0, 300)}</p>
          <div className="flex gap-3 text-xs">
            <button onClick={() => ref.current?.click()} className="text-gold-400 hover:text-gold-300">Replace file</button>
            <button onClick={() => setPaste(true)} className="text-gray-400 hover:text-gray-200">Edit text</button>
          </div>
        </div>
      ) : (
        <>
          {!paste && (
            <button
              onClick={() => ref.current?.click()}
              disabled={reading}
              className="w-full border border-dashed border-gray-700 hover:border-gold-400/60 rounded-xl py-8 flex flex-col items-center gap-2 text-gray-400 hover:text-gold-300 transition-colors"
            >
              <Upload className="w-6 h-6" />
              <span className="text-sm font-medium">{reading ? 'Reading file…' : 'Click to upload'}</span>
              <span className="text-xs text-gray-600">{hint}</span>
            </button>
          )}
          {paste ? (
            <textarea
              className="w-full h-44 bg-gray-900/80 border border-gray-700 rounded-xl p-3 text-sm text-gray-200 resize-y focus:outline-none focus:border-gold-400/50"
              placeholder="Paste the text here…"
              value={text}
              onChange={e => onText(e.target.value)}
            />
          ) : (
            <button onClick={() => setPaste(true)} className="text-xs text-gray-500 hover:text-gray-300">or paste the text instead</button>
          )}
          {paste && (
            <button onClick={() => setPaste(false)} className="text-xs text-gold-400 hover:text-gold-300">Done editing</button>
          )}
        </>
      )}
    </div>
  )
}

export function ResumeMatchPage() {
  const navigate = useNavigate()
  const [jdText, setJdText] = useState('')
  const [jdName, setJdName] = useState('')
  const [resumeText, setResumeText] = useState('')
  const [resumeName, setResumeName] = useState('')
  const [readingJD, setReadingJD] = useState(false)
  const [readingResume, setReadingResume] = useState(false)
  const [scoring, setScoring] = useState(false)
  const [result, setResult] = useState<ScoreResult | null>(null)
  const [showJD, setShowJD] = useState(false)
  const [downloading, setDownloading] = useState(false)

  async function readFile(f: File, kind: 'jd' | 'resume') {
    const set = kind === 'jd' ? setReadingJD : setReadingResume
    set(true)
    const id = `read-${kind}`
    toast.loading(`Reading ${f.name}…`, { id })
    try {
      const text = (await extractRawText(f, f.type, f.name)).trim()
      if (!text) {
        toast.error('No readable text found in that file — paste the text instead', { id })
        return
      }
      if (kind === 'jd') { setJdText(text); setJdName(f.name) } else { setResumeText(text); setResumeName(f.name) }
      setResult(null)
      toast.success('File read', { id })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not read that file', { id })
    } finally {
      set(false)
    }
  }

  async function score() {
    setScoring(true)
    setResult(null)
    try {
      const prompt = `Score this resume against the following job description. Respond ONLY with a valid JSON object — no markdown, no explanation, no code fences.

JOB DESCRIPTION:
${trim(jdText)}

RESUME:
${trim(resumeText)}

Return this exact JSON:
{"candidateName":"","jobTitle":"","score":0,"breakdown":{"skills":0,"experience":0,"education":0},"breakdownReasoning":{"skills":"","experience":"","education":""},"strengths":[],"gaps":[],"summary":"","recommendation":"no"}

Where:
- candidateName: the candidate's full name as written on the resume ("" if not found)
- jobTitle: the job title / position this job description is for ("" if not found)
- score: 0-100 overall fit score
- breakdown.skills / experience / education: 0-100 how well each matches the JD requirements
- breakdownReasoning.*: 1 sentence explaining exactly why that score was given (mention specific matched/missing items)
- strengths: array of 2-4 specific strengths from the resume
- gaps: array of 1-3 specific gaps or missing requirements
- summary: 1-2 sentence overall evaluation
- recommendation: "strong_yes" | "yes" | "maybe" | "no"`
      const raw = await callClaude(prompt, 'You are an expert recruiter. Evaluate resumes objectively against the job description. Return ONLY a JSON object with no surrounding text or markdown.', 1200)
      const parsed: ScoreResult = JSON.parse(raw.replace(/```json|```/g, '').trim())
      setResult(parsed)
    } catch (err) {
      toast.error(err instanceof SyntaxError ? 'Could not read the AI answer — please try again' : err instanceof Error ? err.message : 'Scoring failed')
    } finally {
      setScoring(false)
    }
  }

  function reset(keepJD: boolean) {
    setResumeText(''); setResumeName(''); setResult(null)
    if (!keepJD) { setJdText(''); setJdName('') }
  }

  const stripExt = (n: string) => n.replace(/\.[^.]+$/, '')
  const candidate = (result?.candidateName || '').trim() || stripExt(resumeName) || 'Candidate'
  const jobTitle = (result?.jobTitle || '').trim() || stripExt(jdName) || 'Job description'

  async function downloadPdf() {
    if (!result) return
    setDownloading(true)
    try {
      await downloadResumeScorePdf({
        ...result, candidateName: candidate, jobTitle, jdFileName: jdName, resumeFileName: resumeName, jdText,
      })
    } catch (err) {
      if (reloadIfStaleChunk(err)) { toast('The CRM was updated — reloading…'); return }
      toast.error('Could not create the PDF — please try again')
    } finally {
      setDownloading(false)
    }
  }

  const rec = result ? REC[result.recommendation] ?? REC.maybe : null

  return (
    <div className="space-y-6 max-w-3xl mx-auto">
      <div className="flex items-center gap-4">
        <button onClick={() => navigate('/hr')} className="text-gray-400 hover:text-gray-200 transition-colors">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div>
          <h1 className="page-title">Check Resume Score</h1>
          <p className="text-sm text-gray-500 mt-0.5">Upload your own JD, then a resume — get the score and a hire / no-hire verdict</p>
        </div>
      </div>

      <UploadBox
        title="Step 1 — Upload your JD"
        hint="PDF, Word, .txt or image"
        fileName={jdName}
        text={jdText}
        reading={readingJD}
        onFile={f => readFile(f, 'jd')}
        onText={t => { setJdText(t); setResult(null) }}
      />

      <UploadBox
        title="Step 2 — Upload the resume"
        hint={jdText ? 'PDF, Word, .txt or image' : 'Upload the JD first'}
        fileName={resumeName}
        text={resumeText}
        reading={readingResume}
        onFile={f => readFile(f, 'resume')}
        onText={t => { setResumeText(t); setResult(null) }}
        disabled={!jdText.trim()}
      />

      {!result && (
        <Button
          onClick={score}
          loading={scoring}
          disabled={!jdText.trim() || !resumeText.trim()}
          icon={<Sparkles className="w-4 h-4" />}
          className="w-full justify-center"
        >
          {scoring ? 'Analysing resume…' : 'Get Score'}
        </Button>
      )}

      {result && rec && (
        <div className="glass-card p-5 space-y-5">
          <div className="rounded-xl bg-gray-900/60 border border-gray-800 p-4 space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <p className="text-[11px] uppercase tracking-wide text-gray-500">Candidate</p>
                <p className="text-base font-semibold text-gray-100">{candidate}</p>
                {resumeName && <p className="text-[11px] text-gray-500 truncate">Resume: {resumeName}</p>}
              </div>
              <div>
                <p className="text-[11px] uppercase tracking-wide text-gray-500">Job description</p>
                <p className="text-base font-semibold text-gray-100">{jobTitle}</p>
                {jdName && <p className="text-[11px] text-gray-500 truncate">JD file: {jdName}</p>}
              </div>
            </div>
            <button onClick={() => setShowJD(v => !v)} className="text-xs text-gold-400 hover:text-gold-300">
              {showJD ? 'Hide' : 'View'} the JD you uploaded
            </button>
            {showJD && (
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-xs text-gray-400 bg-gray-950/60 rounded-lg p-3">{jdText}</pre>
            )}
          </div>

          <div className="flex flex-col sm:flex-row items-center gap-6">
            <ScoreCircle score={result.score} />
            <div className="flex-1 space-y-3 w-full">
              <div className={`inline-flex items-center gap-2 px-3 py-2 rounded-lg border font-semibold ${rec.color} ${rec.bg}`}>
                {rec.icon}
                <span>{rec.label}</span>
                <span className="text-xs font-normal opacity-80">· {rec.verdict}</span>
              </div>
              <p className="text-sm text-gray-300 leading-relaxed">{result.summary}</p>
            </div>
          </div>

          <div className="space-y-3">
            <Bar label="Skills Match" value={result.breakdown.skills} why={result.breakdownReasoning?.skills} />
            <Bar label="Experience Match" value={result.breakdown.experience} why={result.breakdownReasoning?.experience} />
            <Bar label="Education Match" value={result.breakdown.education} why={result.breakdownReasoning?.education} />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="rounded-xl bg-green-900/20 border border-green-800/30 p-4">
              <div className="flex items-center gap-2 mb-2">
                <CheckCircle2 className="w-4 h-4 text-green-400" />
                <p className="text-xs font-semibold text-green-400">Strengths</p>
              </div>
              <ul className="space-y-1.5">
                {result.strengths.map((s, i) => <li key={i} className="text-xs text-gray-300">• {s}</li>)}
              </ul>
            </div>
            <div className="rounded-xl bg-red-900/20 border border-red-800/30 p-4">
              <div className="flex items-center gap-2 mb-2">
                <AlertCircle className="w-4 h-4 text-red-400" />
                <p className="text-xs font-semibold text-red-400">Gaps</p>
              </div>
              {result.gaps.length === 0
                ? <p className="text-xs text-gray-500 italic">No significant gaps found</p>
                : <ul className="space-y-1.5">{result.gaps.map((g, i) => <li key={i} className="text-xs text-gray-300">• {g}</li>)}</ul>}
            </div>
          </div>

          <div className="flex flex-wrap justify-end gap-3">
            <Button onClick={downloadPdf} loading={downloading} icon={<Download className="w-4 h-4" />}>Download PDF</Button>
            <Button variant="secondary" onClick={() => reset(true)} icon={<RotateCcw className="w-4 h-4" />}>Check another resume (same JD)</Button>
            <Button variant="ghost" onClick={() => reset(false)}>Start over with a new JD</Button>
          </div>
        </div>
      )}
    </div>
  )
}
