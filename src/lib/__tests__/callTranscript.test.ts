import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'
import { needsEnglishTranslation } from '../callTranscript'

describe('needsEnglishTranslation', () => {
  it('flags a call held in Hindi (the Sep 27 Dheeraj call that showed up in Hindi in the CRM)', () => {
    const transcript = [
      'Karishma: नमस्ते Dheeraj जी, Galaxy Home Automation से Karishma बोल रही हूँ, आज के site update के लिए। Hindi में बात करें या English में?',
      'Dheeraj: अब अब प्रतिकृति',
      'Karishma: आज कितनी sites पर काम किया, बताइए?',
    ].join('\n')
    expect(needsEnglishTranslation(transcript)).toBe(true)
  })

  it('flags a transcript where only one line is still Hindi', () => {
    expect(needsEnglishTranslation('Karishma: How many sites today?\nDheeraj: तीन sites')).toBe(true)
  })

  it('leaves English and Latin-letter Hinglish alone', () => {
    expect(needsEnglishTranslation('Karishma: How many sites today?\nRahul: aaj 3 sites pe kaam kiya')).toBe(false)
  })

  it('handles empty / missing transcripts', () => {
    expect(needsEnglishTranslation('')).toBe(false)
    expect(needsEnglishTranslation(undefined)).toBe(false)
    expect(needsEnglishTranslation(null)).toBe(false)
  })
})

// The same "is this English yet" rule lives in three places that can't share
// code (the CRM, the Vercel function — no local imports there — and the Python
// voice server). If one drifts, Hindi transcripts slip through to the CRM.
describe('English-transcript rule stays in sync', () => {
  const root = resolve(__dirname, '../../..')
  const range = String.raw`\u0900-\u0DFF`
  it.each([
    ['src/lib/callTranscript.ts'],
    ['api/vapi/[action].ts'],
    ['voice-server/report.py'],
  ])('%s checks the U+0900–U+0DFF script range', file => {
    expect(readFileSync(resolve(root, file), 'utf8')).toContain(range)
  })

  it('every voice-server save path stores the English transcript', () => {
    const main = readFileSync(resolve(root, 'voice-server/main.py'), 'utf8')
    expect(main.match(/\*\*await english_transcript\(res\.transcript, name\)/g)?.length).toBe(2)
    expect(main).not.toMatch(/^\s+transcript=transcript_text\(/m)
  })

  it('the Vapi webhook saves the translated transcript', () => {
    const api = readFileSync(resolve(root, 'api/vapi/[action].ts'), 'utf8')
    expect(api).toContain('transcript: englishTranscript,')
    expect(api).toContain("case 'translate-transcript'")
  })

  it('the Employees page never shows the Hindi original, only the English transcript', () => {
    const page = readFileSync(resolve(root, 'src/modules/projects/EmployeesPage.tsx'), 'utf8')
    expect(page).not.toMatch(/\{\s*(call\.|c\.)?transcriptOriginal\s*\}/)
    expect(page).not.toMatch(/original=\{/)
    expect(page).not.toContain('As spoken')
  })
})
