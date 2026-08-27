/**
 * Full-document quotation PDF extraction — the "fetch" stage for Project
 * Materials' PDF order upload (src/modules/projects/ProjectMaterials.tsx).
 *
 * A quotation can run many pages, and a single AI call over the whole thing
 * is unreliable both ways: too much input text risks losing rows the model
 * never really "read," and a single giant JSON response risks getting cut
 * off mid-array by the output token cap, which corrupts the entire result.
 * So this reads every page, then — before any AI call — deterministically
 * drops pages that are pure noise for line-item extraction (a lettered
 * cover/index table, or a price-less room-allocation matrix that just
 * restates panels already priced elsewhere; see isCoverIndexPage /
 * isRoomAllocationPage), groups the rest into text-sized chunks (splitting
 * a single oversized page into several row-safe pieces first, so one dense
 * product table can't alone force an oversized AI call), and calls the AI
 * once per chunk, strictly one at a time — carrying the "current room"
 * forward from the end of one chunk into the start of the next, since a
 * room heading doesn't necessarily repeat on every page, and because
 * concurrent chunks were found to collide on Groq's shared rate limit and
 * drop real pages far more often than sequential calls ever did.
 *
 * Every numeric/text field is null/'' rather than 0/guessed when the PDF
 * doesn't state it — callers must render that as "not found," never treat
 * it as a real zero. A deterministic (non-AI) validation pass then checks
 * qty×rate against the stated amount, confirms every page was actually
 * read, and cross-checks a stated grand total against the line-item sum.
 */
import { callClaude } from './ai'

export interface Dimension { value: number; unit: string }

export type QuotationCategory = 'Elysia' | 'Vitrum' | 'Curtain' | 'WiFi/Camera' | 'Other'

export interface QuotationItem {
  id: string
  room: string                      // '' if no room/area was ever stated
  category: QuotationCategory
  label: string                     // verbatim item code/model + name/description
  description: string               // verbatim extra notes, '' if none
  quantity: number | null
  width: Dimension | null
  height: Dimension | null
  length: Dimension | null
  unitPrice: number | null
  amount: number | null
  discount: number | null
  tax: number | null
  status: 'delivered' | 'pending' | ''
  sourcePage: number | null
}

export interface ValidationIssue {
  itemId: string                    // '' for document-level issues
  kind: 'amount_mismatch' | 'missing_pages' | 'grand_total_mismatch' | 'missing_quantity' | 'chunk_failed' | 'possible_fabrication'
  message: string
}

export interface QuotationExtractionResult {
  items: QuotationItem[]
  totalPagesInPdf: number
  pagesProcessed: number[]
  issues: ValidationIssue[]
  statedGrandTotal: number | null
}

function uid(): string {
  return Math.random().toString(36).slice(2, 10)
}

function cleanJsonReply(raw: string): string {
  let s = raw.replace(/```json|```/g, '').trim()
  // The model occasionally wraps the JSON in a stray sentence despite being told not
  // to ("Here is the JSON: {...}") — slice to the outermost braces so that doesn't
  // fail parsing outright.
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start >= 0 && end > start) s = s.slice(start, end + 1)
  // JSON strings must escape control chars (0x00-0x1F); a raw newline/tab left inside
  // a string value by the model breaks JSON.parse even though the rest of the reply
  // is otherwise well-formed. Strip them to a space rather than fail the whole chunk.
  // eslint-disable-next-line no-control-regex -- matching control chars is the point here, not a mistake
  s = s.replace(new RegExp('[\\x00-\\x1F]', 'g'), ' ')
  return s
}

// mm/in/cm/m → ft, for the one place a computed feet-equivalent is actually
// needed (curtain motor-count math) — never overwrites the original
// value/unit, which stays exactly as printed on the QuotationItem itself.
export function dimensionToFeet(d: Dimension | null): number | null {
  if (!d || typeof d.value !== 'number' || !isFinite(d.value)) return null
  const unit = d.unit.trim().toLowerCase()
  if (unit === 'ft' || unit === 'feet' || unit === "'") return d.value
  if (unit === 'in' || unit === 'inch' || unit === 'inches' || unit === '"') return d.value / 12
  if (unit === 'mm') return d.value / 304.8
  if (unit === 'cm') return d.value / 30.48
  if (unit === 'm' || unit === 'meter' || unit === 'meters' || unit === 'mtr') return d.value * 3.28084
  return null // unrecognized unit — don't guess a conversion
}

// ─── Stage 1: read every page, row-clustered ────────────────────────────────────

interface PageText { page: number; text: string }

async function readAllPages(file: File): Promise<{ pages: PageText[]; totalPagesInPdf: number }> {
  const pdfjsLib = await import('pdfjs-dist')
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.mjs', import.meta.url).href

  const buf = await file.arrayBuffer()
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise
  const totalPagesInPdf = pdf.numPages

  const pages: PageText[] = []
  for (let n = 1; n <= totalPagesInPdf; n++) {
    try {
      const page = await pdf.getPage(n)
      const content = await page.getTextContent()

      // pdfjs emits text items in content-stream order, not reading order —
      // clustering by y-position into rows, then sorting each row
      // left-to-right by x, rebuilds real table rows before the AI ever
      // sees the text (otherwise a wrapped row can scramble which price/qty
      // belongs to which item).
      type Pos = { str: string; x: number; y: number }
      const posItems: Pos[] = content.items
        .filter((it): it is typeof it & { str: string; transform: number[] } => 'str' in it && 'transform' in it && it.str.trim() !== '')
        .map(it => ({ str: it.str, x: it.transform[4], y: it.transform[5] }))

      const Y_TOLERANCE = 3
      const rows: Pos[][] = []
      for (const it of posItems) {
        const row = rows.find(r => Math.abs(r[0].y - it.y) <= Y_TOLERANCE)
        if (row) row.push(it)
        else rows.push([it])
      }
      rows.sort((a, b) => b[0].y - a[0].y)

      const PRICE_LIKE_FOR_LETTERHEAD = /\b\d{1,3}(?:,\d{3})+\b/
      // Company letterhead/contact/address block — repeats at the top of
      // EVERY page of this vendor's own document templates, worded slightly
      // differently page to page (the address wraps differently, and the
      // quote number/date change per document) — so matched by pattern here
      // rather than requiring an exact string. Gated on "never contains a
      // price-like number" so this can never, even in theory, discard a real
      // priced row (confirmed live: without this, the company name, address,
      // email, website, and every Terms & Conditions line each got imported
      // as their own fake product with no real qty/rate/amount).
      const LETTERHEAD_PATTERNS = [
        /galaxy home automation llp/i,
        /experience center\s*:/i,
        /regd\.?\s*off\.?\s*:/i,
        /galaxy\.homeauto\.llp@gmail\.com/i,
        /galaxy\.homeauto@gmail\.com/i,
        /www\.galaxyhomeautomation\.com/i,
        /^to\b/i,
        /^qt\.?\s*no\.?/i,
        /^quot\.?\s*no\.?/i,
        /^date\s*:/i,
        /^site\b/i,
        /^prepare(d)?\s+by\s*:?/i,
        /^m\.\s*\d/i,
        /^rev\.?\s*date\s*:?/i,
        /^for galaxy home automation llp$/i,
        /^terms\s*&?\s*conditions\s*:?$/i,
      ]
      const isLetterheadLine = (text: string): boolean => {
        const t = text.trim()
        if (!t || PRICE_LIKE_FOR_LETTERHEAD.test(t)) return false
        return LETTERHEAD_PATTERNS.some(re => re.test(t))
      }
      // A numbered Terms & Conditions clause ("4  Wiring & Cabling not in our
      // scope...") is standing policy text repeated on nearly every page of
      // this vendor's templates, never a product — matched the same way as
      // letterhead: gated on no price present. Also requires genuine T&C
      // vocabulary, not just "starts with a small number" — a real product
      // row on a room-allocation table ("8  Zero-fire 8-switch (4-scenario +
      // 4-load)  2M  4+4  19  1  5  1  3  3  3  3") also starts with a small
      // digit and has no price, and was wrongly caught before this check
      // was added.
      const TERMS_KEYWORDS = /\b(warranty|delivery|payment|advance|gst|tax(es)?|responsib|damage|scope|charge|extra|validity|freight|courier|accessor|specification|civil|carpentor|carpentry|voltage|deemed|void|cover(ed)?|receipt|purchase order)\b/i
      const isTermsClauseLine = (text: string): boolean => {
        const t = text.trim()
        if (!t || PRICE_LIKE_FOR_LETTERHEAD.test(t)) return false
        return /^\d{1,2}\s+/.test(t) && t.length > 25 && TERMS_KEYWORDS.test(t)
      }

      const rowTextsRaw = rows.map(row => {
        row.sort((a, b) => a.x - b.x)
        return row.map(it => it.str).join(' \t ')
      })
      // A sub-vendor's closing signature block ends with a line naming an
      // actual person (confirmed live: "Ketan Shah", right after "Authorized
      // Signatories") — that name is different on every quote from that
      // reseller, so it can never be a fixed phrase in NON_PRODUCT_LABELS the
      // way "Authorized Signatories" itself is. Rather than guess "does this
      // look like a person's name" from the words alone (a real 2-3 word
      // product name like "Fiber Optic Engine" would false-positive on that),
      // this is gated on the page's own text already containing "Authorized
      // Signator..." — only THEN is a short, all-letters, single-column line
      // (no digits, no tab-separated columns — every real priced row always
      // has both) treated as part of that same closing block. A real product
      // row is never at risk here: it always carries at least one numeric
      // column in the same joined string.
      const hasClosingSignatureBlock = /authorized signator/i.test(rowTextsRaw.join('\n'))
      const isClosingSignatureLine = (text: string): boolean => {
        if (!hasClosingSignatureBlock) return false
        const t = text.trim()
        if (!t || t.length > 30 || /\d/.test(t) || t.includes('\t')) return false
        return /^[A-Za-z.,\s]+$/.test(t)
      }

      const rowTexts = rowTextsRaw.filter(t => !isLetterheadLine(t) && !isTermsClauseLine(t) && !isClosingSignatureLine(t))

      // A short line with both a "+" and a digit, no price-like number, and no
      // leading standalone Sr number is virtually always the tail of a part
      // code/spec that wrapped onto its own visual line within the same table
      // cell (e.g. "GF-6M-6S1F1D" prints as "6M 6 GANG" then "+ 1 DIMM + 1
      // FAN" on the next line) — treating it as a new row invents a phantom
      // line item with no real name/price (seen live: "+ 1 FAN + 1 DIMM",
      // "+ 2 SKT", "+ 2 SOCKET" each imported as their own bogus product).
      // Merged here, deterministically, for the same reason isCoverIndexPage
      // / isRoomAllocationPage below are: the equivalent "don't split a
      // wrapped row" instruction already exists in extractChunk's prompt, but
      // a model degraded onto the Qwen fallback under load was observed NOT
      // reliably following it — this doesn't depend on any model's judgment.
      const PRICE_LIKE = /\b\d{1,3}(?:,\d{3})+\b/
      function looksLikeCodeFragment(text: string): boolean {
        const t = text.trim()
        if (!t || t.length > 40) return false
        if (PRICE_LIKE.test(t)) return false
        const firstToken = t.split(/\s+/)[0]
        if (/^\d{1,3}$/.test(firstToken)) return false // a fresh Sr number, not a fragment
        return t.includes('+') && /\d/.test(t)
      }
      const mergedTexts: string[] = []
      for (const t of rowTexts) {
        if (mergedTexts.length > 0 && looksLikeCodeFragment(t)) {
          mergedTexts[mergedTexts.length - 1] += ' ' + t.trim()
        } else {
          mergedTexts.push(t)
        }
      }

      // Two independent, confirmed-live confusions, both fixed the same way:
      // labeling a column so there's nothing left for the model to mistake it
      // for. (1) Sr vs Qty — a row's own leading serial number, even sitting
      // perfectly normally as the very first thing on the line, still gets
      // used as the quantity sometimes (confirmed on an ordinary security-
      // device table with no Watt column at all: "MAIN DOOR LOCK... Sr 2,
      // Qty 1" extracted with quantity 2). (2) Watt vs Qty — on a lighting
      // table, Watt sits before Qty with nothing to tell the two bare numbers
      // apart by shape ("COB LIGHT ... 12 60*82 47 -850- -39,950-" is Watt
      // 12, Qty 47; confirmed live with quantity recorded as 12).
      //
      // Matched per whole TAB-SPLIT COLUMN, never a substring of the raw line
      // — a model code like "EGL 901" contains a bare-looking number too, and
      // a whole-line match mistook it for Watt before this was column-scoped.
      // A column only counts as a numeric candidate if its ENTIRE trimmed
      // text is 1-4 digits (optionally with a trailing unit letter, since
      // Watt prints inconsistently even within one document — bare "12" on
      // one row, "12 W" on the next).
      //
      // Watt is only ever labeled on a page whose header actually names both
      // "Watt" and "Qty" as columns. Without that check, a plain two-column
      // (Qty, Rate) table with no Watt at all can still surface 2+ "numeric-
      // looking" candidates whenever its Rate happens to be a bare number
      // with no comma or dash (confirmed live: "Wardrobe sensor ... 3 1900 -
      // 5,700-" — Rate 1900 has neither) — genuinely nothing to do with Watt,
      // but indistinguishable from it by shape alone. Sr has no such
      // ambiguity: it's always the row's own leading column, so it's labeled
      // page-independently whenever the row has a second numeric candidate to
      // actually be confused with (never when it's the row's ONLY number —
      // confirmed live, a second "MAIN DOOR LOCK" row with no serial number
      // of its own, just Qty 1, was wrongly labeled "Sr.1" by an earlier,
      // unconditional version of this same fix).
      const isPriceish = (c: string): boolean => c.includes('-') || PRICE_LIKE.test(c)
      const isNumericColumn = (c: string): boolean => /^\d{1,4}\s*w?$/i.test(c.trim())
      const pageTextSoFar = mergedTexts.join('\n')
      const hasWattColumn = /\bwatt\b/i.test(pageTextSoFar) && /\bqty\.?\b/i.test(pageTextSoFar)
      const finalPageLines = mergedTexts.map(line => {
        if (!PRICE_LIKE.test(line)) return line
        const cols = line.split(' \t ')
        let priceIdx = cols.findIndex(c => isPriceish(c))
        if (priceIdx === -1) priceIdx = cols.length
        const candidateIdxs: number[] = []
        for (let i = 0; i < priceIdx; i++) {
          if (isNumericColumn(cols[i])) candidateIdxs.push(i)
        }
        if (candidateIdxs.length < 2) return line
        if (hasWattColumn) {
          // Label every candidate except the LAST (which, by this table's own
          // column order, is always the real Qty) — a leading one at position
          // 0 is Sr, any others are Watt.
          for (let k = 0; k < candidateIdxs.length - 1; k++) {
            const idx = candidateIdxs[k]
            cols[idx] = idx === 0 ? `Sr.${cols[idx].trim()}` : `Watt:${cols[idx].trim()}`
          }
        } else if (candidateIdxs[0] === 0) {
          // No genuine Watt column on this page — only ever disambiguate a
          // leading Sr number, never touch anything after it (those extra
          // "candidates" are almost certainly Rate/Amount values that merely
          // look small and bare, not a real second ambiguous quantity).
          cols[0] = `Sr.${cols[0].trim()}`
        }
        return cols.join(' \t ')
      })
      const pageText = finalPageLines.join('\n')
      pages.push({ page: n, text: pageText })
    } catch (err) {
      // One unreadable page shouldn't take down the whole extraction — it's
      // simply excluded from pagesProcessed, which the validation pass below
      // turns into a visible "N of M pages processed" warning rather than a
      // silently incomplete result.
      console.error(`Could not read page ${n} of the PDF`, err)
    }
  }
  return { pages, totalPagesInPdf }
}

// ─── Stage 2: chunk pages, extract each chunk with room carry-forward ──────────

// A 503 from api/ai/chat.ts (see its isRateLimited handling) only happens after
// BOTH models in the fallback chain AND a full retry pass have all been
// rate-limited — a wall of those, as seen live, means the Groq account's own
// quota/rate limit is genuinely saturated, not merely a request being briefly
// oversized. No client-side chunk-size tuning fixes an exhausted account quota;
// the actual fix there is whoever holds the GROQ_API_KEY checking its usage on
// console.groq.com. What IS in this code's control is not making a saturated
// account worse: keep each individual request small (this budget) and keep
// total request volume as low as this document allows.
const CHUNK_CHAR_BUDGET = 3500

// A single dense page (a 50+ row product table is common in these quotations)
// can alone blow past CHUNK_CHAR_BUDGET. Forcing it into one oversized AI call
// anyway routinely trips Groq's per-request size/rate limit ("AI service is
// busy"), which drops the ENTIRE page's line items — on a page like the
// per-unit product table, that's the one place the real quantities live. So
// an oversized page is split into several pieces that each get their own AI
// call; they still carry the same page number and are processed in order, so
// room carry-forward across the split is unaffected.
//
// "Never splitting mid-row" needs a stronger definition than "only cut between
// newlines" — a single product's cell text can itself wrap across several of
// those newline-joined lines (its label/description on their own lines, price
// several lines later), and the row-clustering in readAllPages doesn't merge
// those since the wrapped lines sit at genuinely different Y positions. Live
// testing confirmed cutting between a wrapped label and its own price line is
// unrecoverable — the piece with only the label can never regain the price,
// and the piece with only the price has no way to know which product it
// belongs to. So a cut only happens right after a line that itself contains a
// price-like number; the piece is allowed to grow past CHUNK_CHAR_BUDGET
// rather than risk that split.
const PRICE_LIKE_RE = /\b\d{1,3}(?:,\d{3})+\b/
function splitOversizedPage(p: PageText): PageText[] {
  if (p.text.length <= CHUNK_CHAR_BUDGET) return [p]
  const lines = p.text.split('\n')
  const pieces: PageText[] = []
  let current: string[] = []
  let currentChars = 0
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

// A cover/index page (seen twice in this document's own format: a "Sr. /
// Division / Amount" table listing "A. Automation Setup — 846,058", "B. LCD
// Panel — 373,969", etc.) is detected here, deterministically, in code —
// NOT left to the AI's judgment on a per-chunk basis. An LLM instruction to
// "skip cover pages" is exactly the kind of nuanced call a model degraded
// under load (the Groq fallback chain) can get wrong in either direction:
// either it still extracts the junk index rows, or worse, it over-applies
// the rule and starts skipping real detailed tables too — which is far more
// costly than a few blank rows. The one reliable signal that distinguishes
// this index table from every real product table in the document is that
// its rows are lettered (A., B., C. …) instead of numbered (1, 2, 3 …) —
// every real line-item table in this format uses a numeric Sr. column.
function isCoverIndexPage(text: string): boolean {
  const letteredRows = (text.match(/^[A-Z]\.[ \t]/gm) || []).length
  return letteredRows >= 4
}

// A room-allocation matrix page (Sr./Panel/Module/Touch + one column per room,
// a "1" scattered wherever that panel type is used in that room) restates the
// exact same panels already listed, WITH their price, on the priced product
// table elsewhere in the document — but this table itself states no price at
// all. Extracting it too doesn't add any product information; it silently
// creates a second, price-less order line for a panel already counted once on
// the priced table, which is precisely the doubled/"improper quantity" failure
// mode reported here. Detected the same deterministic way as the cover/index
// page above: this table's own column headers ("Module", "Touch") never
// appear alongside a price column ("Amount"/"Rate") on any real product page.
function isRoomAllocationPage(text: string): boolean {
  return /\bModule\b/.test(text) && /\bTouch\b/.test(text) && !/\bAmount\b/i.test(text) && !/\bRate\b/i.test(text)
}

// A real live case showed the actual failure signature: a small document only
// needing 3 sequential chunks still had its FIRST TWO calls fail and only the
// LAST (smallest) one succeed — that's a short-term request-count/burst limit,
// not a per-request size limit, since making each request smaller doesn't help
// against that shape of constraint; making fewer of them does. So when the
// document's entire real content comfortably fits in one request, it's sent as
// exactly one AI call instead of several — every extra call is another
// independent chance to land on a saturated window.
const SINGLE_CALL_TOTAL_BUDGET = 9000

function buildChunks(pages: PageText[]): PageText[][] {
  const filtered = pages.filter(p => !isCoverIndexPage(p.text) && !isRoomAllocationPage(p.text))
  const totalChars = filtered.reduce((s, p) => s + p.text.length, 0)
  if (filtered.length && totalChars <= SINGLE_CALL_TOTAL_BUDGET) return [filtered]

  const pieces = filtered.flatMap(splitOversizedPage)
  const chunks: PageText[][] = []
  let current: PageText[] = []
  let currentChars = 0
  for (const p of pieces) {
    if (current.length > 0 && currentChars + p.text.length > CHUNK_CHAR_BUDGET) {
      chunks.push(current)
      current = []
      currentChars = 0
    }
    current.push(p)
    currentChars += p.text.length
  }
  if (current.length) chunks.push(current)
  return chunks
}

interface RawDim { value?: number; unit?: string }
interface RawItem {
  page?: number; room?: string; category?: string; label?: string; description?: string
  quantity?: number; width?: RawDim | null; height?: RawDim | null; length?: RawDim | null
  unitPrice?: number; amount?: number; discount?: number; tax?: number; status?: string
}
interface ChunkReply {
  items: RawItem[]
  roomAtEnd?: string
  statedGrandTotal?: number | null
}

async function extractChunk(
  chunkText: string, roomAtStart: string, pageNumbers: number[], totalPages: number, chunkIndex: number, totalChunks: number,
): Promise<{ items: RawItem[]; roomAtEnd: string; statedGrandTotal: number | null }> {
  const prompt = `You are extracting line items from a customer quotation PDF. This is chunk ${chunkIndex} of ${totalChunks}, covering pages ${pageNumbers.join(', ')} of a ${totalPages}-page document.

The room/area active when this chunk begins (carried forward from the end of the previous chunk, or "unknown" if this is the first chunk) is: "${roomAtStart || 'unknown'}"
Every line item in this chunk belongs to that room UNTIL a new room/area heading appears in the text below (e.g. "Master Bedroom", "Living Room", standalone heading lines) — then switch to the new room for items after that heading.

SOURCE TEXT (each page marked "=== PAGE n ===", rows below it are columns separated by tabs, top to bottom):
${chunkText}

Return this exact JSON and nothing else:
{"items":[{"page":0,"room":"","category":"Elysia","label":"","description":"","quantity":null,"width":null,"height":null,"length":null,"unitPrice":null,"amount":null,"discount":null,"tax":null,"status":""}],"roomAtEnd":"","statedGrandTotal":null}

Field rules:
- page: the page number (from the "=== PAGE n ===" marker) this row's text appeared under.
- room: copy the room/area name VERBATIM from its heading in the text (or carried forward per the rule above). "" only if truly no room/area is ever stated anywhere in the document.
- category: one of exactly "Elysia", "Vitrum", "Curtain", "WiFi/Camera", "Other". Elysia = smart switch/socket/dimmer panels — this includes items named things like "Zero fire N key switch(es)", "Single/Double Socket (USB)", "Wired Charger", "Intelligent Dimming Switch", "Fan Controller", touch/LCD switch panels, "LCD"/"LCD Panel", or anything read as a wall switch/socket/panel product even without the word "Elysia" printed. Curtain = motor/track/remote/curtain items, including a summary line like "Curtain Setup" or "Curtains". WiFi/Camera = camera/sensor/hub/router/networking/fiber items, including summary lines like "WiFi Setup", "Fiber Optics", "Networking". Vitrum = glass-panel switch items explicitly labeled Vitrum. Everything else (e.g. "Automation Setup", "Locks") → Other.
- label: copy VERBATIM — item code/model AND product/panel name/description if both are present. Never paraphrase, reword, abbreviate, or correct spelling.
- description: any extra descriptive text for the row beyond the label (spec notes, remarks), verbatim; "" if none.
- CRITICAL — a row's own description often wraps across several consecutive lines of source text before the row's Qty/Rate/Amount numbers finally appear. That wrapped text is still the SAME row — do not split it into two items, and do not invent numbers for the extra lines. A real example that was extracted WRONG before this rule existed:
    SOURCE:
      5 MP Wifi Camera with 2 way
      1    Audio, with Motion Detector,     1    5400   -   5,400   -
      Night Detector
    WRONG (two items, second one's numbers invented): {"label":"5 MP Wifi Camera with 2 way Audio, with Moon Detector","quantity":3,"amount":4600} AND {"label":"Night Detector","quantity":null,"amount":null}
    CORRECT (one item — "Night Detector" is the tail end of the same wrapped description, and the numeric row in the middle belongs to the whole thing): {"label":"5 MP Wifi Camera with 2 way Audio, with Motion Detector, Night Detector","quantity":1,"amount":5400}
  Before treating consecutive lines as two different products, check whether the row's Sr. number and its Qty/Rate/Amount numbers only appear ONCE — if so, every line of text around them belongs to that one row, however many lines it's wrapped across.
  This applies just as much to a short trailing phrase as to a long paragraph. A real example that was extracted WRONG before this rule existed:
    SOURCE:
      Curtain Motor- GS/CM/001(Upto
      10ft accessories) Manuall /        12 -19,740- 35% - 12,831- - 153,972-
      Remote Control
    WRONG (two items, "Remote Control" invented as its own product with no real qty/price): {"label":"Curtain Motor- GS/CM/001(Upto 10ft accessories) Manuall /","quantity":12,"amount":153972} AND {"label":"Remote Control","quantity":null,"amount":null}
    CORRECT (one item — "Manual / Remote Control" describes how this SAME motor is operated, not a second product): {"label":"Curtain Motor- GS/CM/001(Upto 10ft accessories) Manual / Remote Control","quantity":12,"amount":153972}
  When TWO wrapped rows sit back to back, each with its own "Sr.<number>" marker, never let text drift from one row's wrap into the other's — every line belongs to whichever "Sr.<number>" it sits closest to, never a different one. A real example that was extracted WRONG before this rule existed (two adjacent wrapped rows, each 4 lines long):
    SOURCE:
      T1E-TPP01-Z T1E is a Smart Central Control Panel integrated
      (Built-in with Smart home gateway. Built-in Alexa voice
      Sr.4 Gateway & control + Super Zigbee device compatibility + 4 33,950 35% - 22,068- - 88,272-
      Alexa) Group dimming system.
      1- MAX is a Smart Central Control Panel, Zigbee &
      GS-T2E-TPA10- Bluetooth support chips, integrate Zigbee and
      Sr.9 1 98,700 35% - 64,155- - 64,155-
      M2A Bluetooth gateway functions, support Bluetooth
      BLE & BLE mesh Sub-devicee.
    WRONG (borrowed "Gateway &" from Sr.4's own row into a phantom item, used Sr.9 itself as quantity, and split the tail into a second phantom item): {"label":"Gateway & Bluetooth support chips, integrate Zigbee and","quantity":9,"amount":577395} AND {"label":"BLE & BLE mesh Sub-devicee.","quantity":null,"amount":null}
    CORRECT (two items — one per Sr.<number> marker, each with its OWN surrounding text only): {"label":"T1E-TPP01-Z (Built-in) T1E is a Smart Central Control Panel integrated with Smart home gateway. Built-in Alexa voice control + Super Zigbee device compatibility + Group dimming system.","quantity":4,"amount":88272} AND {"label":"GS-T2E-TPA10-M2A MAX is a Smart Central Control Panel, Zigbee & Bluetooth support chips, integrate Zigbee and Bluetooth gateway functions, support Bluetooth BLE & BLE mesh Sub-devicee.","quantity":1,"amount":64155}
- quantity: plain number, copied exactly as printed — never rounded/estimated. null if genuinely not stated for that row (never 0 as a stand-in for missing). Some quotations are category-level summaries (one row per category/setup, no per-unit quantity at all) — that's a legitimate null, not a defect. If the printed figure has a unit suffix directly attached with no space (e.g. "1PC", "1SET"), the quantity is just the leading number — 1 in both cases, never null just because a unit letter is stuck to it.
  A row's real Qty sits on the SAME line as its own Sr number and price. A room-by-room breakdown of that same total (e.g. "Living 15, Bed 1 8, Bed 2 8...") is a SEPARATE line further down the row, describing how the total splits across rooms — never mistake one of those per-room numbers for the row's own Qty, even when it's a plausible-looking small number. A real example that was extracted WRONG before this rule existed: a row's own line read "...47 - 850- - 39,950-" (Qty 47), and a later, unrelated line read "15  8  8  8  8" (a room breakdown that happens to sum to 47) — quantity was wrongly recorded as 15 (borrowed from the breakdown line) instead of 47 (the row's own stated value).
  This same room-breakdown pattern also shows up in two other shapes, and both must be ignored the same way — never treated as a second item, and never mistaken for the row's own Qty/Rate/Amount:
  (a) directly appended AFTER the Amount on the SAME line as the row's own numbers. A real example: "Sr.1  Speaker  2  -  18,000  -  36,000  1  1" — Qty 2, Rate 18,000, Amount 36,000, and the trailing "1  1" is a Hall/Kitchen split of those same 2 units (1 each), not a second Amount or a second item.
  (b) mixed onto the SAME line as a wrapped trailing label phrase with no price of its own. A real example: a row's own numbers read "Sr.2  Watt:12  60*82  67  - 790- - 52,930-" (Qty 67), and the very next line read "Dimmable tunnable  13  10  12  3  8  3  11  3  4" — "Dimmable tunnable" is the tail end of that SAME row's label (merge it in per the wrapped-description rule above), and the nine numbers following it are a room-by-room split of the row's own 67 (13+10+12+3+8+3+11+3+4=67) — they must not be read as a quantity, a new item, or anything else; they simply don't exist as far as any JSON field is concerned.
  A token written as "Watt:<number>" is a wattage rating, never a quantity — it will always appear before the row's real, unlabeled Qty number on the same line.
- width/height/length: ONLY when the row states that specific dimension — {"value": <number>, "unit": "<unit exactly as printed, e.g. mm, ft, in, cm, m>"}, or null if not stated. length is the one to fill for a curtain/track motor row's track length.
- unitPrice vs amount — do not confuse these: unitPrice is a PER-UNIT rate, only ever set when the row also has (or implies) a quantity greater than 1 that it's a rate FOR — i.e. you can point to what one unit costs. amount is the row's bottom-line total/price as printed. If a row has only ONE price-like figure and no quantity (very common on category-summary rows like "Curtain Setup — 3,00,000"), that figure is the amount (a total), NEVER unitPrice — do not guess it's a per-unit rate just because it's the only number present. Only compute unitPrice = amount / quantity when quantity is explicitly stated and greater than 1 and no separate rate column exists.
  CRITICAL — a row often states its price TWICE: once as an undiscounted list price (labeled "G.S.P.", "Rate", or "MRP") and again as the real discounted price the customer actually pays (labeled "Rate After Discount", "Disc. Offer Rate", or similar, usually right after a Discount % column). unitPrice must ALWAYS be the discounted figure, NEVER the undiscounted list price — the list price is reference-only context, not what anyone is charged. A real example that was extracted WRONG before this rule existed:
    SOURCE: "Tabular Curtain Motor GS/CM/003 ... 2  -20,160- 35% - 13,104- - 26,208-" (columns: Qty, G.S.P., Disc., Rate After Discount, Amount)
    WRONG (used the undiscounted G.S.P. as the price): {"label":"Tabular Curtain Motor GS/CM/003","quantity":2,"unitPrice":20160,"amount":26208}
    CORRECT (13,104 is the real per-unit rate — it already reflects the 35% discount, and 2 × 13,104 = 26,208, matching the stated amount): {"label":"Tabular Curtain Motor GS/CM/003","quantity":2,"unitPrice":13104,"amount":26208}
  Whenever both a list price and a discounted rate are present, the discounted one is always the smaller of the two (since a discount only ever reduces price) — if what you're about to set as unitPrice is the LARGER of two price-like numbers on the same row, it's almost certainly the wrong one.
- amount: the line's stated total/price, exactly as printed. null if not stated.
- discount / tax: only if this specific row states one, as a plain number; null otherwise.
- status: "delivered" or "pending" only if the row explicitly states a delivery/fulfillment status (e.g. a Status/Delivery/Remarks column); "" otherwise — never guess or assume delivered.
- Skip rows that are not real line items — do not turn any of these into an item even though they appear in the source text: column/table headers ("Sr", "Description", "Qty", "Rate", "Amount", "Discount", "G.S.P.", etc.); a "Terms & Conditions" heading and every numbered clause under it; company letterhead/address/contact/date/quote-number lines; "Subtotal", "Installation Instruction & Setup Charges", "Quote Value", and standard-rate disclaimer lines; a bare section/category title with no total of its own. Do not skip a real line item just because it resembles one you already added, and do not skip a real item just because it has no stated price (see the quantity/amount null rules above) — every distinct product/service row must still produce an item.
  A document can embed a completely different sub-vendor's own quote (different letterhead, different column layout, prices printed with no comma grouping, a quantity with a unit stuck directly to it like "1SET"/"1PC") — that table's real rows are exactly as real as anywhere else in the document, and its own closing/admin lines (installation-charge notes, a "Work Order" heading, thank-you and signature-block text) are exactly as much to be skipped as this vendor's own. Never let an unfamiliar table shape be a reason to skip the real rows AND never let it be a reason to keep the admin ones — both mistakes were made together on the same page before this rule existed:
    SOURCE:
      Sr. Description Brand Qty Model Rate Amount
      No
      HOME THEATRE SYSTEM
      1  5.1 SPEAKER WITH AMPLIFIER  YAMAHA  1SET  YHT-184  47000  47000
      PROJECTOR SYSTEM
      1  FULL HD PROJECTOR  EPSON  1PC  EHTW75  89000  89000
      2  106" HG FABRIC MOTORIZED  CUSTOMIZE  1PC  106"  25000  25000
      3  CEILING MOUNT BRACKET  UNIVERSAL  1PC  1.5FT  4500  4500
      4  4K OPTICAL HDMI CABLE  KONIG  1PC  15MTR  12000  12000
      INSTALLATION & CALIBIRATION CHARGES  5% OF TOTAL
      WORK ORDER
      1  CABLES & INTERCONNECTS AS PER ACTUALS:
      We Hope That Our Above Quotation Would Meet Your Kind Approval & Would Be Glad To Meet You Again,
      Thanks N Regards, Yours faithfully, For The Shop, Ketan Shah, Authorized Signatories
    WRONG (three of the five real priced products skipped or lost their own numbers, four administrative/closing lines turned into phantom items with every field "not found" instead): items only for "5.1 SPEAKER WITH AMPLIFIER" and "FULL HD PROJECTOR" with real numbers, but {"label":"4K OPTICAL HDMI CABLE KONIG 15MTR","quantity":null,"unitPrice":null,"amount":null} (its own "1PC  12000  12000" on the SAME row was simply not read); AND {"label":"INSTALLATION & CALIBIRATION CHARGES","quantity":null,"amount":null} AND {"label":"CABLES & INTERCONNECTS AS PER ACTUALS","quantity":null,"amount":null} AND {"label":"WORK ORDER",...} AND {"label":"We Hope That Our Above Quotation...",...}
    CORRECT — every one of the five numbered rows gets its OWN Qty/Rate/Amount from its OWN line, with no exceptions for whichever row happens to be last in the table: {"label":"5.1 SPEAKER WITH AMPLIFIER YAMAHA YHT-184","quantity":1,"unitPrice":47000,"amount":47000} AND {"label":"FULL HD PROJECTOR EPSON EHTW75","quantity":1,"unitPrice":89000,"amount":89000} AND {"label":"106 inch HG FABRIC MOTORIZED CUSTOMIZE","quantity":1,"unitPrice":25000,"amount":25000} AND {"label":"CEILING MOUNT BRACKET UNIVERSAL 1.5FT","quantity":1,"unitPrice":4500,"amount":4500} AND {"label":"4K OPTICAL HDMI CABLE KONIG 15MTR","quantity":1,"unitPrice":12000,"amount":12000} — and NO item at all for the installation-charge note, the "Work Order" heading, or the closing thank-you/signature text, exactly as none of this vendor's own equivalents ever become items.
- CRITICAL — every word of every label/description you write must come from the SOURCE TEXT above, character for character. NEVER substitute a brand name, product category, or spec you recognize from general knowledge in place of text that's actually printed — even if the source text looks damaged, cut off, or oddly spaced (a broken font ligature can print a real word as garbled characters; that is still the word you must transcribe as best you can read it, not a cue to guess what a "similar" real-world product usually looks like). If you cannot make out what a row's own text says, copy the characters as printed rather than inventing a plausible-sounding replacement. A model that has done this before invented an entire fictional CCTV-camera section — brand names like "Dahua", "TVL" specs, "Twisted Cables Coaxial" — for a document whose actual text never once mentioned a camera, coaxial cable, or any such brand at all; that is a failure to catch, not a stylistic choice.
- roomAtEnd: whichever room is active at the very end of this chunk's text (same as the starting room if it never changed).
- statedGrandTotal: only if THIS chunk's text contains an explicit grand/quotation total figure, else null.
- Before answering, re-scan this chunk's text once more: confirm every row produced an item, no numeric field was defaulted to 0 when it was actually missing, and every room-heading change was caught.`

  // A 503 here already means the server (api/ai/chat.ts) exhausted BOTH models
  // in its fallback chain plus its own retry pass before ever replying — real
  // saturation, not a fluke. A live multi-minute test confirmed this directly:
  // retrying within this same window did NOT recover — the account was simply
  // out of quota, not briefly throttled. Retrying here bought nothing but
  // wasted time, so this makes exactly one attempt; extractQuotationPdf's own
  // final retry pass (see below), run once after every chunk has had a chance
  // and with a real cooldown, is the only retry layer left — one pass that
  // might catch a genuinely transient blip, not several that just add up to a
  // long wait for the same failure.
  const MAX_ATTEMPTS = 1
  let lastErr: unknown
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      // Requesting a smaller maxTokens for a smaller chunk keeps the request
      // itself under Groq's per-request size cap — a fixed cap regardless of
      // input size is what pushed a dense single-page chunk over that limit
      // and forced it through a full retry cycle before ever succeeding. The
      // single-call path (totalChunks === 1, see SINGLE_CALL_TOTAL_BUDGET
      // above) deliberately accepts a larger request in exchange for making
      // only one of them, so it gets a correspondingly larger output cap —
      // otherwise a real multi-row document sent as one big chunk risks its
      // JSON reply getting cut off mid-array by too small a cap.
      //
      // The multi-chunk cap was 2500 — live testing against a local model on
      // this same chunking/prompt shape showed a CHUNK_CHAR_BUDGET-sized chunk
      // (up to 3500 chars) can need well over 2500 output tokens once the
      // model restates every column of every row, and a cap that tight
      // truncated the reply mid-array, corrupting the whole chunk's JSON.
      // Matching the single-call path's already-accepted 4000 ceiling here
      // costs more tokens per multi-chunk call (this path makes more of them,
      // so it's a real tradeoff against Groq's TPM budget — see MODEL_CHAIN
      // above) but a truncated chunk was a bigger cost: a whole page's real
      // rows lost outright, not just a slower request.
      const maxTokens = totalChunks === 1
        ? Math.min(4000, Math.max(1200, Math.round(chunkText.length * 1.5)))
        : Math.min(4000, Math.max(800, Math.round(chunkText.length * 1.5)))
      const raw = await callClaude(
        prompt,
        'You are an expert at reading business documents and extracting structured line-item data exactly as printed, meticulous about not missing rows, numeric columns, dimensions, or room headings, and never paraphrasing text. Never invent values that are not present in the source text. Return ONLY a JSON object with no surrounding text or markdown.',
        maxTokens,
      )

      let parsed: unknown
      try {
        parsed = JSON.parse(cleanJsonReply(raw))
      } catch {
        throw new Error(`Could not read pages ${pageNumbers.join(', ')} of the PDF — the AI reply wasn't valid data.`)
      }
      if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as ChunkReply).items)) {
        throw new Error(`Could not read pages ${pageNumbers.join(', ')} of the PDF — unexpected AI reply.`)
      }
      const p = parsed as ChunkReply
      return {
        items: p.items,
        roomAtEnd: typeof p.roomAtEnd === 'string' ? p.roomAtEnd.trim() : '',
        statedGrandTotal: typeof p.statedGrandTotal === 'number' && isFinite(p.statedGrandTotal) ? p.statedGrandTotal : null,
      }
    } catch (err) {
      lastErr = err
      if (attempt < MAX_ATTEMPTS) await new Promise(r => setTimeout(r, 8000 * attempt))
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`Could not read pages ${pageNumbers.join(', ')} of the PDF.`)
}

/**
 * One AI pass over the SAME chunk, checking the CURRENT extraction back
 * against the source text for the specific mistake patterns this file has
 * repeatedly confirmed live: Sr/Watt/room-breakdown numbers used as
 * quantity, an undiscounted list price used as the rate, Rate and Amount
 * swapped, a wrapped description split into phantom extra items, and label
 * text bleeding from one row into an adjacent one. Called in a loop by its
 * caller below (repeatedly re-verifying until a pass makes no further
 * change, or a pass cap is hit) — requested explicitly, since accuracy is
 * worth several extra calls and extra time per chunk. Each individual call
 * here is otherwise a single, ordinary pass; if it fails, the caller's own
 * loop keeps whatever the last successful pass produced rather than losing
 * an otherwise-good chunk over one verification-step outage.
 */
async function verifyChunk(chunkText: string, items: RawItem[]): Promise<RawItem[]> {
  if (!items.length) return items
  const prompt = `You already extracted line items from this quotation PDF chunk. Now verify that extraction against the same source text, looking specifically for these mistake patterns that have been confirmed to happen:

1. A row's own Sr/serial number used as its quantity instead of the row's real, separately-stated quantity.
2. A Watt/wattage rating (or any other spec number printed before quantity, like a body size or model number) used as quantity instead of the real quantity.
3. A per-room breakdown number (e.g. a later line like "Living 15, Bed 1 8, Bed 2 8...") used as quantity instead of the row's own stated total on its own line.
4. An undiscounted G.S.P./list/MRP price used as the rate instead of the real, separately-stated discounted price the customer actually pays.
5. A row's wrapped multi-line description incorrectly split into two or more separate items — a short trailing or leading phrase with no real quantity/price of its own almost always belongs to the nearest real item, not a product of its own.
6. Text that wrapped around ONE row's own Sr number bleeding into a DIFFERENT row's label, when two wrapped rows sit close together.
7. A real, distinct, priced row from the source text missing entirely from the extracted list.
8. Rate and Amount swapped with each other — Amount should always be the LARGER of the two whenever quantity is more than 1 (Amount = Qty × Rate), so if the item you're checking has a Rate bigger than its Amount despite quantity being more than 1, they are almost certainly swapped; put the smaller figure back in Rate and the larger one back in Amount. For every item where quantity, unitPrice, and amount are all non-null, confirm quantity × unitPrice actually equals amount — if it doesn't, re-check the source text for which figure is genuinely the per-unit rate and which is the row's total, rather than leaving a self-contradictory item.

SOURCE TEXT (unchanged from before):
${chunkText}

EXTRACTED ITEMS TO VERIFY:
${JSON.stringify(items)}

Return the corrected list in the exact same JSON shape as the input array — keep an item unchanged if it was already correct, fix a wrong field in place, drop a phantom item that shouldn't exist, and add any real item that was missing. Do not invent a value that genuinely isn't stated in the source text just to fill a field.

Return this exact JSON and nothing else:
{"items":[]}`

  const maxTokens = Math.min(4000, Math.max(1200, Math.round((chunkText.length + JSON.stringify(items).length) * 1.2)))
  const raw = await callClaude(
    prompt,
    'You are meticulously double-checking a first-pass data extraction against its own source text, specifically hunting for the exact mistake patterns described, not re-reading from scratch. Never invent values that are not present in the source text. Return ONLY a JSON object with no surrounding text or markdown.',
    maxTokens,
  )
  const parsed: unknown = JSON.parse(cleanJsonReply(raw))
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as ChunkReply).items)) {
    throw new Error('Verification pass returned an unexpected reply.')
  }
  return (parsed as ChunkReply).items
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && isFinite(v) ? v : null
}

// A prompt rule alone wasn't enough to stop the model reading a row's
// undiscounted G.S.P./list price as its unitPrice instead of the real
// discounted rate (confirmed live, repeatedly, across several documents:
// "Presence Sensor" unitPrice recorded as 3,950 instead of 2,568; "HUB"
// as 7,750 instead of 5,038) — the same lesson as the Sr-vs-Qty fix above:
// a rule the model can still choose to ignore isn't as reliable as a
// number it never gets asked to interpret in the first place. amount is
// consistently the more reliable of the two figures across every case
// seen so far (it's the document's own bottom-line total), so whenever a
// stated unitPrice doesn't reconcile with amount ÷ quantity, amount ÷
// quantity wins — never the model's own unitPrice.
//
// A SEPARATE, more direct mistake — Rate and Amount landing in each
// other's fields outright (confirmed live: "Dual light" extracted as
// unitPrice 10,360 / amount 2,590, when the real values are unitPrice
// 2,590 / amount 10,360 — 4 × 2,590 = 10,360 exactly) — was previously
// left entirely to verifyChunk's own AI re-check to catch, which is not
// reliable enough on its own: it's just another AI call, no more
// guaranteed to apply its own instruction correctly every time than the
// first pass was, especially under the Qwen fallback. The one check that
// doesn't depend on any model's judgment at all: try the SWAPPED
// assignment's own arithmetic — if quantity × (what was read as amount)
// lands on (what was read as unitPrice) instead, within the same
// tolerance, the two were swapped and are corrected here unconditionally,
// before any AI verification pass ever runs.
function reconcileRateAmount(
  quantity: number | null, unitPrice: number | null, amount: number | null,
): { unitPrice: number | null; amount: number | null } {
  if (unitPrice == null || quantity == null || quantity <= 0 || amount == null) return { unitPrice, amount }
  const tolerance = Math.max(1, Math.abs(amount) * 0.01)
  if (Math.abs(unitPrice * quantity - amount) <= tolerance) return { unitPrice, amount }
  if (Math.abs(amount * quantity - unitPrice) <= Math.max(1, Math.abs(unitPrice) * 0.01)) {
    return { unitPrice: amount, amount: unitPrice }
  }
  const expected = amount / quantity
  const rounded = Math.round(expected * 100) / 100
  // If amount ÷ quantity doesn't land on a clean, whole-rupee figure (this
  // vendor never prices in fractions of a rupee), the mismatch is more
  // likely a wrong QUANTITY than a wrong rate — confirmed live: a row whose
  // real quantity (5) was misread as 14 produced amount ÷ 14 =
  // 3366.0714285714284 when blindly "corrected" this way, replacing one
  // wrong number with an even more obviously fabricated one. Rather than
  // invent a price no real invoice would ever state, this leaves the
  // original unitPrice (often null, which renders honestly as "not found"
  // instead of a confidently wrong decimal) — the amount_mismatch warning
  // below still surfaces the row for a human to check.
  return { unitPrice: Math.abs(rounded - Math.round(rounded)) > 0.01 ? unitPrice : rounded, amount }
}

function dimOrNull(v: unknown): Dimension | null {
  if (!v || typeof v !== 'object') return null
  const d = v as RawDim
  if (typeof d.value !== 'number' || !isFinite(d.value)) return null
  return { value: d.value, unit: typeof d.unit === 'string' ? d.unit.trim() : '' }
}

function normalizeCategory(raw?: string): QuotationCategory {
  const v = (raw || '').trim().toLowerCase()
  if (v === 'elysia') return 'Elysia'
  if (v === 'vitrum') return 'Vitrum'
  if (v === 'curtain') return 'Curtain'
  if (v === 'wifi/camera' || v === 'wifi' || v === 'camera') return 'WiFi/Camera'
  return 'Other'
}

// ─── Stage 3: deterministic validation (no AI — exact arithmetic) ─────────────

function validateItems(
  items: QuotationItem[], statedGrandTotal: number | null, totalPagesInPdf: number, pagesProcessed: number[],
  chunkFailures: { pages: number[]; message: string }[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = []

  for (const it of items) {
    if (it.quantity != null && it.unitPrice != null && it.amount != null) {
      const expected = it.quantity * it.unitPrice
      const tolerance = Math.max(1, Math.abs(it.amount) * 0.01)
      if (Math.abs(expected - it.amount) > tolerance) {
        issues.push({
          itemId: it.id,
          kind: 'amount_mismatch',
          message: `"${it.label.slice(0, 50)}": qty ${it.quantity} × rate ${it.unitPrice} = ${expected}, but the PDF states amount ${it.amount}.`,
        })
      }
    }
    // A row with no quantity is kept in the result (never dropped), but flagged so
    // it doesn't quietly sit there looking "done" when it actually needs a look.
    if (it.quantity == null) {
      issues.push({
        itemId: it.id,
        kind: 'missing_quantity',
        message: `"${it.label.slice(0, 50)}": no quantity found for this row — check it before importing.`,
      })
    }
  }

  if (pagesProcessed.length !== totalPagesInPdf) {
    const missing = Array.from({ length: totalPagesInPdf }, (_, i) => i + 1).filter(p => !pagesProcessed.includes(p))
    issues.push({
      itemId: '',
      kind: 'missing_pages',
      message: `Page(s) ${missing.join(', ')} of ${totalPagesInPdf} could not be read — the result is incomplete.`,
    })
  }

  for (const failure of chunkFailures) {
    issues.push({
      itemId: '',
      kind: 'chunk_failed',
      message: `Page(s) ${failure.pages.join(', ')} were read but could not be extracted (${failure.message}) — items from those pages are missing. Try uploading again.`,
    })
  }

  if (statedGrandTotal != null) {
    const sum = items.reduce((s, it) => s + (it.amount ?? 0), 0)
    const tolerance = Math.max(5, Math.abs(statedGrandTotal) * 0.01)
    if (Math.abs(sum - statedGrandTotal) > tolerance) {
      issues.push({
        itemId: '',
        kind: 'grand_total_mismatch',
        message: `Line items sum to ${sum.toFixed(2)}, but the PDF states a total of ${statedGrandTotal}.`,
      })
    }
  }

  return issues
}

// ─── Entry point ────────────────────────────────────────────────────────────────

export async function extractQuotationPdf(file: File): Promise<QuotationExtractionResult> {
  const { pages, totalPagesInPdf } = await readAllPages(file)
  if (!pages.length) throw new Error('No readable text found in that PDF')

  const chunks = buildChunks(pages)
  const items: QuotationItem[] = []
  let roomCarry = ''
  let statedGrandTotal: number | null = null
  // extractChunk already retries transient failures internally — if a chunk still
  // fails after that, the pages it already tried to read must not take the rest of
  // the document down with them. Their items are simply absent (impossible to
  // recover without the AI call succeeding), but that absence is recorded and
  // surfaced explicitly via a validation issue, never silently swallowed.
  const chunkFailures: { pages: number[]; message: string }[] = []

  // A wall of 503s in production showed the Groq account's own rate/quota limit
  // genuinely saturated, not just individual requests running oversized. Piling
  // concurrent requests onto an already-saturated account only makes it worse —
  // this stays strictly sequential (one in flight at a time) so this extraction
  // never itself contributes to tripping the limit further; junk pages filtered
  // out before any AI call (isCoverIndexPage / isRoomAllocationPage) and the
  // smaller CHUNK_CHAR_BUDGET above are what keep total request volume down now.
  const BATCH_SIZE = 1
  let pendingChunks = chunks.map((chunk, i) => ({ chunk, index: i }))

  // Every page must actually make it into the result — a chunk failure here isn't
  // an acceptable outcome to just report and move on from, since it silently drops
  // real line items (this bit the per-unit product table specifically). So on top
  // of extractChunk's own internal retries, any chunk still failing after the
  // first pass gets ONE more attempt after a short cooldown, run strictly one at
  // a time, before it's finally recorded as failed. A live test confirmed a
  // genuinely exhausted account doesn't recover within any wait short of a full
  // quota reset — so this cooldown is no longer sized to chase that (it can't),
  // just long enough to catch a real transient blip without piling minutes of
  // pure waiting onto a document that's going to fail either way.
  for (let round = 0; round < 2 && pendingChunks.length > 0; round++) {
    const stillFailing: typeof pendingChunks = []
    const batchSize = round === 0 ? BATCH_SIZE : 1
    if (round > 0) await new Promise(r => setTimeout(r, 8000))

    for (let batchStart = 0; batchStart < pendingChunks.length; batchStart += batchSize) {
      const batch = pendingChunks.slice(batchStart, batchStart + batchSize)
      const roomAtBatchStart = roomCarry

      const settled = await Promise.all(batch.map(({ chunk, index }) => {
        const chunkText = chunk.map(p => `=== PAGE ${p.page} ===\n${p.text}`).join('\n\n')
        const pageNumbers = chunk.map(p => p.page)
        return extractChunk(chunkText, roomAtBatchStart, pageNumbers, totalPagesInPdf, index + 1, chunks.length)
          .then(async result => {
            // Requested explicitly: accuracy is worth extra AI calls and
            // extra time per chunk — re-verify repeatedly rather than once,
            // stopping as soon as a pass makes no further change (the
            // extraction has converged) or after MAX_VERIFY_PASSES if it
            // never fully settles. Deliberately capped at 2, not higher —
            // each pass is another call against Groq's shared, limited quota,
            // and a live outage right after this loop first shipped at 4
            // showed that more passes measurably raises the odds of the
            // WHOLE upload failing outright (every chunk exhausting the
            // quota) in exchange for marginal extra accuracy on the chunks
            // that do succeed; a real outage should be retried, not chased
            // by piling on more calls per chunk. A verification failure at
            // any point (a real outage, a malformed reply) must not throw
            // away an otherwise-good extraction — whatever the last
            // successful pass produced is kept rather than losing the chunk.
            const MAX_VERIFY_PASSES = 2
            let verifiedItems = result.items
            for (let pass = 0; pass < MAX_VERIFY_PASSES; pass++) {
              try {
                const next = await verifyChunk(chunkText, verifiedItems)
                if (JSON.stringify(next) === JSON.stringify(verifiedItems)) {
                  verifiedItems = next
                  break // converged — this and every prior pass agree, no need to keep asking
                }
                verifiedItems = next
              } catch (verifyErr) {
                console.error(`Chunk verification pass ${pass + 1} failed, keeping last good extraction:`, verifyErr instanceof Error ? verifyErr.message : verifyErr)
                break
              }
            }
            return { ...result, items: verifiedItems }
          })
          .then(result => ({ ok: true as const, result, pageNumbers, chunk, index }))
          .catch(err => ({ ok: false as const, err, pageNumbers, chunk, index }))
      }))

      for (const s of settled) {
        if (!s.ok) {
          stillFailing.push({ chunk: s.chunk, index: s.index })
          continue
        }
        roomCarry = s.result.roomAtEnd || roomCarry
        if (statedGrandTotal == null && s.result.statedGrandTotal != null) statedGrandTotal = s.result.statedGrandTotal

        for (const raw of s.result.items) {
          const quantity = numOrNull(raw.quantity)
          const reconciled = reconcileRateAmount(quantity, numOrNull(raw.unitPrice), numOrNull(raw.amount))
          items.push({
            id: uid(),
            room: (raw.room || roomCarry || '').trim(),
            category: normalizeCategory(raw.category),
            label: (raw.label || '').trim(),
            description: (raw.description || '').trim(),
            quantity,
            width: dimOrNull(raw.width),
            height: dimOrNull(raw.height),
            length: dimOrNull(raw.length),
            unitPrice: reconciled.unitPrice,
            amount: reconciled.amount,
            discount: numOrNull(raw.discount),
            tax: numOrNull(raw.tax),
            status: raw.status === 'delivered' || raw.status === 'pending' ? raw.status : '',
            sourcePage: typeof raw.page === 'number' ? raw.page : null,
          })
        }
      }
    }
    pendingChunks = stillFailing
  }

  for (const { chunk } of pendingChunks) {
    chunkFailures.push({
      pages: chunk.map(p => p.page),
      message: 'The AI service is busy right now — please try again in a moment.',
    })
  }

  // The prompt above already tells the AI to skip administrative/summary rows
  // ("Subtotal", "Quote Value", "Installation Instruction & Setup Charges") and
  // a bare section title with no total of its own — but live testing showed a
  // model degraded onto the Qwen fallback does NOT reliably follow that, and it
  // imports them as fake products (seen live: "Quote Value" imported four times
  // over a 6-page document — once per section — plus "Curtain Setup"/"LCD
  // Panels"/"WiFi Setup" section titles each imported as their own item). Every
  // one of these is a small, fixed, recurring set of exact phrases in this
  // vendor's quotation format, so — same reasoning as isCoverIndexPage /
  // isRoomAllocationPage above — filtered here deterministically instead of
  // trusting any model's compliance with the skip instruction.
  // Normalizing to letters/digits only (no spaces/punctuation) before matching
  // means "Sub Total" and "Subtotal" hit the same set entry without needing
  // both spellings listed separately — this vendor's own templates print the
  // same phrase with inconsistent spacing/punctuation across documents.
  const normalizeForMatch = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '')
  const NON_PRODUCT_LABELS = new Set([
    'subtotal', 'quote value', 'grand total', 'total quote', 'total',
    'installation & setup', 'installation and setup',
    'installation & setup charges', 'installation and setup charges',
    'installation instruction & setup charges', 'installation instruction and setup charges',
    'curtain setup', 'lcd panels', 'wifi setup', 'automation setup', 'lightings',
    'galaxy elysia automation setup', 'terms & conditions', 'terms and conditions',
    'no discount applicable on wifi & camera material & accessories',
    'no discount applicable on wifi and camera material and accessories',
    'sd card charges extra',
    'material will not taken back once fitted',
    'material will not be taken back once fitted',
    // Standing Terms & Conditions text, printed near-verbatim on nearly every
    // page of every one of this vendor's quotations. The clause NUMBER in
    // front of each of these doesn't reliably attach to the sentence at the
    // row-clustering stage (confirmed live: with only a "starts with a
    // number" heuristic to catch these, "Taxes will be Extra" and this
    // vendor's standard damage/responsibility disclaimer leaked through as
    // fake products — the LATTER five times over, once per page). Matched
    // here by the sentence's own fixed wording instead, which is far more
    // reliable than depending on where a clause number happens to land.
    'taxes will be extra',
    'gst extra 18%',
    'quote validity 30 days',
    'payment 90% advance along with the the purchase order',
    'payment 100% advance along with the the purchase order',
    'wiring & cabling not in our scope it is to be done as per our specifications, by your team',
    'any supporting civing and/or carpentory and/or any such supporting works to be done by client side',
    'any supporting civil and/or carpentory and/or any such supporting works to be done by client side',
    'warranty period starts once material delivered at site',
    'warranty 3 years. warranty period starts once material delivered at site',
    'delivery: 10 -15 days after receipt of po with advance payment',
    'delivery: 15-20 days after receipt of po with advance payment',
    'courier and freight charges will be extra for delivery out of mumbai',
    'its client responsibility to take care of material, once its delivered. any physical damage or lost will be client responsibility',
    'warranty not covered for cable, adaptors, remote, relays and/or accessories supply with main product',
    'warranty deemed void for burnt goods, physical damage and damage due to voltage spickes',
    'five scenes per room free setup, addl. / changes scenes will be charged',
    'two scenes per room free setup, addtional / changes in scenes will be charged',
    'cost of the accessories will be charged extra',
    'cost of the accessories plug sockets, telephone point, tv point etc. will be charged extra',
    'remote cost will be extra',
    // A different, THIRD-PARTY sub-vendor's own quote can be embedded inside
    // this vendor's document (confirmed live: a Projector/Home Theatre quote
    // from a reseller, "For The Shop" — different letterhead, different
    // column layout entirely) with its own closing/admin boilerplate that
    // none of the patterns above (all tuned to this vendor's own standard
    // wording) ever match. Confirmed live: "INSTALLATION & CALIBIRATION
    // CHARGES" (this sub-vendor's own typo, kept verbatim — matching depends
    // on the exact printed spelling, not the correct one), "CABLES &
    // INTERCONNECTS AS PER ACTUALS", "WORK ORDER", and the closing
    // thank-you/signature block all got imported as phantom items with
    // every field "not found", since none of them are or ever were real
    // priced rows.
    'installation & calibiration charges',
    'installation & calibration charges',
    'cables & interconnects as per actuals',
    'work order',
    'taxes : included & freight charges as per actual',
    'thanks n regards',
    'yours faithfully',
    'for the shop',
    'authorized signatories',
  ].map(normalizeForMatch))
  // Recurring disclaimer STYLES rather than one fixed sentence — this vendor
  // reuses the same "No Discount applicable on <category> ..." template
  // across different product categories, so matched by its starting phrase
  // instead of adding every category's exact wording here one at a time.
  const NON_PRODUCT_PATTERNS = [/^no discount applicable/i, /^material will not/i, /^we hope that our above quotation/i]
  function isNonProductLabel(label: string): boolean {
    const t = label.trim()
    if (NON_PRODUCT_LABELS.has(normalizeForMatch(t))) return true
    return NON_PRODUCT_PATTERNS.some(re => re.test(t))
  }
  // A label that's nothing but digits (seen live: a row's own Sr or Qty
  // number landing in the label field instead of its real name — "HUB for
  // controlling All devices" imported as a bare "3") is never a real product
  // name in this domain, regardless of which document it came from.
  function isBareNumberLabel(label: string): boolean {
    return /^\d+$/.test(label.trim())
  }

  // Confirmed live on a document that only ever discussed switches, track
  // lights, and fiber optics: the extraction imported an entire fictional
  // "camera" section — brand names like "Dahua 4MP/8MP/32MP", "Twisted
  // Cables Coaxial", a "Zebeg Intelligent Doorbell" — none of which are
  // printed anywhere in the source PDF, garbled or otherwise. This isn't a
  // column-mislabeling mistake the prompt or verification pass can catch
  // (verifyChunk only re-checks the SAME chunk text it's handed, and if the
  // first pass already fabricated the row, a second pass re-reading the
  // same source text can fabricate right past it again); it's the model
  // inventing product identity outright, most likely under the local Qwen
  // fallback on noisy, ligature-broken source text (see the "TT: undefined
  // function" pdfjs warning this vendor's own PDFs can trigger).
  //
  // The one check no model choice affects: whether the label's own words
  // actually occur anywhere in the text this document was read from. A
  // genuinely garbled OCR misread of a real row still keeps most of its
  // real vocabulary intact (e.g. "Magnetic", "Track" survive even when the
  // rest of a label is mangled); a fabricated brand/product invents words
  // with zero relationship to anything on the page. Requiring a MAJORITY of
  // the label's significant words to appear literally in the source text
  // catches the fabricated case while tolerating a partially-garbled real
  // one — and a short 1-word label is never judged this way at all, since
  // one word alone (e.g. "HUB") is too little to safely conclude anything
  // from.
  const FABRICATION_STOPWORDS = new Set(['and', 'with', 'the', 'for', 'per', 'all', 'any', 'not', 'are', 'was', 'were', 'from', 'into', 'onto', 'only', 'also'])
  function significantWords(s: string): string[] {
    return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => w.length >= 3 && !FABRICATION_STOPWORDS.has(w))
  }
  const fullSourceText = pages.map(p => p.text).join('\n').toLowerCase()
  function isLikelyFabricated(label: string): boolean {
    const words = significantWords(label)
    if (words.length < 2) return false
    const matched = words.filter(w => fullSourceText.includes(w)).length
    return matched / words.length < 0.5
  }

  // Only a genuinely empty row (no label at all) is dropped — a row with a label
  // but a missing quantity/price is kept and flagged (see missing_quantity above),
  // never silently discarded just because one field wasn't found.
  const fabricatedItems: QuotationItem[] = []
  const validItems = items.filter(it => {
    if (!it.label || isNonProductLabel(it.label) || isBareNumberLabel(it.label)) return false
    if (isLikelyFabricated(it.label)) {
      fabricatedItems.push(it)
      return false
    }
    return true
  })
  const pagesProcessed = pages.map(p => p.page)
  const issues = validateItems(validItems, statedGrandTotal, totalPagesInPdf, pagesProcessed, chunkFailures)
  for (const it of fabricatedItems) {
    issues.push({
      itemId: it.id,
      kind: 'possible_fabrication',
      message: `"${it.label.slice(0, 60)}" doesn't match text anywhere in the source PDF and was excluded — likely invented, not misread. Check the PDF manually for this row.`,
    })
  }

  return { items: validItems, totalPagesInPdf, pagesProcessed, issues, statedGrandTotal }
}
