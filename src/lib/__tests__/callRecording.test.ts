import { describe, it, expect, vi, afterEach } from 'vitest'
import { recordingRequiredFor, recordingReady, recordingFields, checkRecordingFile, toEnglish, type RecordingAttachment } from '../callRecording'
import transcribe from '../../../api/ai/transcribe'

// 9 Oct 2026: a follow-up that is a call or a meeting cannot be saved without its recording; the recording is turned into text.
describe('which follow-ups need a recording', () => {
  it('calls and meetings do, written notes / e-mail / WhatsApp do not', () => {
    expect(recordingRequiredFor('call')).toBe(true)
    expect(recordingRequiredFor('meeting')).toBe(true)
    for (const t of ['note', 'email', 'whatsapp', 'follow_up', 'status_change']) expect(recordingRequiredFor(t)).toBe(false)
  })

  const att = (status: RecordingAttachment['status'], url = 'https://res.cloudinary.com/x/video/upload/a.mp3'): RecordingAttachment => ({ url, fileName: 'a.mp3', transcript: 'hello', status })
  it('can be saved only once the recording is uploaded', () => {
    expect(recordingReady(null)).toBe(false)
    expect(recordingReady(att('uploading', ''))).toBe(false)
    expect(recordingReady(att('transcribing'))).toBe(false)
    expect(recordingReady(att('ready'))).toBe(true)
    // the text failing does not lose the call: the recording is stored and the follow-up saves
    expect(recordingReady(att('transcript-failed'))).toBe(true)
    expect(recordingReady(att('transcript-failed', ''))).toBe(false)
  })

  it('saves the recording and its text on the activity', () => {
    expect(recordingFields({ ...att('ready'), transcriptOriginal: 'नमस्ते' })).toEqual({
      recordingUrl: 'https://res.cloudinary.com/x/video/upload/a.mp3', recordingName: 'a.mp3', transcript: 'hello', transcriptOriginal: 'नमस्ते', transcriptStatus: 'done', analysis: null,
    })
    expect(recordingFields(att('transcript-failed')).transcriptStatus).toBe('failed')
  })

  it('accepts audio files only, up to 100 MB', () => {
    const f = (name: string, type: string, size = 1000) => ({ name, type, size }) as File
    expect(checkRecordingFile(f('call.m4a', 'audio/mp4'))).toBeNull()
    expect(checkRecordingFile(f('call.amr', ''))).toBeNull()
    expect(checkRecordingFile(f('quote.pdf', 'application/pdf'))).toMatch(/audio file/)
    expect(checkRecordingFile(f('big.mp3', 'audio/mpeg', 101 * 1024 * 1024))).toMatch(/100 MB/)
  })

  it('keeps English as it is (no translation call)', async () => {
    expect(await toEnglish('He wants the quotation by Friday.')).toEqual({ english: 'He wants the quotation by Friday.' })
  })
})

describe('/api/ai/transcribe', () => {
  afterEach(() => vi.unstubAllGlobals())
  const res = () => { const r = { code: 0, body: undefined as unknown, status(n: number) { r.code = n; return r }, json(b: unknown) { r.body = b } }; return r }
  const url = 'https://res.cloudinary.com/tjez7kaf/video/upload/v1/galaxy-quotes/call.m4a'

  it('turns away a caller who is not signed in, and audio from anywhere but the CRM\'s own storage', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 400 })))
    const a = res(); await transcribe({ method: 'POST', body: { idToken: 'bad', audioUrl: url } }, a)
    expect(a.code).toBe(403)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ users: [{}] }))))
    const b = res(); await transcribe({ method: 'POST', body: { idToken: 'ok', audioUrl: 'https://evil.example.com/a.mp3' } }, b)
    expect(b.code).toBe(400)
  })

  it('fetches the compact mp3 of the recording, sends it to Whisper and returns the text', async () => {
    process.env.GROQ_API_KEY = 'test-key'
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (u: string) => {
      calls.push(String(u))
      if (String(u).includes('identitytoolkit')) return new Response(JSON.stringify({ users: [{}] }))
      if (String(u).includes('res.cloudinary.com')) return new Response(new Uint8Array(2000), { headers: { 'content-length': '2000' } })
      if (String(u).includes('api.groq.com')) return new Response(JSON.stringify({ text: ' Sir, I will send the quotation today. ' }))
      return new Response('', { status: 404 })
    }))
    const r = res(); await transcribe({ method: 'POST', body: { idToken: 'ok', audioUrl: url } }, r)
    expect(r.code).toBe(200)
    expect(r.body).toEqual({ text: 'Sir, I will send the quotation today.' })
    expect(calls.some(c => c.includes('/video/upload/f_mp3,br_32k/') && c.endsWith('.mp3'))).toBe(true)
  })
})

import { parseCallAnalysis } from '../callRecording'

describe('the sentiment reading of a call', () => {
  const good = '{"sentiment":"mixed","tone":"polite but hesitant","interest":"medium","summary":"Wants a quote.","positives":["likes the touch panels"],"concerns":["price"],"ourMistakes":["quote came 3 days late"],"nextSteps":["send revised quote"]}'
  it('reads the AI answer, even inside code fences', () => {
    const a = parseCallAnalysis('```json\n' + good + '\n```')!
    expect(a.sentiment).toBe('mixed')
    expect(a.interest).toBe('medium')
    expect(a.ourMistakes).toEqual(['quote came 3 days late'])
    expect(a.nextSteps).toEqual(['send revised quote'])
  })
  it('keeps the lists empty when the call has no mistakes, and rejects an unusable answer', () => {
    expect(parseCallAnalysis(good.replace('["quote came 3 days late"]', '[]'))!.ourMistakes).toEqual([])
    expect(parseCallAnalysis('sorry, I cannot')).toBeNull()
    expect(parseCallAnalysis('{"sentiment":"angry","interest":"high"}')).toBeNull()
  })
  it('is saved on the activity with the recording', () => {
    const a = parseCallAnalysis(good)!
    expect(recordingFields({ url: 'https://res.cloudinary.com/x/a.mp3', fileName: 'a.mp3', transcript: 'hi', status: 'ready', analysis: a }).analysis).toEqual(a)
    expect(recordingFields({ url: 'https://res.cloudinary.com/x/a.mp3', fileName: 'a.mp3', transcript: 'hi', status: 'ready' }).analysis).toBeNull()
  })
  it('does not let a follow-up save while the reading is still running', () => {
    expect(recordingReady({ url: 'u', fileName: 'a', transcript: 'hi', status: 'analysing' })).toBe(false)
  })
})
