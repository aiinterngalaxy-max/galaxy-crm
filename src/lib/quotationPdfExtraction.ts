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
 * once per chunk, strictly one at a time.
 *
 * Only what the caller actually uses is extracted: Name/Qty/Rate/Amount,
 * plus width/height/length + description (needed to auto-detect a curtain
 * motor's track length) and Status (needed to auto-mark an item delivered
 * when the PDF states it). Room and Category were dropped — display never
 * showed them and no resolution/dispatch logic reads them — on the
 * reasoning that asking the AI for fields nothing downstream uses is pure
 * extra surface area for it to get wrong, with no offsetting benefit.
 *
 * Every numeric/text field is null/'' rather than 0/guessed when the PDF
 * doesn't state it — callers must render that as "not found," never treat
 * it as a real zero. A deterministic (non-AI) validation pass then checks
 * qty×rate against the stated amount, confirms every page was actually
 * read, and cross-checks a stated grand total against the line-item sum.
 */
import { callClaude } from './ai'

export interface Dimension { value: number; unit: string }

export interface QuotationItem {
  id: string
  label: string                     // verbatim item code/model + name/description
  description: string               // verbatim extra notes, '' if none
  quantity: number | null
  width: Dimension | null
  height: Dimension | null
  length: Dimension | null
  unitPrice: number | null
  amount: number | null
  status: 'delivered' | 'pending' | ''
  sourcePage: number | null
}

export interface ValidationIssue {
  itemId: string                    // '' for document-level issues
  kind: 'amount_mismatch' | 'missing_pages' | 'grand_total_mismatch' | 'missing_quantity' | 'chunk_failed'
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

interface SingleItemFallback {
  label: string
  quantity: number | null
  amount: number | null
  status: 'delivered' | 'pending' | ''
}
interface PageText { page: number; text: string; fallbackItems?: SingleItemFallback[] }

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
      const PRICE_LIKE = /\b\d{1,3}(?:,\d{3})+\b/

      // Company letterhead/contact/address block — repeats at the top of
      // EVERY page of this vendor's own document templates, worded slightly
      // differently page to page (the address wraps differently, and the
      // quote number/date change per document) — so matched by pattern here
      // rather than an exact string like NON_PRODUCT_LABELS uses for one-line
      // administrative phrases below. Gated on "never contains a price-like
      // number" so this can never, even in theory, discard a real row.
      const LETTERHEAD_PATTERNS = [
        /galaxy home automation llp/i,
        /experience center\s*:/i,
        /regd\.?\s*off\.?\s*:/i,
        /galaxy\.homeauto\.llp@gmail\.com/i,
        /www\.galaxyhomeautomation\.com/i,
        /^to\b/i,
        /^qt\.?\s*no\.?/i,
        /^quot\.?\s*no\.?/i,
        /^date\s*:/i,
        /^site\b/i,
        /^prepare(d)?\s+by\s*:?/i,
      ]
      const isLetterheadLine = (text: string): boolean => {
        const t = text.trim()
        if (!t || PRICE_LIKE.test(t)) return false
        return LETTERHEAD_PATTERNS.some(re => re.test(t))
      }

      const rowTexts = rows.map(row => {
        row.sort((a, b) => a.x - b.x)
        return row.map(it => it.str).join(' \t ')
      }).filter(t => !isLetterheadLine(t))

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

      // A row with neither a leading Sr number nor a price-like figure is
      // meaningless on its own — when one or more such lines sit directly
      // before the FIRST anchor row (Sr number + price on the same line) a
      // page ever has, they're virtually always the earlier part of that
      // one product's own Part Code/Description column, split across several
      // physical lines by column layout (seen live, a lone LCD-panel item:
      // "T1E-TPP01-Z T1E is a Smart Central Control Panel integrated" /
      // "(Built-in with Smart home gateway. Built-in Alexa voice" / "4
      // Gateway & control + Super Zigbee device compatibility + 1 33,950 45%
      // - 18,673- - 18,673- 1 Pending" / "Alexa) Group dimming system." —
      // four physical lines, one product, with the Sr number and every
      // numeric column landing on just the third — imported as no item at
      // all before this fix, since nothing in the first two lines gave the
      // AI any hint they belonged to the row two lines below). Folded here,
      // forward into that first anchor, for the same reason the backward
      // code-fragment merge above exists: the prompt's "don't split a
      // wrapped row" instruction already covers this, but isn't followed
      // reliably once more than one orphan line is involved.
      //
      // Deliberately scoped to ONLY the page's first anchor, not every one:
      // once a page has multiple products, a stray orphan line between two
      // anchors is at least as likely to be the PRECEDING anchor's own
      // trailing description (e.g. curtain page: "...Remote Control." right
      // after one motor row, right before the next row's own Sr+price) as it
      // is a lead-in to the row that follows — folding it forward there would
      // prepend one product's leftover description onto a completely
      // different product's label. That multi-item shape already extracts
      // correctly via the AI's own wrapped-description handling (confirmed
      // live), so it's left untouched; only the unambiguous "nothing but
      // header/code/description exists before this page's very first price"
      // case is resolved deterministically. Bounded to at most 6 accumulated
      // orphans so a page with no anchor at all doesn't get absorbed whole.
      const HEADER_WORDS = ['qty', 'rate', 'g.s.p', 'discount', 'description', 'part code', 'item description', 'status', 'sr.']
      const isHeaderLine = (text: string): boolean => {
        const t = text.toLowerCase()
        return HEADER_WORDS.filter(w => t.includes(w)).length >= 2
      }
      // Matches both a bare Sr digit (scanning the pre-merge lines) and the
      // already-labeled "Sr.N" form the merge below produces — the fallback
      // pass further down re-scans the POST-merge lines with this same
      // check, so it must still recognize an anchor it already relabeled.
      const isAnchorRow = (text: string): boolean => {
        const firstToken = text.trim().split(/\s+/)[0]
        return /^\d{1,3}$/.test(firstToken) && PRICE_LIKE.test(text)
      }
      const isBareInt = (s: string): boolean => /^\d{1,4}$/.test(s.trim())
      const looksAdministrative = (s: string): boolean => /subtotal|quote value|installation|terms\s*&?\s*conditions|^\d+\s|^for\s/i.test(s.trim())
      // A line whose every word is a table-header remnant (e.g. "Offer
      // (INR)", "Discount" on their own line, wrapped there purely by column
      // width) carries no product information — dropped from the fallback
      // label below so it doesn't read as noise prefixed to the real name.
      const HEADER_REMNANT_WORDS = new Set(['offer', 'discount', 'rate', 'amount', 'disc', 'entry', 'images', 'inr', 'gsp'])
      const isHeaderRemnant = (s: string): boolean => {
        const words = s.toLowerCase().replace(/[().]/g, '').trim().split(/\s+/).filter(Boolean)
        return words.length > 0 && words.every(w => HEADER_REMNANT_WORDS.has(w))
      }
      const finalTexts: string[] = []
      let orphans: string[] = []
      let sawAnchor = false
      for (const t of mergedTexts) {
        if (isAnchorRow(t)) {
          // orphans is only ever non-empty here pre-first-anchor (the else
          // branch below flushes it on every line once sawAnchor flips true).
          // When there IS a preceding orphan run, this row's own leading Sr
          // number now has a wall of merged header/label text in front of it
          // instead of sitting cleanly at the very start of the line — and on
          // this table's layout the Sr number lands AFTER the description,
          // immediately followed by Qty, unlike every other table in this
          // document where Sr comes BEFORE the label and Qty is the only bare
          // number after it. Left as a plain digit, that shape reads exactly
          // like "label, then one number = Qty" — a real live miss (a Qty-5
          // row extracted as Qty-2, the Sr digit read as Qty instead). Labeled
          // explicitly here so there's no digit left for the AI to guess the
          // role of.
          if (orphans.length === 0) {
            finalTexts.push(t)
          } else {
            const cols = t.split(' \t ')
            cols[0] = `Sr.${cols[0].trim()}`
            finalTexts.push([...orphans, cols.join(' \t ')].join(' '))
          }
          orphans = []
          sawAnchor = true
        } else if (!sawAnchor && !PRICE_LIKE.test(t) && !isHeaderLine(t) && orphans.length < 6) {
          orphans.push(t)
        } else {
          finalTexts.push(...orphans, t)
          orphans = []
        }
      }
      finalTexts.push(...orphans)
      const pageText = finalTexts.join('\n')

      // Deterministic per-page fallback: reconstructs EVERY anchor row on this
      // page directly from its own text — label, qty, amount, status —
      // bounded between its own neighboring anchors (or the page's header/
      // first administrative line at the ends) so a multi-item page's rows
      // never bleed into each other. Used in extractQuotationPdf ONLY when a
      // page's AI-extracted items come back completely empty (a genuine AI-
      // service outage, or the model missing every row on that page) — it
      // never overrides a page the AI DID return something for, since the
      // AI's own reading of a genuinely wrapped multi-line description is
      // still more reliable than this row-splitting heuristic. Reads
      // mergedTexts (pre-Sr-labeling) rather than finalTexts, since once
      // orphans are prepended above a merged line's own first token is no
      // longer the bare Sr digit this needs to skip.
      const anchorIndices = mergedTexts.map((line, i) => (isAnchorRow(line) ? i : -1)).filter(i => i >= 0)
      // The company letterhead/address/contact block wraps across several
      // physical lines (company name, address split over 2-3 lines, email,
      // website, "To <name> Date: ...", "M. <phone> Conf. <date>", "Site
      // Address ...", "Prepare by: ..."), and only the FIRST line of each
      // wrapped fragment carries a recognizable keyword — isLetterheadLine
      // above already strips those, but a bare continuation line like
      // "Mumbai 400 063." or "M. 98336 90660 Conf. 11/02/2026" has no
      // keyword of its own and slips through untouched. Rather than keep
      // enumerating fragment shapes, nothing before this page's own real
      // table header line (the first line naming 2+ column headers) is EVER
      // eligible as label content below — there is no legitimate product
      // information above a table's own header row.
      const headerLineIdx = mergedTexts.findIndex(line => isHeaderLine(line))
      const fallbackItems: SingleItemFallback[] = []
      for (let ai = 0; ai < anchorIndices.length; ai++) {
        const idx = anchorIndices[ai]
        const nextIdx = ai < anchorIndices.length - 1 ? anchorIndices[ai + 1] : mergedTexts.length
        const cols = mergedTexts[idx].split(' \t ')
        const labelParts: string[] = []
        // The gap between two anchors belongs to exactly ONE of them, never
        // both — assigned below as the trailing continuation of the anchor
        // BEFORE it (see the trailing loop), so only the page's very first
        // anchor collects any leading text of its own (from the header line
        // down to itself); every later anchor starts its label from its own
        // row, or the gap text would be duplicated onto both neighbors.
        if (ai === 0) {
          for (let j = headerLineIdx + 1; j < idx; j++) {
            if (!isHeaderLine(mergedTexts[j]) && !PRICE_LIKE.test(mergedTexts[j])) labelParts.push(mergedTexts[j])
          }
        }
        let quantity: number | null = null
        let amount: number | null = null
        let status: 'delivered' | 'pending' | '' = ''
        // cols[0] is this row's own leading Sr number — metadata, never label/data.
        for (const raw of cols.slice(1)) {
          const tok = raw.trim()
          if (!tok) continue
          if (/deliver/i.test(tok)) { status = 'delivered'; continue }
          if (/pending/i.test(tok)) { status = 'pending'; continue }
          if (/^\d{1,3}%$/.test(tok)) continue // discount — not needed for this fallback
          if (isBareInt(tok)) { if (quantity == null) quantity = Number(tok); continue }
          if (PRICE_LIKE.test(tok)) {
            const num = Number(tok.replace(/[^\d.]/g, ''))
            if (isFinite(num)) amount = num // last price-like token wins — the row's final Amount column
            continue
          }
          labelParts.push(tok) // still part of the wrapped label/description
        }
        // Trailing lines belong to THIS row only up to the next anchor or the
        // first administrative-looking line, whichever comes first — never
        // run past either, or one product's trailing description bleeds
        // into the next product's label.
        for (let j = idx + 1; j < nextIdx && !looksAdministrative(mergedTexts[j]); j++) {
          labelParts.push(mergedTexts[j])
        }
        const label = labelParts.filter(p => !isHeaderRemnant(p)).join(' ').replace(/\s+/g, ' ').trim()
        if (label && quantity != null) fallbackItems.push({ label, quantity, amount, status })
      }
      // Reverted to single-item-only: a real document was found where a
      // gap between two anchors is the FOLLOWING row's own leading wrap
      // (its code/description, exactly the T1E-style shape) rather than the
      // PRECEDING row's trailing continuation — the two shapes are
      // indistinguishable by position alone, so a page with more than one
      // anchor risks corrupting a real label. The single-anchor case has no
      // such ambiguity (there's only ever one direction to resolve) and
      // stays deterministically reliable.
      pages.push({ page: n, text: pageText, fallbackItems: anchorIndices.length === 1 ? fallbackItems : [] })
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
  page?: number; label?: string; description?: string
  quantity?: number; width?: RawDim | null; height?: RawDim | null; length?: RawDim | null
  unitPrice?: number; amount?: number; status?: string
}
interface ChunkReply {
  items: RawItem[]
  statedGrandTotal?: number | null
}

async function extractChunk(
  chunkText: string, pageNumbers: number[], totalPages: number, chunkIndex: number, totalChunks: number,
): Promise<{ items: RawItem[]; statedGrandTotal: number | null }> {
  const prompt = `You are extracting line items from a customer quotation PDF. This is chunk ${chunkIndex} of ${totalChunks}, covering pages ${pageNumbers.join(', ')} of a ${totalPages}-page document.

Only extract: product name, quantity, rate/unit price, and amount (plus a dimension when a curtain/track motor row states its track length, and a delivery status when the row explicitly states one). Nothing else — no room/area, no category, no discount, no tax.

SOURCE TEXT (each page marked "=== PAGE n ===", rows below it are columns separated by tabs, top to bottom):
${chunkText}

Return this exact JSON and nothing else:
{"items":[{"page":0,"label":"","description":"","quantity":null,"width":null,"height":null,"length":null,"unitPrice":null,"amount":null,"status":""}],"statedGrandTotal":null}

Field rules:
- page: the page number (from the "=== PAGE n ===" marker) this row's text appeared under.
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
  A row's code/description can ALSO wrap BEFORE its Sr number instead of after — on some tables the Sr number itself sits right next to Qty rather than right before the label. A real example that was extracted as no item at all before this rule existed:
    SOURCE:
      T1E-TPP01-Z T1E is a Smart Central Control Panel integrated
      (Built-in with Smart home gateway. Built-in Alexa voice
      Sr.4 Gateway & control + Super Zigbee device compatibility + 1 33,950 45% - 18,673- - 18,673- 1 Pending
      Alexa) Group dimming system.
    CORRECT (one item — every line here is the same row; "Sr.4" is an explicit label for the row's serial number, deliberately marked so it is never confused with the very next number, which is Qty): {"label":"T1E-TPP01-Z (Built-in Gateway & Alexa) T1E is a Smart Central Control Panel integrated with Smart home gateway. Built-in Alexa voice control + Super Zigbee device compatibility + Group dimming system.","quantity":1,"unitPrice":33950,"amount":18673}
  Whenever a token reads "Sr.<number>" (a period directly between "Sr" and the digits, no space), that number is ALWAYS the row's serial number, never its quantity — the quantity is a different, separate number elsewhere on the same row. This "Sr.<number>" token itself is never part of the label either — a real live miss put it straight into the label text ("GF-12M 12M 11GANG + 1FAN + 2 Sr.32 -11S +1FAN"). Drop it from the label entirely; it exists only to mark which number is the serial number.
- quantity: plain number, copied exactly as printed — never rounded/estimated. null if genuinely not stated for that row (never 0 as a stand-in for missing). Some quotations are category-level summaries (one row per category/setup, no per-unit quantity at all) — that's a legitimate null, not a defect.
- width/height/length: ONLY when the row states that specific dimension — {"value": <number>, "unit": "<unit exactly as printed, e.g. mm, ft, in, cm, m>"}, or null if not stated. length is the one to fill for a curtain/track motor row's track length.
- unitPrice vs amount — do not confuse these: unitPrice is a PER-UNIT rate, only ever set when the row also has (or implies) a quantity greater than 1 that it's a rate FOR — i.e. you can point to what one unit costs. amount is the row's bottom-line total/price as printed. If a row has only ONE price-like figure and no quantity (very common on category-summary rows like "Curtain Setup — 3,00,000"), that figure is the amount (a total), NEVER unitPrice — do not guess it's a per-unit rate just because it's the only number present. Only compute unitPrice = amount / quantity when quantity is explicitly stated and greater than 1 and no separate rate column exists.
- amount: the line's stated total/price, exactly as printed. null if not stated.
- status: "delivered" or "pending" only if the row explicitly states a delivery/fulfillment status (e.g. a Status/Delivery/Remarks column); "" otherwise — never guess or assume delivered.
- Skip rows that are not real line items — do not turn any of these into an item even though they appear in the source text: column/table headers ("Sr", "Description", "Qty", "Rate", "Amount", "Discount", "G.S.P.", etc.); a "Terms & Conditions" heading and every numbered clause under it; company letterhead/address/contact/date/quote-number lines; "Subtotal", "Installation Instruction & Setup Charges", "Quote Value", and standard-rate disclaimer lines; a bare section/category title with no total of its own. Do not skip a real line item just because it resembles one you already added, and do not skip a real item just because it has no stated price (see the quantity/amount null rules above) — every distinct product/service row must still produce an item.
- statedGrandTotal: only if THIS chunk's text contains an explicit grand/quotation total figure, else null.
- Before answering, re-scan this chunk's text once more: confirm every row produced an item and no numeric field was defaulted to 0 when it was actually missing.`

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
        'You are an expert at reading business documents and extracting structured line-item data exactly as printed, meticulous about not missing rows or numeric columns, and never paraphrasing text. Never invent values that are not present in the source text. Return ONLY a JSON object with no surrounding text or markdown.',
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
        statedGrandTotal: typeof p.statedGrandTotal === 'number' && isFinite(p.statedGrandTotal) ? p.statedGrandTotal : null,
      }
    } catch (err) {
      lastErr = err
      if (attempt < MAX_ATTEMPTS) await new Promise(r => setTimeout(r, 8000 * attempt))
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`Could not read pages ${pageNumbers.join(', ')} of the PDF.`)
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && isFinite(v) ? v : null
}

function dimOrNull(v: unknown): Dimension | null {
  if (!v || typeof v !== 'object') return null
  const d = v as RawDim
  if (typeof d.value !== 'number' || !isFinite(d.value)) return null
  return { value: d.value, unit: typeof d.unit === 'string' ? d.unit.trim() : '' }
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

// "Sr.<number>" is a synthetic marker this code itself inserts (see the
// Sr-labeling fix in readAllPages above) purely to stop the AI confusing a
// row's serial number with its quantity — it never legitimately appears in
// real product text, so stripping it here is a safe backstop for when the
// prompt instruction not to copy it into the label doesn't get followed
// (seen live: "GF-12M 12M 11GANG + 1FAN + 2 Sr.32 -11S +1FAN").
function stripSrMarker(label: string): string {
  return label.replace(/\bSr\.\d+\b/gi, '').replace(/\s+/g, ' ').trim()
}

// ─── Entry point ────────────────────────────────────────────────────────────────

export async function extractQuotationPdf(file: File): Promise<QuotationExtractionResult> {
  const { pages, totalPagesInPdf } = await readAllPages(file)
  if (!pages.length) throw new Error('No readable text found in that PDF')

  const chunks = buildChunks(pages)
  const items: QuotationItem[] = []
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

      const settled = await Promise.all(batch.map(({ chunk, index }) => {
        const chunkText = chunk.map(p => `=== PAGE ${p.page} ===\n${p.text}`).join('\n\n')
        const pageNumbers = chunk.map(p => p.page)
        return extractChunk(chunkText, pageNumbers, totalPagesInPdf, index + 1, chunks.length)
          .then(result => ({ ok: true as const, result, pageNumbers, chunk, index }))
          .catch(err => ({ ok: false as const, err, pageNumbers, chunk, index }))
      }))

      for (const s of settled) {
        if (!s.ok) {
          stillFailing.push({ chunk: s.chunk, index: s.index })
          continue
        }
        if (statedGrandTotal == null && s.result.statedGrandTotal != null) statedGrandTotal = s.result.statedGrandTotal

        for (const raw of s.result.items) {
          items.push({
            id: uid(),
            label: stripSrMarker((raw.label || '').trim()),
            description: (raw.description || '').trim(),
            quantity: numOrNull(raw.quantity),
            width: dimOrNull(raw.width),
            height: dimOrNull(raw.height),
            length: dimOrNull(raw.length),
            unitPrice: numOrNull(raw.unitPrice),
            amount: numOrNull(raw.amount),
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
  // same phrase with inconsistent spacing/punctuation across documents (seen
  // live: "Subtotal" on one page, "Sub Total" on another), and exact-string
  // matching on the raw text was silently missing the second form entirely.
  const normalizeForMatch = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '')
  const NON_PRODUCT_LABELS = new Set([
    'subtotal', 'quote value', 'grand total', 'total quote',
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
  ].map(normalizeForMatch))
  // Recurring disclaimer STYLES rather than one fixed sentence — this vendor
  // reuses the same "No Discount applicable on <category> ..." template
  // across different product categories (WiFi/Camera, Lights, and whatever
  // the next document's category turns out to be), so matched by its
  // starting phrase instead of adding every category's exact wording here
  // one at a time as each new document surfaces it.
  const NON_PRODUCT_PATTERNS = [/^no discount applicable/i, /^material will not/i]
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

  // Only a genuinely empty row (no label at all) is dropped — a row with a label
  // but a missing quantity/price is kept and flagged (see missing_quantity above),
  // never silently discarded just because one field wasn't found.
  const validItems = items.filter(it => it.label && !isNonProductLabel(it.label) && !isBareNumberLabel(it.label))

  // Deterministic single-item safety net (see readAllPages above): fires only
  // for a page that reduced to exactly one anchor row (fallbackItems has at
  // most one entry, by construction) AND has no item at all among everything
  // the AI actually returned — whether that's a genuine AI-service outage, a
  // chunk failure, or the model missing the row. Deliberately NOT generalized
  // to pages with several products: a real document showed the gap between
  // two anchors can belong to either neighbor depending on the row, which
  // this heuristic can't tell apart — never overrides or duplicates a real
  // AI result either way.
  for (const p of pages) {
    if (!p.fallbackItems?.length) continue
    if (validItems.some(it => it.sourcePage === p.page)) continue
    for (const fb of p.fallbackItems) {
      validItems.push({
        id: uid(),
        label: fb.label, description: '',
        quantity: fb.quantity,
        width: null, height: null, length: null,
        unitPrice: null, amount: fb.amount,
        status: fb.status,
        sourcePage: p.page,
      })
    }
  }

  const pagesProcessed = pages.map(p => p.page)
  const issues = validateItems(validItems, statedGrandTotal, totalPagesInPdf, pagesProcessed, chunkFailures)

  return { items: validItems, totalPagesInPdf, pagesProcessed, issues, statedGrandTotal }
}
