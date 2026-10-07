/**
 * Call transcripts are shown in English in the CRM whatever language the call
 * was in. A line with any Devanagari / other Indic script (U+0900–U+0DFF) is
 * not English yet; Hinglish typed in Latin letters is left as-is.
 *
 * Same rule as voice-server/report.py (needs_translation) and
 * api/vapi/[action].ts (INDIC_SCRIPT), which translate at save time; the
 * Employees page uses this to spot older calls still holding the Hindi as
 * spoken and asks /api/vapi/translate-transcript to fix them once.
 */
const INDIC_SCRIPT = /[\u0900-\u0DFF]/

export function needsEnglishTranslation(transcript: string | null | undefined): boolean {
  return INDIC_SCRIPT.test(transcript || '')
}
