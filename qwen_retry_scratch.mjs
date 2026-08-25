import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'fs'
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs'

GlobalWorkerOptions.workerSrc = new URL('./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', 'file:///C:/Users/HP/Desktop/galaxy-crm-live/').href

const QWEN_URL = 'http://100.115.255.46:11434/api/generate'
const MODEL = 'qwen3:8b'

const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-')
const LOG_DIR = `./qwen_retry_logs/${RUN_ID}`
mkdirSync(LOG_DIR, { recursive: true })
const summaryPath = `${LOG_DIR}/summary.log`
function logSummary(line) {
  console.error(line)
  appendFileSync(summaryPath, line + '\n')
}
function logAttempt(chunkIdx, attempt, { prompt, raw, cleaned, error }) {
  const path = `${LOG_DIR}/chunk${chunkIdx}_attempt${attempt}.txt`
  const parts = [
    `=== PROMPT ===\n${prompt}`,
    `=== RAW RESPONSE ===\n${raw ?? '(none)'}`,
    `=== CLEANED (pre-JSON.parse) ===\n${cleaned ?? '(none)'}`,
    `=== RESULT ===\n${error ? 'FAILED: ' + error : 'OK'}`,
  ]
  writeFileSync(path, parts.join('\n\n'))
}

async function readAllPages(pdfPath) {
  const data = new Uint8Array(readFileSync(pdfPath))
  const pdf = await getDocument({ data, disableWorker: true }).promise
  const totalPagesInPdf = pdf.numPages
  const pages = []
  for (let n = 1; n <= totalPagesInPdf; n++) {
    const page = await pdf.getPage(n)
    const content = await page.getTextContent()
    const posItems = content.items
      .filter(it => 'str' in it && 'transform' in it && it.str.trim() !== '')
      .map(it => ({ str: it.str, x: it.transform[4], y: it.transform[5] }))
    const Y_TOLERANCE = 3
    const rows = []
    for (const it of posItems) {
      const row = rows.find(r => Math.abs(r[0].y - it.y) <= Y_TOLERANCE)
      if (row) row.push(it); else rows.push([it])
    }
    rows.sort((a, b) => b[0].y - a[0].y)
    const pageText = rows.map(row => { row.sort((a, b) => a.x - b.x); return row.map(it => it.str).join(' \t ') }).join('\n')
    pages.push({ page: n, text: pageText })
  }
  return { pages, totalPagesInPdf }
}
function isCoverIndexPage(text) { return (text.match(/^[A-Z]\.[ \t]/gm) || []).length >= 4 }
function isRoomAllocationPage(text) { return /\bModule\b/.test(text) && /\bTouch\b/.test(text) && !/\bAmount\b/i.test(text) && !/\bRate\b/i.test(text) }
const CHUNK_CHAR_BUDGET = 3500
const SINGLE_CALL_TOTAL_BUDGET = 9000
// A cell's text can wrap across several physical lines within one logical table
// row (seen live: a product's label/description on their own lines, then its
// price several lines later) — Y-position row-clustering above doesn't merge
// those, since wrapped lines sit at genuinely different Y positions. Cutting
// a chunk boundary between a wrapped label and its own price line is
// unrecoverable: the piece that got only the label can never regain the
// price, and the piece that got only the price has no idea which product it
// belongs to (confirmed live — this produced two garbled phantom rows and a
// null price instead of one correct item). So a cut is only made right after
// a line that itself contains a price-like number — the chunk is allowed to
// grow past CHUNK_CHAR_BUDGET rather than risk splitting mid-row.
const PRICE_LIKE_RE = /\b\d{1,3}(?:,\d{3})+\b/
function splitOversizedPage(p) {
  if (p.text.length <= CHUNK_CHAR_BUDGET) return [p]
  const lines = p.text.split('\n')
  const pieces = []
  let current = [], currentChars = 0
  for (const line of lines) {
    current.push(line)
    currentChars += line.length + 1
    if (currentChars > CHUNK_CHAR_BUDGET && PRICE_LIKE_RE.test(line)) {
      pieces.push({ page: p.page, text: current.join('\n') })
      current = []
      currentChars = 0
    }
  }
  if (current.length) pieces.push({ page: p.page, text: current.join('\n') })
  return pieces
}
function buildChunks(pages) {
  const filtered = pages.filter(p => !isCoverIndexPage(p.text) && !isRoomAllocationPage(p.text))
  const totalChars = filtered.reduce((s, p) => s + p.text.length, 0)
  if (filtered.length && totalChars <= SINGLE_CALL_TOTAL_BUDGET) return [filtered]
  const pieces = filtered.flatMap(splitOversizedPage)
  const chunks = []
  let current = [], currentChars = 0
  for (const p of pieces) {
    if (current.length > 0 && currentChars + p.text.length > CHUNK_CHAR_BUDGET) { chunks.push(current); current = []; currentChars = 0 }
    current.push(p); currentChars += p.text.length
  }
  if (current.length) chunks.push(current)
  return chunks
}
function buildPrompt(chunkText, roomAtStart, pageNumbers, totalPages, chunkIndex, totalChunks) {
  return `You are extracting line items from a customer quotation PDF. This is chunk ${chunkIndex} of ${totalChunks}, covering pages ${pageNumbers.join(', ')} of a ${totalPages}-page document.

The room/area active when this chunk begins (carried forward from the end of the previous chunk, or "unknown" if this is the first chunk) is: "${roomAtStart || 'unknown'}"

SOURCE TEXT (each page marked "=== PAGE n ===", rows below it are columns separated by tabs, top to bottom):
${chunkText}

Return this exact JSON and nothing else:
{"items":[{"page":0,"room":"","category":"Elysia","label":"","description":"","quantity":null,"width":null,"height":null,"length":null,"unitPrice":null,"amount":null,"discount":null,"tax":null,"status":""}],"roomAtEnd":"","statedGrandTotal":null}

Field rules:
- page: the page number this row appeared under.
- room: copy VERBATIM, "" if none stated.
- category: one of exactly "Elysia","Vitrum","Curtain","WiFi/Camera","Other".
- label: copy VERBATIM — never paraphrase.
- description: extra text beyond label, verbatim, "" if none.
- quantity: plain number, null if not stated.
- width/height/length: {"value":<number>,"unit":"<unit>"} or null.
- unitPrice: MUST be null unless quantity is a number greater than 1. If quantity is 1 or null, unitPrice MUST be null — do not put the rate/G.S.P./offer price there.
- amount: the row's final total, exactly as printed.
- discount/tax: plain number or null.
- status: "delivered"/"pending"/"".
- roomAtEnd, statedGrandTotal as described.
- DO NOT emit an item for any of these — they are not products, skip them entirely even though they appear in the source text:
  * Column headers ("Sr", "Images", "Description", "Qty", "G.S.P.", "Rate", "Disc.", "Amount", "Offer", "Discount", etc.)
  * "Terms & Conditions" heading and every numbered clause under it (1., 2., 3., ...)
  * Company letterhead/address/contact lines (e.g. "GALAXY HOME AUTOMATION LLP", "Experience Center", "Regd. Off", "Email:", website, "To", "Date", "Qt.No.")
  * "Subtotal", "Installation Instruction & Setup Charges", "Quote Value", "This is standard Rates..." disclaimer lines
  * Section/category title lines with no price of their own (e.g. a bare "Smart Locks" line)
  A real product row ALWAYS has a numeric price in the rightmost "Amount" column. If a line has no such price, do not emit it as an item.
- CRITICAL: escape every double-quote and backslash inside string values properly, and never include a literal newline or control character inside a JSON string — replace it with a space instead. Output must be a single valid JSON object parseable by JSON.parse, nothing else.`
}
async function callQwen(prompt, numPredict) {
  const res = await fetch(QWEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, prompt, stream: false, think: false, options: { temperature: 0.1, num_predict: numPredict } }),
  })
  if (!res.ok) throw new Error(`Qwen HTTP ${res.status}`)
  const data = await res.json()
  return data.response || ''
}
function cleanJson(raw) {
  let s = raw.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```json|```/g, '').trim()
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start >= 0 && end > start) s = s.slice(start, end + 1)
  // JSON strings must escape control chars (0x00-0x1F); the model sometimes leaves
  // raw newlines/tabs inside string values instead. Strip them to a space — matches
  // the prompt's own instruction ("replace it with a space") that the model didn't follow.
  const CONTROL_CHAR_RE = new RegExp('[\\x00-\\x1F]', 'g')
  s = s.replace(CONTROL_CHAR_RE, ' ')
  return s
}
// The model (Qwen3:8b) doesn't reliably obey the prompt's "skip headers/T&Cs/subtotals"
// instruction — it still emits them as items. Rather than keep fighting that with more
// prompt text, filter known non-product row shapes out deterministically after the fact.
function isJunkItem(it) {
  const label = (it.label || '').trim()
  if (/^\d+[.)]\s/.test(label)) return true // numbered Terms & Conditions clause
  if (/^Terms\s*&\s*Conditions/i.test(label)) return true
  if (/^(Subtotal|Quote Value|Installation Instruction)/i.test(label)) return true
  if (/^This is standard Rates/i.test(label)) return true
  if (/^(Sr\.?|Rate|Images|Description|Qty|G\.S\.P\.|Disc\.?|Amount|Offer|Discount|To|Date)$/i.test(label)) return true
  if (/GALAXY HOME AUTOMATION|Experience Center|Regd\.?\s*O|Email:|www\.galaxyhomeautomation|Qt\.?No/i.test(label)) return true
  return false
}
// Rough proxy for "how many priced rows does this chunk's source text actually contain" —
// count distinct lines with a comma-thousands price-like number (e.g. "46,079"). Used to
// catch the case where the model returns syntactically valid but drastically incomplete
// JSON (e.g. only the subtotal lines, having silently skipped every real product row).
function countPriceBearingLines(text) {
  return text.split('\n').filter(line => /\b\d{1,3}(?:,\d{3})+\b/.test(line)).length
}
async function extractChunkWithRetry(chunkText, roomAtStart, pageNumbers, totalPages, chunkIndex, totalChunks) {
  const prompt = buildPrompt(chunkText, roomAtStart, pageNumbers, totalPages, chunkIndex, totalChunks)
  const minExpectedItems = Math.max(3, Math.ceil(countPriceBearingLines(chunkText) * 0.3))
  let nextPrompt = prompt
  for (let attempt = 1; attempt <= 3; attempt++) {
    let raw, cleaned
    try {
      const t0 = Date.now()
      raw = await callQwen(nextPrompt, 6000)
      cleaned = cleanJson(raw)
      const parsed = JSON.parse(cleaned)
      const items = Array.isArray(parsed.items) ? parsed.items : []
      const keptCount = items.filter(it => it.label && !isJunkItem(it)).length
      if (keptCount < minExpectedItems && attempt < 3) {
        // Valid JSON, but suspiciously few real product rows compared to how many
        // priced lines exist in the source — treat as an incomplete extraction, not a success.
        logSummary(`    attempt ${attempt} incomplete: ${keptCount} kept items, expected at least ${minExpectedItems} (${((Date.now() - t0) / 1000).toFixed(1)}s)`)
        logAttempt(chunkIndex, attempt, { prompt: nextPrompt, raw, cleaned, error: `INCOMPLETE (kept ${keptCount} < expected ${minExpectedItems})` })
        nextPrompt = `${prompt}\n\nIMPORTANT: A previous attempt at this exact extraction only found ${keptCount} product row(s), which is suspiciously few for this much source text — it likely stopped early or skipped rows. Re-read the SOURCE TEXT above carefully from top to bottom and make sure EVERY row with a price in the rightmost "Amount" column produces an item. Do not stop before reaching the end of the source text.`
        continue
      }
      logSummary(`    attempt ${attempt} OK (${((Date.now() - t0) / 1000).toFixed(1)}s)${keptCount < minExpectedItems ? ` [WARNING: still only ${keptCount} kept items after ${attempt} attempts, expected at least ${minExpectedItems} — accepting as best effort]` : ''}`)
      logAttempt(chunkIndex, attempt, { prompt: nextPrompt, raw, cleaned })
      return parsed
    } catch (err) {
      const detail = err.cause ? `${err.message} (cause: ${err.cause.message || err.cause})` : err.message
      logSummary(`    attempt ${attempt} failed: ${detail}`)
      logAttempt(chunkIndex, attempt, { prompt: nextPrompt, raw, cleaned, error: detail })
      if (attempt === 3) throw err
      if (raw === undefined) {
        // callQwen itself threw (network/HTTP error, nothing was generated) — nothing to repair,
        // just retry the original extraction prompt instead of asking the model to "fix" nothing.
        nextPrompt = prompt
        continue
      }
      // Repair pass: we got a real response but it wasn't valid JSON — give the model its own
      // broken output and ask it to fix just the syntax.
      nextPrompt = `The following text was supposed to be a single valid JSON object but fails to parse (error: "${err.message}"). Fix ONLY the JSON syntax issues (unescaped quotes/backslashes, stray control characters, missing commas/colons/brackets) — do not change any data values. Return ONLY the corrected, valid JSON object, nothing else.\n\nBROKEN JSON:\n${cleaned}`
    }
  }
}
async function main() {
  const pdfPath = process.argv[2]
  const targetChunks = process.argv[3].split(',').map(Number) // 1-indexed
  const { pages, totalPagesInPdf } = await readAllPages(pdfPath)
  const chunks = buildChunks(pages)
  logSummary(`Total chunks: ${chunks.length}. Retrying: ${targetChunks.join(',')}`)
  logSummary(`Logs for this run: ${LOG_DIR}`)

  const recovered = []
  const filteredJunk = []
  // Every chunk's results are written to disk immediately after that chunk finishes
  // (not just once at the very end) — a crash or a bad chunk index late in the list
  // must not throw away every chunk that already succeeded before it.
  const flush = () => {
    writeFileSync(process.argv[4], JSON.stringify(recovered, null, 2))
    writeFileSync(`${LOG_DIR}/filtered_junk.json`, JSON.stringify(filteredJunk, null, 2))
  }
  for (const idx of targetChunks) {
    const chunk = chunks[idx - 1]
    if (!chunk) {
      logSummary(`[retry ${idx}] SKIPPED — only ${chunks.length} chunk(s) exist for this document`)
      continue
    }
    const chunkText = chunk.map(p => `=== PAGE ${p.page} ===\n${p.text}`).join('\n\n')
    const pageNumbers = chunk.map(p => p.page)
    logSummary(`[retry ${idx}] pages ${pageNumbers.join(',')} (${chunkText.length} chars)`)
    try {
      const parsed = await extractChunkWithRetry(chunkText, '', pageNumbers, totalPagesInPdf, idx, chunks.length)
      const items = Array.isArray(parsed.items) ? parsed.items : []
      let kept = 0
      for (const it of items) {
        if (!it.label) continue
        const withMeta = { ...it, sourcePage: it.page ?? null, _chunk: idx }
        if (isJunkItem(it)) { filteredJunk.push(withMeta); continue }
        recovered.push(withMeta)
        kept++
      }
      logSummary(`  -> RECOVERED ${items.length} items (${kept} kept, ${items.length - kept} filtered as junk)`)
    } catch (err) {
      logSummary(`  -> STILL FAILED after repair attempts: ${err.message}`)
    }
    flush()
  }
  logSummary(`Recovered ${recovered.length} items total (${filteredJunk.length} junk rows filtered, see ${LOG_DIR}/filtered_junk.json). Written to ${process.argv[4]}`)
}
main().catch(err => { console.error('FATAL:', err); process.exit(1) })
