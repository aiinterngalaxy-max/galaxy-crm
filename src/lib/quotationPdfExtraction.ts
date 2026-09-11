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

export interface PageText { page: number; text: string }

// A typographic ligature glyph ("fi", "fl", "ff"...) can render as its OWN
// separate pdfjs text item at the same x-position as its neighbors, splitting
// an ordinary word like "Zero-fire" into three items ("Zero-", "fi", "re")
// that readAllPages's column-join (` \t `, below) then stitches together as
// "Zero- \t fi \t re" — a stray tab landing INSIDE a plain word, not between
// real table columns. Confirmed live: that stray tab defeated the "is this a
// plain-text line" checks further down (isColorListLine,
// isClosingSignatureLine, the prefix-merge's isTextOnlyShort), every one of
// which gates on "this line has no tab at all" specifically to avoid
// mistaking a genuine multi-column priced row for plain text — a row whose
// only "column break" is really a mid-word ligature split was silently
// falling through those checks as if it were a real multi-column row.
//
// Fixed narrowly, once, right where rows are joined, so every check below
// sees already-flattened text instead of each needing its own workaround.
// Only a KNOWN ligature token — not any short segment, which would risk
// swallowing a real short column value like a genuine "Sr" or "Qty" number —
// glued onto the fragment right before it (a ligature glyph is, by how
// typesetting substitution works, NEVER preceded by a space — it's always
// mid-word or word-initial, so this direction is unconditionally safe).
//
// What comes right AFTER the ligature token is genuinely ambiguous by text
// alone — confirmed live across two different real shapes: "speci" + "fi" +
// "cations" (same word, no space: "specifications") and "Wi" + "fi" +
// "Curtain Motor-" (ligature completes "Wifi", but "Curtain..." is a fresh
// word). Per-document x-coordinate gaps were tried and found unreliable
// here — these vendor PDFs are Google Sheets exports with embedded/subset
// fonts whose reported glyph widths don't correlate consistently with real
// rendered spacing (confirmed live: a should-be-zero gap measured LARGER
// than a should-be-real-space gap on the same page). The one signal that
// held up on every confirmed case instead: a ligature glyph is always
// lowercase, so if the very next fragment also starts lowercase it's
// continuing the SAME word (glue, no space); a fragment starting uppercase
// is always a fresh word within the same text flow (glue away the artifact
// tab regardless — it was never a real column break — but join with a
// space, not a tab).
//
// A third case caught live on a lighting-table row ("Fume pro" / "ff" /
// "12" / "9" / "-" / "950" / ...): the fragment right after the ligature
// can also be a genuine NEW TABLE COLUMN (a bare number/price/placeholder,
// not a word at all) — merging that in as if it were more label text would
// swallow a real Watt/Qty/Rate value into the product name. Column-shaped
// fragments are left exactly where they were, tab and all — only the
// ligature token itself (never the column after it) gets pulled into the
// label.
const LIGATURE_TOKENS = /^(ffi|ffl|fi|fl|ff)$/i
const LOOKS_LIKE_COLUMN_VALUE = /^[\d.,%-]+\s*[a-z]?$/i
function flattenLigatureTabs(text: string): string {
  const parts = text.split(' \t ')
  if (parts.length < 2) return text
  let result = parts[0]
  let i = 1
  while (i < parts.length) {
    const part = parts[i].trim()
    // Same-document, same-product check as "Zerofire" above, just with a
    // literal hyphen character rendered as its own glyph before the
    // ligature ("Zero-" / "fi" / "re 8-key switches" — confirmed live,
    // Deepak Chunda's and Narayan's quotations print this SAME product
    // name hyphenated where Altaf's and others print it unhyphenated).
    // Requiring the fragment before the ligature to end in a letter OR a
    // hyphen (not just a letter) catches this too — a trailing hyphen is
    // never anything but a compound word continuing.
    const prevEndsInLetter = /[A-Za-z-]$/.test(result)
    if (LIGATURE_TOKENS.test(part) && prevEndsInLetter) {
      const nextRaw = parts[i + 1]
      const nextTrimmed = nextRaw?.trim()
      if (nextTrimmed !== undefined && /^[a-z]/.test(nextTrimmed)) {
        result += part + nextRaw
        i += 2
      } else if (nextTrimmed !== undefined && LOOKS_LIKE_COLUMN_VALUE.test(nextTrimmed)) {
        result += part
        i += 1
      } else {
        result += part + (nextRaw !== undefined ? ' ' + nextRaw : '')
        i += 2
      }
      continue
    }
    result += ' \t ' + parts[i]
    i++
  }
  return result
}

// Exported for the Stage-1 diagnostic/regression harness
// (src/lib/__tests__/quotationPdfExtraction.stage1.test.ts) — lets it inspect
// the deterministic row-clustered output directly, with no AI call involved,
// against real sample PDFs. Not used anywhere in the app itself.
export async function readAllPages(file: File): Promise<{ pages: PageText[]; totalPagesInPdf: number }> {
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
        return flattenLigatureTabs(row.map(it => it.str).join(' \t '))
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

      // This vendor's Elysia table has a "Colors" column ("Black / White /
      // Grey / Gold") that's the SAME fixed list on nearly every row and
      // wraps onto its own line(s) — landing, by plain visual position,
      // physically BETWEEN a product label's own wrapped fragments (label
      // starts before the row's numbers, a color line, more label after).
      // Confirmed live across THREE separate documents (Deepak Chunda's,
      // Narayan's, a milder case in Altaf's and Jimir Shah's): with that
      // color-line "wall" sitting in the middle, the model loses track of
      // which numbered row a label fragment belongs to and attaches it to
      // the WRONG one — "Composite Switch" (the real tail of "Galaxy
      // Intelligent Dimming Switch With 2 Way") ending up glued onto a
      // completely different row's Sr number instead. The prompt already
      // has an explicit instruction against exactly this ("never let text
      // drift from one row's wrap into a neighboring row's"), but a rule the
      // model can still get wrong under real-world noise isn't as reliable
      // as removing the noise itself — color isn't even a field this
      // pipeline captures downstream (Elysia color defaults to Grey and is
      // picked by staff in the review step regardless), so there's nothing
      // lost by dropping these lines entirely rather than trying to merge
      // them in usefully.
      const COLOR_WORDS = /^(black|white|grey|gray|gold|silver|brown|blue|red|orange)$/i
      const isColorListLine = (text: string): boolean => {
        const t = text.trim()
        if (!t || t.length > 40 || /\d/.test(t) || t.includes('\t')) return false
        const tokens = t.split(/[\s/,&]+/).filter(Boolean)
        return tokens.length > 0 && tokens.every(tok => COLOR_WORDS.test(tok))
      }

      const rowTextsFiltered = rowTextsRaw.filter(t => !isLetterheadLine(t) && !isTermsClauseLine(t) && !isClosingSignatureLine(t) && !isColorListLine(t))

      // A table-header word can wrap so narrowly it splits into two separate
      // pdfjs text items ("Discount" prints as "Discoun" then a lone trailing
      // "t") — and that single leftover letter's y-position can fall within
      // Y_TOLERANCE of a COMPLETELY UNRELATED row below the header, not the
      // rest of "Discount" itself. Confirmed live (Jimir Shah's Curtain Setup
      // table): the header's stray "t" landed on the very same row as "Wifi
      // Curtain Motor- GS/CM/001" — a genuine label prefix line two rows
      // below the header — producing a fake extra tab-separated column that
      // then defeated the prefix-merge's own "is this a plain text line"
      // gate further down (isTextOnlyShort, which requires NO tab at all,
      // same reasoning as flattenLigatureTabs above), leaving the row's own
      // real product name permanently orphaned above its Sr number instead
      // of merged into it. Unlike flattenLigatureTabs (which reattaches a
      // KNOWN ligature glyph to the word it split from), there is no word to
      // reattach this to — it split from a header two physical rows away —
      // so it's dropped outright. Safe specifically because a genuine
      // one-letter table column never appears alone on a row that also has
      // no price-like number anywhere on it (every real priced row's last
      // column is a price/percentage, never a bare letter); gating on that
      // keeps this from ever touching an actual priced data row.
      const isStrayHeaderLetterCol = (cols: string[]): boolean =>
        cols.length >= 2 && /^[a-z]$/.test(cols[cols.length - 1].trim()) && !PRICE_LIKE_FOR_LETTERHEAD.test(cols.join(' '))
      // The isColorListLine filter above only ever catches a Colors-column
      // value sitting ENTIRELY ALONE on its own line — it explicitly bails
      // on anything with a tab in it. Confirmed live (Nishit's quotation):
      // Sr.1's own real label prefix ("Zero-fire 4 -key switch") happens to
      // land at the EXACT same Y position as its row's own "Black / White /"
      // Colors-column text, clustering them into ONE tab-joined 2-column
      // line ("Black / White / \t Zero-fire 4 -key switch") — unlike every
      // other confirmed case in this file, where the Colors text sits on
      // its own separate line. A tab-joined line can never pass
      // isTextOnlyShort either (same "no tab at all" gate every prefix/
      // suffix/trailing-run merge shares), so this line — and its matching
      // suffix line below ("Grey / Gold \t (4-way load control)") — could
      // never be merged into Sr.1's row by anything downstream, leaving Sr.1
      // with a completely EMPTY label instead of just a truncated one.
      // Recognized narrowly: when a tab-joined line's FIRST column passes
      // the exact same Colors-vocabulary check isColorListLine already uses
      // (just without its own no-tab gate), that column is dropped and the
      // remaining column(s) rejoined — turning the line back into an
      // ordinary tab-less text line the existing merges can pick up
      // normally, the same "color isn't captured downstream anyway, nothing
      // lost by dropping it" reasoning as the standalone-line filter above.
      const isColorListToken = (text: string): boolean => {
        const t = text.trim()
        if (!t || t.length > 40 || /\d/.test(t)) return false
        const tokens = t.split(/[\s/,&]+/).filter(Boolean)
        return tokens.length > 0 && tokens.every(tok => COLOR_WORDS.test(tok))
      }
      const rowTexts = rowTextsFiltered.map(t => {
        if (!t.includes(' \t ')) return t
        const cols = t.split(' \t ')
        if (isStrayHeaderLetterCol(cols)) return cols.slice(0, -1).join(' \t ')
        if (cols.length >= 2 && isColorListToken(cols[0])) return cols.slice(1).join(' \t ')
        return t
      })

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
      // A candidate line for the prefix/suffix merges below must have NO
      // tab at all — tried, once, loosening this to allow a tab as long as
      // every segment was pure letters with no digit (meant to catch "MAIN
      // DOOR LOCK \t with Face", two wrapped words of one phrase split by a
      // spurious tab — see readAllPages' row-clustering, which can't tell a
      // genuine second column from two words with a slightly bigger gap
      // between them). Reverted before shipping: confirmed live across
      // MULTIPLE documents, that same loosened rule just as happily
      // absorbed genuine multi-column table HEADERS that happen to have no
      // digits either ("Offer \t (INR)", "Description \t Model No \t Watt
      // \t Body Size") into the very next row's label — a far more common
      // and more damaging failure than the one row it was meant to fix.
      // Nothing here distinguishes "two words of one continuing phrase"
      // from "two unrelated header cells" without a header-vocabulary
      // denylist this vendor's documents don't hold still for — safer to
      // leave a rare, cosmetic "missing half its prefix" row (still
      // correctly priced, just a shorter name) than corrupt many real
      // product names with header noise.
      function looksLikeCodeFragment(text: string): boolean {
        const t = text.trim()
        if (!t || t.length > 40) return false
        if (PRICE_LIKE.test(t)) return false
        const firstToken = t.split(/\s+/)[0]
        if (/^\d{1,3}$/.test(firstToken)) return false // a fresh Sr number, not a fragment
        return t.includes('+') && /\d/.test(t)
      }
      // A row's description can wrap onto its OWN line entirely separate from
      // its numeric columns, leaving the numeric line with no label token
      // anywhere on it at all — confirmed live (Altaf's WiFi/Camera page,
      // even across all 3 independent extraction passes converging on the
      // same failure): "5 MP Wifi Camera with 2 way Audio," on one line,
      // "1  3  5400  -  16,200  -" bare on the next, "with Motion Detector,
      // Night Detector" wrapping below that. Unlike the code-fragment case
      // above (a short trailing spec fragment), here the model has literally
      // no label text on the numeric row's own line to attach to a name with
      // — no prompt instruction fixes that, there's nothing there to read.
      // Merged deterministically: a line whose EVERY column is a bare number
      // or a "-" placeholder (no real words at all) is pulled onto the
      // immediately preceding line, tab-separated so it still parses as a
      // normal multi-column row afterward. Only when that preceding line
      // doesn't already have a price of its own — a per-room breakdown row
      // (the OTHER shape that can look "all numeric") always rides on the
      // SAME line as its row's own already-complete price, never a lone line
      // after one, so gating on "previous line has no price yet" doesn't
      // catch those by mistake.
      function isPureNumericRow(t: string): boolean {
        const cols = t.split(' \t ').map(c => c.trim()).filter(Boolean)
        if (cols.length < 2) return false
        return cols.every(c => /^[-\d.,%]+$/.test(c))
      }
      // The isPureNumericRow merge above is gated on "previous line has no
      // price of its own yet" — meant to distinguish a real wrapped LABEL
      // (which never has a price) from a per-room breakdown row that already
      // rides on its own priced line. But the table's own COLUMN HEADER row
      // also, by definition, never has a price — confirmed live (Sunil
      // Patil's quotation): the header row ("Sr. Products Item Description
      // Qty Rate Amount (INR)") sits directly above the document's one real
      // product row, whose own numeric columns happened to land on their OWN
      // separate visual line ("1  1  10500  10,500", no label text of its
      // own — same "Sr swapped to column 1" shape as the Altaf camera case
      // above). Nothing before this fix distinguished that from a genuine
      // wrapped-label case, so the merge glued the real product's entire
      // priced row onto the header text instead — producing one combined
      // line that reads as pure column-header vocabulary, which is exactly
      // what extractChunk's own prompt is told to skip ("Skip rows that are
      // not real line items: column/table headers") — silently discarding
      // the one real row in the whole document.
      // Recognized narrowly: a candidate previous line whose columns are
      // ALL (or all but one, allowing for a stray split fragment) individual
      // header vocabulary words/phrases for this vendor's tables. A genuine
      // product-name label line is always real prose, never a sequence of
      // bare column captions, so this can't mistake one for the other.
      const HEADER_COLUMN_WORDS = /^(sr\.?|products?|item\s*description|description|part\s*code|model\s*no\.?|images?|product\s*image|colors?|qty\.?|rate|rate\s*after|after|discount|disc\.?(\s*offer)?|offer|g\.?s\.?p\.?|amount(\s*\(inr\))?|watt|body\s*size|panels?|module|touch|rooms?|division|quotation)$/i
      function isHeaderRowLine(t: string): boolean {
        if (!t.includes(' \t ')) return false
        const cols = t.split(' \t ').map(c => c.trim()).filter(Boolean)
        if (cols.length < 2) return false
        const headerLike = cols.filter(c => HEADER_COLUMN_WORDS.test(c)).length
        return headerLike >= cols.length - 1
      }
      const mergedTexts: string[] = []
      for (const t of rowTexts) {
        if (mergedTexts.length > 0 && looksLikeCodeFragment(t)) {
          mergedTexts[mergedTexts.length - 1] += ' ' + t.trim()
        } else if (mergedTexts.length > 0 && isPureNumericRow(t) && !PRICE_LIKE.test(mergedTexts[mergedTexts.length - 1]) && !isHeaderRowLine(mergedTexts[mergedTexts.length - 1])) {
          mergedTexts[mergedTexts.length - 1] += ' \t ' + t.trim()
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
      // Exact match on a lone "-" (this vendor's placeholder for an empty
      // currency-symbol cell), never a substring check — confirmed live on
      // Altaf's quotation: "c.includes('-')" flagged "(4-way scenario + 4-way"
      // as the start of the price section purely because "4-way" contains a
      // hyphen, landing priceIdx three columns too early. That cut off the
      // candidate-number search before it ever reached the row's real Qty
      // column, so the Sr-disambiguation label below never applied — the
      // exact row whose bare "8" (its own Sr number) then got read as Qty
      // instead of the real, later "3". Any hyphenated word in a label/
      // description ("Zero-fire", "Wi-Fi", "Multi-way"...) triggered the same
      // false positive, silently disabling this safeguard for very common
      // product names.
      const isPriceish = (c: string): boolean => c.trim() === '-' || PRICE_LIKE.test(c)
      const isNumericColumn = (c: string): boolean => /^\d{1,4}\s*w?$/i.test(c.trim())
      const pageTextSoFar = mergedTexts.join('\n')
      const hasWattColumn = /\bwatt\b/i.test(pageTextSoFar) && /\bqty\.?\b/i.test(pageTextSoFar)
      // The PRICE_LIKE-only gate below used to be the sole trigger for this
      // whole Sr/Qty labeling pass — confirmed live (Lalaram's Curtain Setup
      // table): Sr.10's own row ("extra Curtain Track (Ft.)", Qty 2, Rate
      // 480, Amount 960) has EVERY number under 1,000 — no comma-grouped
      // amount anywhere on its line at all — so PRICE_LIKE never matched it,
      // and the row was returned completely untouched: no "Sr." prefix, no
      // Qty labeling, invisible to every downstream prefix/suffix/trailing-
      // run merge that keys off that "Sr.N \t" shape. Its own prefix line
      // ("extra Curtain Track (Ft.)") and suffix line ("Straight tabular")
      // were left dangling, and its bare leading "10" got swallowed into
      // Sr.9's own trailing-run walk instead (Sr.9 has the identical prefix
      // text one row up, so nothing there told the two apart).
      // This vendor's own price cells always carry a lone "-" placeholder
      // column even when the actual number has no comma (confirmed on the
      // very same row: "- \t 800 \t - \t 40% \t - \t 480 \t - -"), so
      // checking every column with the SAME isPriceish helper already used
      // just below (which already treats a lone "-" as price-like) catches
      // this shape without loosening the gate to match on bare numbers
      // alone — a genuinely unrelated line (room-allocation echoes, table
      // captions) never carries this vendor's own currency placeholder.
      // Populated below whenever a row's real Qty was left deliberately bare
      // because its only other numeric candidate looked like an implausible
      // Qty (see looksLikeImplausibleQty's own comment) — the row's own real
      // Qty in that exact shape isn't missing, it's sitting on its own
      // separate orphaned line further down the page (confirmed live,
      // Manoj Bokadia's WiFi Setup table, Sr.1: Rate 5400 immediately after
      // Sr.1 looks like a plausible-position Qty candidate and is correctly
      // left bare, while the row's real Qty, 4, prints on its own bare line
      // between this row's own trailing suffix ("Night Detector") and the
      // next row). The trailing-run walk below uses this set to tell that
      // shape apart from an ordinary per-room quantity echo digit (Ruchir's
      // "isBareRoomNumber" case just below it), which must still be dropped,
      // not captured, since in that case the row already has a real Qty of
      // its own from its own numeric line.
      const orphanQtyEligibleSrNumbers = new Set<string>()
      const finalPageLines = mergedTexts.map(line => {
        if (!PRICE_LIKE.test(line) && !line.split(' \t ').some(c => isPriceish(c))) return line
        let cols = line.split(' \t ')
        // A label that wrapped onto its OWN line with no numeric columns
        // at all — the isPureNumericRow merge above pulls that bare
        // numeric row up onto the SAME line as its label, which is
        // exactly right for keeping the row intact, but puts the row's
        // own Sr number at column 1 instead of column 0 (the label sits
        // in front of it now) — confirmed live (Altaf's WiFi Camera row:
        // "5 MP Wifi Camera with 2 way Audio, \t 1 \t 3 \t 5400 \t ...").
        // Every check below, and everything downstream that keys off a
        // "Sr.N \t label" prefix (the prefix/suffix merges, the Sr-vs-Qty
        // disambiguation itself), assumes column 0 IS the Sr number —
        // normalized back to that shape here, once, rather than teaching
        // every one of those separate checks about a second column order.
        // Safe specifically because a genuine Sr-first row always has a
        // numeric column 0 by definition; this only ever fires when
        // column 0 is text AND column 1 looks like the row's real Sr
        // number, which no ordinary row shape produces.
        if (cols.length > 1 && !isNumericColumn(cols[0]) && isNumericColumn(cols[1])) {
          cols = [cols[1], cols[0], ...cols.slice(2)]
        }
        let priceIdx = cols.findIndex(c => isPriceish(c))
        if (priceIdx === -1) priceIdx = cols.length
        const candidateIdxs: number[] = []
        for (let i = 0; i < priceIdx; i++) {
          if (isNumericColumn(cols[i])) candidateIdxs.push(i)
        }
        // Confirmed live (Manoj Bokadia's WiFi Setup table): a row whose own
        // real Qty sits on a separate, orphaned line elsewhere on the page
        // prints a bare "-" placeholder immediately after its own Sr digit
        // where a second numeric candidate would normally be — that "-"
        // itself matches isPriceish, so priceIdx lands one column early and
        // the scan above only ever finds the lone Sr digit. Labeling that
        // single candidate was tried unconditionally first and reverted:
        // confirmed live to also relabel an unrelated stray digit sitting
        // in front of a "Subtotal"/administrative row, or a per-room
        // quantity echo digit, as a fake "Sr.N" on two other documents —
        // both of those cases have real TEXT immediately after the digit
        // (the admin row's own label, or nothing at column 1 at all),
        // never a bare, literal "-" standing alone. Gating on column 1
        // being EXACTLY "-" (not just isPriceish, which "8,900-" or a
        // trailing dash spacer also satisfies) narrows this to just the
        // shape actually confirmed safe: a real product row's Sr digit
        // directly followed by an empty placeholder column, nothing else.
        const hasOrphanedQtyPlaceholder = candidateIdxs.length === 1 && candidateIdxs[0] === 0 && cols[1]?.trim() === '-'
        if (candidateIdxs.length < 2 && !hasOrphanedQtyPlaceholder) return line
        if (hasOrphanedQtyPlaceholder) {
          cols[0] = `Sr.${cols[0].trim()}`
          return cols.join(' \t ')
        }
        if (hasWattColumn) {
          // Label every candidate except the LAST (which, by this table's own
          // column order, is always the real Qty) — a leading one at position
          // 0 is Sr, any others are Watt.
          for (let k = 0; k < candidateIdxs.length - 1; k++) {
            const idx = candidateIdxs[k]
            cols[idx] = idx === 0 ? `Sr.${cols[idx].trim()}` : `Watt:${cols[idx].trim()}`
          }
        } else if (candidateIdxs[0] === 0 && candidateIdxs.length === 2) {
          // No genuine Watt column on this page. Originally this only ever
          // labeled the leading Sr number, leaving the real Qty bare on the
          // (untested) assumption the model would reliably tell it apart from
          // the price columns on its own — confirmed live NOT reliable
          // (Altaf's quotation, 6 repeated calls on the same row at
          // temperature 0): roughly half the time the model read the leading
          // digits of the list-price column instead ("10,400" → quantity 10,
          // "16,400" → quantity 16) — a systematic misreading, not random
          // noise, so re-running the extraction more times doesn't fix it;
          // only removing the ambiguity does. Labeling BOTH ends — Sr at the
          // front, the real Qty right after it — leaves nothing for the model
          // to guess between.
          //
          // Deliberately restricted to EXACTLY 2 candidates. A real regression
          // (also confirmed live, same document, a different table): a row
          // with THREE candidates — Sr, the real Qty, AND a bare-number Rate
          // with no comma grouping ("1 3 5400 - 16,200 -": Sr=1, Qty=3,
          // Rate=5400) — had this same "last candidate is Qty" logic grab the
          // RATE instead, mislabeling it "Qty.5400" and corrupting the row
          // outright. With 3+ candidates there's no reliable way to tell
          // which is the real Qty from shape alone (this is exactly the
          // "Wardrobe sensor" ambiguity the Watt-column check above already
          // has to guard against) — safer to label only the unambiguous Sr
          // and leave the rest bare, same as before this fix, than to guess
          // wrong with false confidence.
          cols[0] = `Sr.${cols[0].trim()}`
          // Confirmed live, a DIFFERENT shape from the 3-candidate case just
          // above (Manoj Bokadia's WiFi Setup table): Sr.1's own row
          // ("5 MP Wifi Camera...") has exactly 2 candidates too — Sr and
          // what LOOKS like Qty by position — but the row's real Qty (4)
          // isn't on this line at ALL; it sits on its own standalone line
          // further down the page (this vendor's own layout quirk for this
          // table), and what this code reads as "the real Qty" is actually
          // the Rate ("5400"), immediately followed by "-" and the real
          // Amount (21,600 = 4 x 5,400) with nothing else on the line to
          // suggest otherwise. Labeling it "Qty.5400" doesn't just leave
          // ambiguity — it actively corrupts the row with a quantity no
          // real order would ever place (nobody orders 5,400 units of one
          // line item; every genuine Qty confirmed across every fixture in
          // this file's history stays under 50). A candidate this large is
          // far more likely to be a misplaced Rate than a real Qty, so it's
          // left bare instead of mislabeled — same "leave ambiguous rather
          // than guess wrong" fallback as the 3-candidate case, just keyed
          // off plausible magnitude instead of candidate count.
          const looksLikeImplausibleQty = Number(cols[candidateIdxs[1]].trim().replace(/\D/g, '')) >= 1000
          if (!looksLikeImplausibleQty) cols[candidateIdxs[1]] = `Qty.${cols[candidateIdxs[1]].trim()}`
          else orphanQtyEligibleSrNumbers.add(cols[0].replace(/^Sr\./, '').trim())
        } else if (candidateIdxs[0] === 0) {
          cols[0] = `Sr.${cols[0].trim()}`
        }
        return cols.join(' \t ')
      })

      // A short standalone text line sitting immediately BEFORE a row whose
      // Sr number was just labeled is almost always that row's own wrapped
      // label PREFIX, not an unrelated line — confirmed live (Deepak
      // Chunda's and Narayan's quotations): "Galaxy Intelligent Dimming" on
      // its own line, directly above "Sr.2  Switch With 2 Way  Qty.1  ...",
      // is the front half of that row's real name ("...Dimming Switch With
      // 2 Way..."). Folded deterministically into the row's own label column
      // (right after Sr) instead of leaving it to the model to notice a
      // one-line lookback on its own — same reasoning as every other
      // "confirmed live, prompt instructions alone aren't reliable enough"
      // fix in this file. Only a forward merge (a line's fate decided by
      // what follows it, not what preceded it) needed a second pass here,
      // since Sr labeling above had to run first to know which lines are
      // real row starts.
      //
      // Gated on the line NOT already sitting right after another completed
      // row — a real regression caught before shipping: the SAME row's own
      // trailing fragment ("Composite Switch", the back half of "...Switch
      // With 2 Way Composite Switch") sits between Sr.2's row and Sr.6's
      // row, and without this guard got grabbed as Sr.6's PREFIX instead —
      // deterministically wrong every time, worse than leaving it ambiguous
      // for the model (which got it right roughly half the time on its
      // own). A trailing fragment like that is left unmerged here rather
      // than guessed at: attaching it to the wrong row with false confidence
      // is worse than an occasional real miss.
      //
      // That guard is overridden when the row's OWN label reads as
      // obviously incomplete — empty, starting lowercase, or starting with
      // an unclosed "(" — confirmed live (Altaf's, Deepak Chunda's and
      // Narayan's Elysia tables): "8  (4-way scenario + 4-way  3  -  16,400
      // ...", whose real name is "Zero-fire 8-key switches (4-way scenario
      // + 4-way load control)", sits directly after Sr.6's own already-
      // complete row — the exact position the guard normally blocks — yet
      // here the preceding text-only line genuinely IS this row's prefix,
      // not a neighbor's stray trailing fragment. The distinguishing
      // signal: the Composite Switch regression's row already read as a
      // complete, capitalized product name on its own; a row that visibly
      // can't stand on its own (nothing before a lowercase word or a "(")
      // needs a prefix from somewhere, and the immediately preceding line
      // is by far the likeliest source.
      // A row whose Sr number sits with NOTHING between it and its Qty
      // marker (the Sr-vs-Qty disambiguation above labels the very next
      // column "Qty." unconditionally once it finds two numeric candidates
      // — it never checks whether a real label column exists in between)
      // has no label text on its own line at all; its real name is
      // entirely on the lines wrapped around it — confirmed live (Altaf's
      // "HUB for controlling All" / Sr.19 / "devices"). Reading the label
      // straight off next's own column would see "Qty.2" and wrongly read
      // that as a complete, capitalized label needing no prefix — checked
      // for explicitly, same treatment as a genuinely empty label.
      //
      // A row's prefix can itself span MORE than one wrapped line —
      // confirmed live (Abhay's Curtain Setup table): "Tabular Curtain
      // Motor" and "GS/CM/003 (Upto 10ft" both sit above Sr.5's own numeric
      // row, in that order, and both belong to its name. A single
      // one-line lookback only ever caught the closer of the two — by the
      // time it re-examined "Tabular Curtain Motor", "GS/CM/003 (Upto 10ft"
      // had already been folded into Sr.5 and consumed, leaving "Tabular
      // Curtain Motor" with no Sr-prefixed `next` to attach to and
      // stranding it as its own phantom row. Walking backward from each Sr
      // row instead — absorbing consecutive qualifying lines one at a time
      // and re-evaluating the guards against the label as it grows — keeps
      // catching a chain of any length, not just the last link.
      // The FIRST hop is always attempted (same as the original single-line
      // merge, which never needed a "does this still look incomplete"
      // excuse). Every hop AFTER that is gated on the label still being
      // genuinely unresolved — empty, or carrying an unmatched "(" — not on
      // whatever the label happens to start with. Two real regressions
      // caught before shipping made that distinction necessary:
      // (1) a lone table-header fragment ("Discount", stray "Disc./Amount"
      // column text wrapping onto its own line) sat directly above a
      // multi-line Fiber Optics description and kept getting swept in
      // alongside it under a looser "just keep going" rule; (2) worse, on
      // Altaf's Curtain Setup page, a line that actually belongs to the
      // ROW ABOVE as ITS suffix ("Manual / Remote Control.", the tail of
      // "...Automation in built / Manual / Remote Control." describing the
      // Wifi Curtain Motor two rows up) got wrongly walked into the NEXT
      // row's prefix instead ("Motor Controller Double"), because after
      // absorbing one line that row's label already started with "("
      // (a balanced, already-closed "(WARRANTY 2 YEARS)" aside, not a
      // genuine unclosed one) and the old rule kept that "starts with an
      // open paren" as license to keep grabbing. Checking the ACTUAL
      // open/close count — not just the first character — fixes both: a
      // label that's simply complete after one hop stops there, and a
      // truly still-open parenthetical (like Sr.5's "GS/CM/003 (Upto
      // 10ft") keeps pulling in the line before it exactly as intended.
      const hasUnmatchedOpenParen = (s: string): boolean => {
        const opens = (s.match(/\(/g) || []).length
        const closes = (s.match(/\)/g) || []).length
        return opens > closes
      }
      // The unmatched-paren continuation check above is necessary but not
      // sufficient on its own — confirmed live, a DIFFERENT Curtain Setup
      // row (Altaf's Sr.2, "Wifi Curtain Motor- GS/CM/001(Upto 10ft..."):
      // its "(" genuinely never closes by walking backward at all — the
      // closing half only ever arrives later, from the FORWARD suffix pass
      // — so the unmatched-paren check alone kept licensing "just one more
      // hop" past the two real prefix lines and swept in two actual
      // column-header fragments behind them ("Discount", a stray "Disc./
      // Amount" header wrap, then "Bedroom", a stray room-column header
      // wrap). Every confirmed real prefix chain in this vendor's documents
      // — including the multi-line Tabular Curtain Motor case this whole
      // walk exists for — has needed at most 2 hops, so a hard cap at 2
      // stops that runaway without touching any confirmed-needed case.
      const MAX_PREFIX_HOPS = 2
      const consumedByPrefix = new Set<number>()
      for (let i = 0; i < finalPageLines.length; i++) {
        if (!/^Sr\.\d+\s*\t/.test(finalPageLines[i])) continue
        const cols = finalPageLines[i].split(' \t ')
        if (/^Qty\.\d/.test((cols[1] ?? '').trim())) cols.splice(1, 0, '')
        // A row whose label column started out completely EMPTY (nothing at
        // all between its Sr number and its Qty/price columns — confirmed
        // live, Jimir Shah's Curtain Setup table: "Sr.2" sits directly next
        // to "Qty.5" with no label text of its own on that line) has the
        // strongest possible "still needs a prefix" signal there is — unlike
        // the ordinary hop>0 case below, there's no risk of over-absorbing a
        // decorative aside onto an ALREADY-substantial name, because there
        // was never any substantial name here to begin with.
        const labelStartedEmpty = (cols[1] ?? '').trim().length === 0
        let j = i - 1
        let hops = 0
        while (j >= 0 && !consumedByPrefix.has(j)) {
          if (hops >= MAX_PREFIX_HOPS) break
          const currentLabel = (cols[1] ?? '').trim()
          // Hop 2 is normally gated on the label still having an UNMATCHED
          // "(" (see hasUnmatchedOpenParen's own comment above) — but that
          // signal misses a real shape: hop 1 can glue on a SELF-CONTAINED,
          // already-balanced parenthetical fragment ("(Upto 10ft
          // accessories)." — confirmed live, the same Jimir Shah row) that
          // still isn't a real product name on its own; its actual name
          // ("Wifi Curtain Motor- GS/CM/001") is a second line further back.
          // Only trusted when the row started with NO label at all
          // (labelStartedEmpty) — the same guard that keeps this from
          // resurrecting the older "(WARRANTY 2 YEARS)" regression this
          // file's own comments describe just below (there, the row already
          // had a real, substantial name before hop 1 ever ran).
          const stillLooksLikeBareFragment = labelStartedEmpty && hops === 1 && /^\(.*\)\.?$/.test(currentLabel)
          if (hops > 0 && currentLabel.length > 0 && !hasUnmatchedOpenParen(currentLabel) && !stillLooksLikeBareFragment) break
          const cand = finalPageLines[j]
          const isTextOnlyShort = !cand.includes('\t') && cand.trim().length > 0 && cand.trim().length < 60 && !PRICE_LIKE.test(cand)
          // hasOrphanedQtyPlaceholder above deliberately preserves a bare "-"
          // as a row's own label column when its real name sits on the line
          // immediately before it — but that name can itself land as a
          // TAB-JOINED two-column line ("Deco - \t eap 225 router") purely
          // from Y-clustering splitting one visual line's sub-fragments onto
          // slightly different y positions, not a genuine second table
          // column — confirmed live (Manoj Bokadia's WiFi Setup table,
          // Sr.3): with only the ordinary isTextOnlyShort check (which
          // requires no tab at all — needed everywhere else to avoid
          // absorbing a genuine table header, see this file's own comment on
          // that exact regression above), the walk broke immediately and
          // Sr.3's real name was lost entirely rather than just truncated.
          // Trusted only in this exact narrow shape — hop 0, the row's own
          // label is literally just the "-" placeholder (never any real,
          // even partial, name to protect), and the candidate line has NO
          // column that itself looks like a genuine numeric/price/qty cell
          // (a plain digit check alone is too strict here — a real model
          // name can embed a digit, confirmed live on this very row: "eap
          // 225 router" — so this checks per COLUMN, the same shape
          // isNumericColumn/isPriceish already use everywhere else in this
          // file, not "any digit anywhere") and doesn't read as this
          // vendor's own column-header vocabulary (isHeaderRowLine, the same
          // denylist the pure-numeric-row merge above already trusts) —
          // keeping this from ever re-absorbing the exact table-header shape
          // ("Offer \t (INR)") that sank the earlier, unscoped version of
          // this same idea (see this gate's own comment above).
          const candLooksLikeAllTextColumns = cand.split(' \t ').every(c => !isPriceish(c) && !isNumericColumn(c))
          // The "-" placeholder isn't the only way a row's own label column
          // can arrive with nothing to protect — confirmed live (Nishit's
          // LCD Panels table, Sr.9, "1-GS-T2E-TPA10-M2A MAX is a Smart
          // Central Control Panel..."): this row's OWN raw line has NO label
          // column at all (empty string, not even a "-" placeholder) between
          // its Sr number and its Qty marker, and its real name sits on the
          // line immediately above as a tab-joined two-column fragment
          // ("GS-T2E-TPA1 \t Bluetooth support chips, integrate Zigbee and")
          // — the exact same Y-clustering split as the "-" case just above,
          // just without a placeholder character present to trigger the old
          // check. Without this, the walk broke immediately (isTextOnlyShort
          // requires no tab) and Sr.9 reached the AI with a totally blank
          // label, which live-tested as a real loss: the model reconstructed
          // a garbled, incomplete model code ("GS-T2E-TPA0-M2A") with none of
          // the row's real description text. Gated on labelStartedEmpty (not
          // just "currentLabel is empty," which could otherwise also be true
          // after some hypothetical future hop) — same reasoning, and same
          // candLooksLikeAllTextColumns / isHeaderRowLine guards, as the "-"
          // case directly above, so this can't re-absorb a genuine table
          // header any more than that one already can't.
          const isBareLabelTabJoinedCandidate = hops === 0 && (currentLabel === '-' || (labelStartedEmpty && currentLabel === '')) && cand.includes('\t') && cand.trim().length < 60 && !PRICE_LIKE.test(cand) && candLooksLikeAllTextColumns && !isHeaderRowLine(cand)
          if (!isTextOnlyShort && !isBareLabelTabJoinedCandidate) break
          // Was `currentLabel.length === 0 || /^[a-z(]/.test(currentLabel)` —
          // treating ANY lowercase-starting label as "obviously incomplete"
          // was never independently confirmed on its own; the one real case
          // this override exists for (Altaf's/Deepak Chunda's/Narayan's
          // Elysia "(4-way scenario + 4-way..." row) happens to start with a
          // literal "(" at the exact moment it borders a completed row, which
          // checking the label's own leading character still catches.
          // Confirmed live as a real, separate bug (Jimir Shah's WiFi Setup
          // table): this vendor prints some product model names in lowercase
          // as a matter of style — "eap 225 router" (a genuine, complete row
          // on its own, Qty 2 / Rate 4,900 / Amount 9,800) — and the bare
          // lowercase-start check alone was reading that as "obviously
          // incomplete," which defeated the jPrevIsCompletedRow guard right
          // below and let it steal "Night Detector" (the real trailing
          // suffix of the PRECEDING already-complete "5 MP Wifi Camera..."
          // row) as if it were this row's own missing prefix instead.
          // Checking `hasUnmatchedOpenParen` (paren open anywhere, not just
          // at the very start) instead of the leading character was tried
          // and found WORSE, not better — confirmed live as a genuine
          // regression it introduces on Narayan's own Elysia table: by hop 2
          // of this same "(4-way scenario..." row, hop 1 has already glued
          // on its real prefix ("Zero-fire 8-key switches"), so the label
          // now READS "Zero-fire 8-key switches (4-way scenario + 4-way
          // load" — genuinely complete at its START even though an unmatched
          // "(" is still sitting further inside it (closed later by the
          // forward suffix merge, not this backward walk) — and
          // hasUnmatchedOpenParen alone doesn't distinguish that from a
          // label that's STILL incomplete, wrongly overriding the guard and
          // stealing "Composite Switch" (the real trailing suffix of the
          // PRECEDING Sr.2 row) as if it were Sr.8's own prefix. Checking
          // only the label's own LEADING character avoids both regressions:
          // true right when a label hasn't found its real start yet ("(4-way
          // scenario..."), false the moment a real word has already been
          // glued on the front, however many unclosed parens remain buried
          // inside it.
          // Confirmed live, a THIRD case this same check has to account for
          // (Lalaram's Curtain Setup table): Sr.5's raw clustered line
          // starts with "GS/CM/003 (Upto 10ft" — this vendor's own bare
          // model-code shape, not the "(4-way..." style at all (no leading
          // paren, so the check above misses it) — glued onto its price
          // columns by Y_TOLERANCE clustering exactly like Altaf's Sr.5
          // case this file already handles for the labelStartedEmpty path,
          // except here labelStartedEmpty is FALSE (the code already reads
          // as SOME text on the row's own line), so hop 0 gets blocked by
          // jPrevIsCompletedRow before it can ever claim "Tabular Curtain
          // Motor" — its own real, still-missing name prefix — stranding
          // Sr.5 as just "GS/CM/003 (Upto 10ft" while Sr.2's own trailing
          // run (a separate mechanism, wrongly finding this fragment
          // unclaimed) steals it instead. A label that STARTS with this
          // vendor's own "XX/XX/NNN" model-code pattern is never a real,
          // freestanding product name on its own — every confirmed case in
          // this file's own history (Altaf's, Jimir Shah's, Lalaram's) has
          // it as a trailing code glued after a real name, never leading
          // one — so it's just as reliable a leading-character signal as an
          // unclosed "(".
          const startsWithBareModelCode = /^[A-Z]{1,4}\/[A-Z]{1,4}\/\d+\b/.test(currentLabel)
          // A label that's still literally just "-" (hasOrphanedQtyPlaceholder's
          // own placeholder, never real content) is exactly as unresolved as an
          // empty one — added alongside the isBareLabelTabJoinedCandidate check
          // above so the jPrevIsCompletedRow guard right below doesn't block the
          // one merge that check exists to allow.
          const labelReadsIncomplete = currentLabel.length === 0 || currentLabel === '-' || currentLabel.startsWith('(') || startsWithBareModelCode
          // Was `jPrev != null && /^Sr\.\d+\s*\t/.test(jPrev) && ...` — only
          // ever checking the SINGLE line right before the candidate. That
          // misses a chain more than one line deep — confirmed live
          // (Sachin's Vitrum table): "+ SKT" (the real trailing suffix of
          // Sr.32's own part code, "...+2 SOCKET + SKT") sits TWO lines after
          // Sr.32's own numeric row ("SOCKET" sits in between), so when
          // Sr.41's backward walk reaches "+ SKT", the single-line jPrev
          // check saw only "SOCKET" — plain text, not itself a completed
          // row — and concluded there was no completed row to protect,
          // wrongly merging "+ SKT" onto Sr.41 as "+ SKT GF-32A" instead of
          // leaving it for Sr.32. Walking back through a short run of
          // consecutive plain, tab-less lines (same shape the trailing-run
          // merge already trusts) to find whatever completed row anchors
          // them catches this without changing behavior for the common case
          // where the candidate sits directly against the row it's
          // protecting (found on the very first step either way). Capped at
          // the same distance as MAX_PREFIX_HOPS so this can't itself turn
          // into an unbounded lookback.
          const jPrevIsCompletedRow = (() => {
            let k = j - 1
            for (let steps = 0; k >= 0 && steps < MAX_PREFIX_HOPS + 1; steps++) {
              const line = finalPageLines[k]
              if (/^Sr\.\d+\s*\t/.test(line)) return !consumedByPrefix.has(k)
              const lineIsTextOnlyShort = !line.includes('\t') && line.trim().length > 0 && line.trim().length < 60 && !PRICE_LIKE.test(line)
              if (!lineIsTextOnlyShort) return false
              k--
            }
            return false
          })()
          // Same two guards as the original single-line merge, just
          // re-checked at each step of the walk: don't cross into a
          // neighboring completed row's own trailing fragment unless this
          // row visibly still needs a prefix, and never absorb a caption
          // that just restates text this label already starts with
          // (confirmed live, Altaf's "IR - RF" / "IR - RF Controller").
          if (jPrevIsCompletedRow && !labelReadsIncomplete) break
          if (currentLabel.toLowerCase().startsWith(cand.trim().toLowerCase())) break
          // The bare "-" placeholder itself is never real content — replaced
          // outright by the tab-joined candidate's own text (rejoined with
          // spaces, not tabs, now that it's confirmed to be one wrapped label
          // rather than a genuine multi-column row) instead of prepended
          // alongside it the way every other candidate here is.
          cols[1] = isBareLabelTabJoinedCandidate
            ? cand.split(' \t ').map(c => c.trim()).join(' ')
            : `${cand.trim()} ${currentLabel}`.trim()
          consumedByPrefix.add(j)
          j--
          hops++
        }
        finalPageLines[i] = cols.join(' \t ')
      }
      const withPrefixMerged = finalPageLines.filter((_, idx) => !consumedByPrefix.has(idx))

      // A row's label can just as easily wrap FORWARD as backward — the same
      // Elysia rows above open a parenthetical ("...(4-way scenario + 4-way")
      // that isn't closed on their own line at all; the closing half ("load
      // control)") sits on its own short line further down, past the row's
      // own numeric columns and (on this vendor's Colors-column pages) past
      // an intervening color-list line already filtered out earlier. Merged
      // here the mirror-image way: gated on the row's label having a
      // genuinely UNMATCHED "(" (more opens than closes) — the same
      // "confirmed live, prompt instructions alone aren't reliable enough"
      // reasoning as the prefix merge above, just pointed the other
      // direction. A short text-only line that doesn't itself start a new
      // row is folded onto the open row's label; anything else (a real new
      // Sr row, a priced line) leaves the paren unmatched rather than
      // guessing — same "leave it ambiguous rather than wrong" tradeoff as
      // the prefix merge's own unmerged trailing-fragment case.
      const withSuffixMerged: string[] = []
      for (let i = 0; i < withPrefixMerged.length; i++) {
        const line = withPrefixMerged[i]
        if (/^Sr\.\d+\s*\t/.test(line)) {
          const cols = line.split(' \t ')
          const label = (cols[1] ?? '').trim()
          const openParens = (label.match(/\(/g) || []).length
          const closeParens = (label.match(/\)/g) || []).length
          const next = withPrefixMerged[i + 1]
          const nextIsTextOnlyShort = next != null && !next.includes('\t') && next.trim().length > 0 && next.trim().length < 60 && !PRICE_LIKE.test(next) && !/^Sr\.\d+\s*\t/.test(next)
          if (openParens > closeParens && nextIsTextOnlyShort) {
            cols[1] = `${label} ${next.trim()}`.trim()
            withSuffixMerged.push(cols.join(' \t '))
            i++ // consume the suffix line
            continue
          }
        }
        withSuffixMerged.push(line)
      }

      // A trailing wrap can carry on for several lines with no bracket to
      // signal it at all — confirmed live, the SAME Curtain Setup row above:
      // after the paren pass above closes "...(Upto 10ft accessories).",
      // "Automation Compatible / Manual / Remote" and "Double Curtain" still
      // sit below it with nothing marking them as this row's own suffix.
      // Normally that's exactly the "leave it ambiguous rather than wrong"
      // case the prefix merge's own unmerged trailing-fragment already
      // accepts (Sr.19's "devices", still left unmerged below, since
      // ANOTHER Sr row — Sr.21 — follows soon after it, and either row
      // could plausibly own it). What's different here: walking forward from
      // Sr.5 hits a table-ending marker (Subtotal) with NO other Sr row in
      // between at all — there is no other candidate owner these lines
      // could possibly belong to, so the ambiguity that blocks the merge
      // elsewhere doesn't exist for this specific shape. Bailing out
      // entirely the moment a real Sr row (not a marker) is hit before that
      // — rather than absorbing everything up to it — keeps this from ever
      // guessing between two genuinely competing rows.
      const TABLE_END_MARKER = /^(subtotal|quote value|grand total|total\b|installation|terms\s*&?\s*conditions)/i
      // A trailing wrap can ALSO arrive with a spurious per-room "echo" of the
      // table's own room-breakdown columns glued onto the same visual row by
      // Y_TOLERANCE clustering — confirmed live (Altaf's Curtain Setup table):
      // Sr.7's own row ("Motor Controller Double", Qty 3, already correctly
      // priced) has the rest of its own product code — "Channel-GS/CM/005" —
      // sitting on the very next line, but that line ALSO carries a bare
      // "3  3  3" tacked on: the table's per-room COLUMN TOTAL footer
      // (Living/M Bedroom/CH Bedroom), not a real numeric column belonging to
      // this row at all (grepped directly against the source PDF: pdftotext
      // shows "Channel-GS/CM/005" and that "3  3  3" as two visually distinct
      // lines that Y_TOLERANCE nonetheless clustered onto one). That line has
      // real tabs in it, so it fails the plain "isTextOnlyShort" check below
      // and the walk stopped immediately before this fix — leaving
      // "Channel-GS/CM/005  3  3  3" as its own orphaned line, exactly the
      // shape that risks the AI reading it as a fresh phantom row with a
      // fabricated quantity of 3, while Sr.7's own real name stayed
      // truncated to just "Motor Controller Double".
      // Recognized narrowly: a line whose FIRST column is real label text (no
      // leading digit, no price-like number anywhere on the line) and every
      // OTHER column is a bare 1-3 digit number (never comma-grouped, never a
      // real price) is this same shape — only the label fragment is folded
      // into the row's own label same as any other trailing wrap; the bare
      // numeric echo columns are dropped outright rather than carried
      // forward as text the AI could mistake for a new row's own numbers.
      const isLabelFragmentWithNumericEcho = (t: string): string | null => {
        if (!t.includes(' \t ') || PRICE_LIKE.test(t)) return null
        const cols = t.split(' \t ').map(c => c.trim())
        const label = cols[0]
        if (!label || /^\d/.test(label) || label.length >= 60) return null
        const rest = cols.slice(1)
        if (rest.length === 0 || !rest.every(c => /^\d{1,3}$/.test(c))) return null
        return label
      }
      // A row's own trailing suffix line can sit right before a run of
      // unrelated, unlabeled "junk" rows that never got their own Sr prefix
      // in the first place — confirmed live (Sunil Patil's quotation): rows
      // 2-5 are bare placeholder Sr rows with no label and no real price
      // (blank or "0"), which the isPureNumericRow merge above (correctly,
      // for its own purpose) glues into one combined line ("2  3  0  4  0
      // 5  0" — column 0 never gets an "Sr." prefix since the whole line
      // has no PRICE_LIKE comma-grouped amount to trigger that labeling
      // pass at all). Sr.1's own trailing-run walk, looking for its real
      // suffix "8 Channel Retrofit Wifi Modul" one line above this, hit
      // that junk line next: it has tabs (so isTextOnlyShort is false) and
      // its first column starts with a digit (so isLabelFragmentWithNumericEcho
      // returns null, same as it would for a genuine new Sr row) — with
      // neither check recognizing it, the walk fell through to the
      // catch-all break and discarded the ENTIRE run, leaving "8 Channel
      // Retrofit Wifi Modul" stranded as its own orphaned line instead of
      // merged onto Sr.1 — the one real product in the whole document.
      // Recognized narrowly: a line with 2+ tab-separated columns where
      // EVERY column is a bare 1-3 digit number (no comma grouping, no
      // real text anywhere) can't be a genuine label-bearing row of any
      // kind — a real product row always has either label text or a
      // priced amount somewhere on its own line. Treated the same as a
      // TABLE_END_MARKER: it bounds the run (accepting whatever was
      // already collected) rather than discarding it, but is left alone
      // rather than consumed, since it isn't actually part of the run.
      const isBareNumericJunkRow = (t: string): boolean => {
        if (!t.includes(' \t ')) return false
        const cols = t.split(' \t ').map(c => c.trim())
        return cols.length >= 2 && cols.every(c => /^\d{1,3}$/.test(c))
      }
      const consumedByTrailingRun = new Set<number>()
      for (let i = 0; i < withSuffixMerged.length; i++) {
        const srMatchForRow = /^Sr\.(\d+)\s*\t/.exec(withSuffixMerged[i])
        if (!srMatchForRow) continue
        // Only trust this row's set membership when it doesn't already carry
        // a "Qty." token of its own — orphanQtyEligibleSrNumbers is set once,
        // deterministically, when the row's Qty was left bare, so this should
        // always hold, but re-checking here means a bare digit downstream is
        // NEVER reinterpreted as Qty for a row that already has one from some
        // other path, whatever that path turns out to be.
        let awaitingOrphanQty = orphanQtyEligibleSrNumbers.has(srMatchForRow[1]) && !/Qty\.\d/.test(withSuffixMerged[i])
        const run: { idx: number; text: string }[] = []
        let j = i + 1
        let boundedByMarker = false
        while (j < withSuffixMerged.length) {
          const cand = withSuffixMerged[j]
          if (TABLE_END_MARKER.test(cand.trim())) { boundedByMarker = true; break }
          if (isBareNumericJunkRow(cand)) { boundedByMarker = true; break }
          if (/^Sr\.\d+\s*\t/.test(cand)) {
            // A run can also be safely bounded by the START of the very NEXT
            // Sr row, not just a table-ending marker — confirmed live (Jimir
            // Shah's Curtain Setup table): "Channel-GS/CM/005" sits, alone on
            // its own line, directly between Sr.7's own row ("Motor
            // Controller Double") and Sr.8's own row ("Motor Controller
            // Single"), both already fully priced. Sr.8's own label is
            // already a real, substantial product name in its own right —
            // it can't possibly still need this fragment as ITS missing
            // prefix — so by elimination the fragment can only be Sr.7's own
            // trailing suffix. Only trusted when the NEXT row's own label
            // already reads complete AND substantial (non-empty, not
            // starting lowercase/open paren, at least 2 words) — a real
            // regression caught live (Narayan's Elysia table) shows a bare
            // "non-empty, capitalized" check alone isn't enough: "SMART
            // VIDEO DOOR PHONE" sits between Sr.13's own complete row
            // ("Presence Sensor") and Sr.17's row, whose own label is just
            // "VDP" — capitalized and non-empty, so the old check called it
            // "complete," but "VDP" is really a bare abbreviation (Video Door
            // Phone) that STILL needs "SMART VIDEO DOOR PHONE" glued onto it
            // as its own suffix ("VDP SMART VIDEO DOOR PHONE", confirmed
            // against the source PDF) — wrongly bounding Sr.13's run there
            // instead stole it as Sr.13's suffix, leaving Sr.17 truncated to
            // just "VDP". Requiring 2+ words is enough to tell "Motor
            // Controller Single" (a genuinely complete name) from "VDP" (a
            // stub that only look complete by capitalization alone) without
            // needing a vendor-specific abbreviation list.
            // Was just `cand.split(' \t ')[1]` — the single column right
            // after the Sr number. Confirmed live, a THIRD real case this
            // check has to account for (Sachin's Vitrum/Zigbee table):
            // that table's own layout splits a row's label across TWO
            // separate columns instead of one ("Sr. | Part Code |
            // Specifications | Images | Size | Qty | ..." — "GF-32A" in
            // Part Code, "32A RELAY" in its own Specifications column
            // right next to it), so reading column 1 alone sees only
            // "GF-32A" — one word, not "substantial" by this check — even
            // though the row's real, full name is "GF-32A 32A RELAY", two
            // real words. That wrongly failed to bound Sr.32's own run,
            // discarding its real trailing suffix ("SOCKET" / "+ SKT")
            // entirely instead of merging it. Walking forward through every
            // consecutive column that isn't itself numeric/price/Qty-shaped
            // (the same isPriceish/isNumericColumn column tests already
            // trusted elsewhere in this file) picks up every column that's
            // still genuinely part of the label, on either table shape: a
            // single merged label column stops immediately at its own next
            // (numeric) column, same as before, while a split label/spec
            // pair like this one keeps going long enough to see the real
            // two-word name.
            const candCols = cand.split(' \t ').map(c => c.trim())
            let labelEnd = 1
            while (labelEnd < candCols.length && candCols[labelEnd] && !isPriceish(candCols[labelEnd]) && !isNumericColumn(candCols[labelEnd]) && !/^Qty\.\d/i.test(candCols[labelEnd])) labelEnd++
            const nextLabel = candCols.slice(1, labelEnd).join(' ').trim()
            // Was `!/^[a-z(]/.test(nextLabel)` — excluding any lowercase-
            // starting label as "not substantial yet" is the exact same
            // overreach the backward prefix-walk's own labelReadsIncomplete
            // check already had to fix (see hop-2's own comment above):
            // confirmed live, a SECOND real case this time (Lalaram's
            // Curtain Setup table), "extra Curtain Track (Ft.)" is a
            // genuine, complete row name in this vendor's own style — it
            // just happens to start with a lowercase word. The lowercase
            // check wrongly called it "not yet substantial," so Sr.9's own
            // trailing suffix ("Straight") never got bounded by Sr.10 and
            // was discarded outright instead of merged. Narrowed the same
            // way as labelReadsIncomplete: only an actual unclosed "("
            // start still signals "hasn't found its real name yet"; the
            // 2-word-minimum check alone still keeps "VDP" (1 word) out.
            const nextLooksSubstantial = nextLabel.length > 0 && !nextLabel.startsWith('(') && nextLabel.split(/\s+/).filter(Boolean).length >= 2
            if (nextLooksSubstantial) {
              boundedByMarker = true
              // Confirmed live (Lalaram's Curtain Setup table, a SEPARATE
              // failure from the lowercase one above): even once Sr.5 is
              // correctly recognized as substantial enough to bound Sr.2's
              // run, its own label ("GS/CM/003 (Upto 10ft") still has a
              // genuinely UNMATCHED open paren at this point — its own
              // backward prefix-walk already tried to claim the fragment
              // closest to it ("Tabular Curtain Motor") and deliberately
              // declined (blocked by jPrevIsCompletedRow, since Sr.2 looked
              // like a nearby completed row) rather than guess. Without
              // this check, Sr.2's forward run swept that same fragment up
              // anyway — producing "...Manual / Remote Control. Tabular
              // Curtain Motor" on Sr.2 (wrong: stolen from Sr.5) while Sr.5
              // itself stayed truncated to just "GS/CM/003 (Upto 10ft".
              // The run's OWN closest-to-the-boundary fragment is exactly
              // what the next row's still-open paren says it's still
              // hungry for, so it's released back as unmerged — ambiguous
              // between the two rows, same "leave it rather than guess
              // wrong" tradeoff as jPrevIsCompletedRow's own.
              if (hasUnmatchedOpenParen(nextLabel) && run.length > 0) run.pop()
              // The mirror case of the check just above — confirmed live
              // (Jimir Shah's Elysia table): Sr.8's real name ("Zero-fire
              // 8-key switches (4-way scenario + 4-way load control)")
              // opens with a color-list line ("Black / White / Zero-fire
              // 8-key switches (4-") sitting between Sr.6's own already-
              // complete row and Sr.8's — not a pure color list (so
              // isColorListLine doesn't drop it), and its OWN open paren
              // never closes within itself. The check above only reads
              // nextLabel (Sr.8's own row-line text, "Grey / Gold way
              // scenario + 4-way load") for paren imbalance — which has NO
              // parens at all, so it never fired — while the actual signal
              // that this fragment can't belong to Sr.6 is on the fragment
              // ITSELF: it ends mid-sentence with an unmatched "(", the
              // unmistakable mark of a name still in progress that can only
              // complete in what comes after it, never before. Released
              // back the same way, so Sr.8's own backward prefix-walk can
              // claim it as ITS prefix instead of it being wrongly kept as
              // Sr.6's own trailing suffix.
              if (run.length > 0 && hasUnmatchedOpenParen(run[run.length - 1].text.trim())) run.pop()
              // A second, separate way the run's closest fragment can
              // really belong to the BOUNDING row instead of this one —
              // confirmed live (Manoj Bokadia's Elysia table, the same
              // "IR - RF" shape this file's backward-walk already guards
              // against at the single-line level, see its own comment
              // above): "IR - RF" sits on its own standalone line, closer
              // to Sr.11 ("IR - RF Controller Controller") than to Sr.8,
              // and is an exact leading restatement of Sr.11's own label —
              // this vendor's own Colors-column oddity for this row, not
              // prose belonging to Sr.8's suffix at all. Without this
              // check, Sr.8's run swept it up anyway ("...control) IR -
              // RF"), corrupting Sr.8's name while Sr.11's real label
              // stayed correct only by coincidence (it already has its own
              // copy of "IR - RF" from the SAME-line merge). Symmetric with
              // the backward walk's own restated-caption guard: a fragment
              // that's an exact case-insensitive PREFIX of the row it would
              // bound against is dropped from this run entirely (not
              // reattached to either row — this vendor's Colors data isn't
              // captured downstream anyway, same reasoning as the Colors-
              // list filter above).
              const lastFragment = run.length > 0 ? run[run.length - 1].text.trim() : ''
              if (lastFragment && nextLabel.toLowerCase().startsWith(lastFragment.toLowerCase())) run.pop()
            }
            break
          }
          const isTextOnlyShort = !cand.includes('\t') && cand.trim().length > 0 && cand.trim().length < 60 && !PRICE_LIKE.test(cand)
          const echoLabel = isTextOnlyShort ? null : isLabelFragmentWithNumericEcho(cand)
          if (!isTextOnlyShort && echoLabel === null) {
            // Confirmed live (Manoj Bokadia's WiFi Setup table): `cand` here
            // can be a genuine 2-column label row (e.g. "Deco - \t eap 225
            // router") that belongs to the NEXT product row's own still-
            // empty label — its own Sr digit sits a line or two further
            // down (this is exactly the hasOrphanedQtyPlaceholder shape
            // above: an Sr row whose label starts empty because its real
            // Qty took the position a label fragment would normally sit
            // next to). Without this check, hitting an unrecognized row
            // like this just aborted the WHOLE run unbounded — discarding
            // Sr.1's own real trailing suffix ("Night Detector") AND its
            // own orphaned Qty digit entirely, which the AI then read as
            // belonging to the WRONG (following) row instead, corrupting
            // both rows' Qty/Rate split via the arithmetic backfill.
            // Looked ahead a couple of lines (not just the very next one)
            // since "access system" — a further prefix/description
            // fragment for that same next row — can still sit between
            // `cand` and its own Sr line.
            const nextFewLines = withSuffixMerged.slice(j, j + 3)
            const boundedByUpcomingEmptyLabelRow = nextFewLines.some(l => /^Sr\.\d+\s*\t\s*-?\s*\t/.test(l))
            if (boundedByUpcomingEmptyLabelRow) { boundedByMarker = true; break }
            break
          }
          // A standalone line that's NOTHING but a bare 1-3 digit number —
          // confirmed live (Ruchir's Curtain Setup table): a lone "2" sits,
          // on its own line with no tab and no label text at all, between
          // Sr.2's own "Manual / Remote Control." suffix and the table's
          // Subtotal marker — this vendor's own per-ROOM quantity echo
          // (printed under the "Living" column header) landing on its own
          // visual line rather than glued by Y_TOLERANCE onto a nearby row
          // the way the ALREADY-handled echo shapes are (isPureNumericRow,
          // isLabelFragmentWithNumericEcho). isTextOnlyShort's own checks
          // (no tab, short, not price-like) don't rule this shape out at
          // all, so it got glued onto the label verbatim as "...Remote
          // Control. 2" — a real product description is never, in any of
          // this file's confirmed cases, a single bare digit on its own
          // line. Recognized narrowly (the WHOLE trimmed candidate, not a
          // substring) and dropped from the label text entirely, same
          // "known noise, not a genuine name fragment" treatment as the
          // numeric echo columns isLabelFragmentWithNumericEcho already
          // strips — the line is still consumed (keeps the run from
          // breaking early) but contributes nothing to the merged text.
          const isBareRoomNumber = isTextOnlyShort && /^\d{1,3}$/.test(cand.trim())
          // A row flagged orphanQtyEligible (see its own comment above) has
          // NO Qty of its own yet at all — unlike Ruchir's genuine per-room
          // echo case just above, where the row's real Qty was already read
          // off its own numeric line and this bare digit is a redundant
          // extra. The first bare digit encountered while still awaiting one
          // is trusted as that missing Qty, using the same "Qty.<number>"
          // token format the AI prompt is already told to read verbatim
          // wherever it appears in a row's text — and only the first: once
          // claimed, any further bare digit in this same run falls back to
          // the ordinary "known noise" treatment, same as every other row.
          const claimsOrphanQty = isBareRoomNumber && awaitingOrphanQty
          if (claimsOrphanQty) awaitingOrphanQty = false
          const runText = claimsOrphanQty ? `Qty.${cand.trim()}` : (isBareRoomNumber ? '' : (echoLabel ?? cand.trim()))
          run.push({ idx: j, text: runText })
          j++
        }
        if (boundedByMarker && run.length > 0) {
          const cols = withSuffixMerged[i].split(' \t ')
          for (const r of run) cols[1] = `${(cols[1] ?? '').trim()} ${r.text}`.trim()
          withSuffixMerged[i] = cols.join(' \t ')
          for (const r of run) consumedByTrailingRun.add(r.idx)
        }
      }
      const withTrailingRunMerged = withSuffixMerged.filter((_, idx) => !consumedByTrailingRun.has(idx))

      const pageText = withTrailingRunMerged.join('\n')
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

// Lighting sections (a "TRACK LIGHTS" table of GAMT20-prefixed magnetic
// track/spotlight SKUs, and a separate generic per-fixture lighting table —
// wattage-named rows like "7W Self Design", "18W Curve Angle", "12W Wide
// Angle", plus Zigbee driver/LED strip/profile rows) are deliberately
// excluded from extraction for now: this vendor's lighting line isn't
// trained/accurate yet, and importing wrong lighting rows is worse than
// importing none — confirmed against a live document (Altaf/Mira Road
// quotation) where every other section (Elysia, LCD, Curtain, Locks,
// WiFi/Camera) has its own distinct, non-overlapping vocabulary.
//
// The generic lighting table DOES print its own standalone "Lightings"
// section heading — confirmed live across all 8 of this vendor's real
// quotations checked, every one of them: a dedicated page whose first
// content line is exactly "Lightings", covering ordinary rows (COB Light,
// Strip light, SMPS) that don't use any of the vocabulary signals below at
// all, so without this heading check several of those pages needed 2 signals
// they never had and leaked their rows into extraction uncaught. Matched as
// its own anchored line, not a bare substring, since "lighting" alone is a
// far more generic word than "track lights" that a real product page could
// plausibly mention in passing.
export function isLightingPage(text: string): boolean {
  if (/\btrack lights\b/i.test(text)) return true
  if (/^lightings?\s*$/im.test(text)) return true
  const signals = [
    /\bself design\b/i, /\bdeep down dot\b/i, /\bwide angle\b/i, /\bcurve angle\b/i,
    /\bzigbee driver\b/i, /\bled strip\b/i, /\bled profile\b/i, /\bcct controller\b/i,
    /\bmagnetic (track|grille|linear|hanging)\b/i, /\btrimless\b/i,
    // Confirmed live (Manoj Bokadia's quotation, page 10): a THIRD lighting
    // table shape this vendor's documents use — an appended internal
    // fixture cost sheet (VLC-121, EGL-923, HL-DOUBLE HONEYCOMB SKUs, no
    // letterhead, no "Sr."/"Lightings" heading of its own at all, so neither
    // of the two checks above catches it) that only ever names its own
    // "Body Color"/"Led Color" spec fields on a lighting-fixture line —
    // never on any Elysia/Curtain/Lock/WiFi table in any of the 16 real
    // documents checked (grepped directly: zero matches outside this one
    // page). Without this, "Trimless" alone (the only pre-existing signal
    // this page happens to also contain) falls one short of the 2-signal
    // threshold and the whole page's driver/wattage rows leak into
    // extraction — exactly the "wrong lighting rows are worse than none"
    // failure this function exists to prevent.
    /\bbody color\b/i, /\bled color\b/i,
  ]
  // Confirmed live (Manoj Bokadia's quotation, page 8): a lighting fixture
  // spec row can sit ALONE on its own page — no letterhead, no "Lightings"
  // heading, no other lighting vocabulary at all — just a model code plus
  // a wattage and a body-size dimension pair on one short line ("EGL LH
  // 335   3W   64*20"). Neither the two direct checks above nor the
  // 2-signal threshold below can fire on a page this bare. This exact
  // pairing — a wattage figure together with an "NN*NN"-style body-size
  // dimension — is a lighting spec sheet's own column shape and doesn't
  // occur on any Elysia/Curtain/Lock/WiFi table in any of the real
  // documents checked, so it's trusted alone rather than needing a second
  // signal to corroborate it.
  if (/\b\d+\s*w\b/i.test(text) && /\b\d{2,4}\s*\*\s*\d{2,4}\b/.test(text)) return true
  return signals.filter(re => re.test(text)).length >= 2
}

// A real live case showed the actual failure signature: a small document only
// needing 3 sequential chunks still had its FIRST TWO calls fail and only the
// LAST (smallest) one succeed — that's a short-term request-count/burst limit,
// not a per-request size limit, since making each request smaller doesn't help
// against that shape of constraint; making fewer of them does. So when the
// document's entire real content comfortably fits in one request, it's sent as
// exactly one AI call instead of several — every extra call is another
// independent chance to land on a saturated window.
//
// This budget used to be 9000 — well above CHUNK_CHAR_BUDGET — on the theory
// that fewer calls is strictly better when the content fits. Confirmed live
// against the Altaf/Mira Road quotation (6 real content pages, 5830 chars,
// spanning Elysia/LCD/Curtain/Locks/WiFi — five structurally different
// tables) that this is NOT true once a single combined call also has to
// TRANSCRIBE that much structurally diverse content: sent as one call, three
// separate attempts came back either a plain empty `{"items":[]}` or JSON
// truncated mid-object (a malformed-JSON parse failure) — every time, not
// intermittently. The same content split into two ~3000-char chunks (one
// call per page-group instead of one call for everything) extracted
// correctly every time. Both call shapes hit the identical maxTokens=4000
// ceiling — the difference is how much a reasoning model (see callGroq's own
// `reasoning_effort: 'low'` comment) has to hold in mind and re-derive per
// call: one call juggling five unrelated table shapes clearly burns enough
// of that budget on invisible reasoning to starve or truncate the visible
// JSON, where two smaller, more homogeneous calls don't. Set equal to
// CHUNK_CHAR_BUDGET so there is no longer a gap where a document is "small
// enough for one call" by character count alone but still large/diverse
// enough to overload one call's reasoning budget — anything past a single
// chunk's own size now always goes through the (already extensively
// hardened) multi-chunk retry/verify path instead.
const SINGLE_CALL_TOTAL_BUDGET = CHUNK_CHAR_BUDGET

// Confirmed live 2026-08-31 (Altaf/Mira Road quotation, AFTER the
// SINGLE_CALL_TOTAL_BUDGET fix above): grouping just THREE pages — Elysia
// (page 2), LCD (page 4), Curtain (page 5), 3208 chars, comfortably under
// CHUNK_CHAR_BUDGET — into one call returned zero items, every attempt,
// across both extraction passes. Same root cause as the single-call fix,
// smaller scale: this vendor's pages are each a structurally distinct table
// (different columns, different vocabulary), and a reasoning model asked to
// hold several of those shapes in mind at once for one transcription call
// burns enough of its budget on that alone to starve or truncate the
// visible JSON — a character-count budget alone doesn't capture that, since
// 3208 chars of THREE different tables clearly isn't equivalent to 3208
// chars of ONE. The reliable unit turned out to be the page itself: never
// combine two DIFFERENT source pages into the same chunk, regardless of how
// much combined budget they'd fit under. A single oversized page is still
// split into several pieces (splitOversizedPage) and those pieces stay
// together, since they're the same table, not different ones.
export function buildChunks(pages: PageText[]): PageText[][] {
  const filtered = pages.filter(p => !isCoverIndexPage(p.text) && !isRoomAllocationPage(p.text) && !isLightingPage(p.text))
  const totalChars = filtered.reduce((s, p) => s + p.text.length, 0)
  // This early return predates the "never combine different pages" fix just
  // above (commit 18d6989) and was never actually covered by it — it summed
  // characters across every FILTERED page, with no check on how many
  // distinct pages that total came from, so a small multi-page document
  // (comfortably under SINGLE_CALL_TOTAL_BUDGET by character count alone)
  // still went out as one combined multi-table call, exactly the shape that
  // fix's own reasoning says is unreliable regardless of size. Confirmed
  // live, twice, reproducibly (temperature 0, same result both times):
  // deepak_chunda.pdf's Elysia (page 2) + Fiber Optics (page 6) tables sent
  // together this way came back with every single row's unitPrice/amount
  // null — the Stage-1 text itself has every figure present and correctly
  // labeled, so this is the AI losing the numeric columns specifically when
  // asked to hold two structurally different tables in mind in one call,
  // same failure mode as the Altaf case this file already fixed for the
  // fallback path below. jimir_shah.pdf's 4-page combined single call showed
  // the identical failure on one of two live runs. Restricted to genuinely
  // single-page documents (or one oversized page, already down to its own
  // pieces before this runs) — a real multi-page document now always goes
  // through the per-page chunking path below instead, same as it would if
  // it were too large for this shortcut to ever apply in the first place.
  const distinctPages = new Set(filtered.map(p => p.page)).size
  if (filtered.length && distinctPages === 1 && totalChars <= SINGLE_CALL_TOTAL_BUDGET) return [filtered]

  const pieces = filtered.flatMap(splitOversizedPage)
  const chunks: PageText[][] = []
  let current: PageText[] = []
  for (const p of pieces) {
    if (current.length > 0 && current[0].page !== p.page) {
      chunks.push(current)
      current = []
    }
    current.push(p)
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
- category: one of exactly "Elysia", "Vitrum", "Curtain", "WiFi/Camera", "Other". Elysia = smart switch/socket/dimmer panels — this includes items named things like "Zero fire N key switch(es)", "Single/Double Socket (USB)", "Wired Charger", "Intelligent Dimming Switch", "Fan Controller", touch/LCD switch panels, "LCD"/"LCD Panel", or anything read as a wall switch/socket/panel product even without the word "Elysia" printed. Curtain = motor/track/remote/curtain items, including a summary line like "Curtain Setup" or "Curtains". WiFi/Camera = camera/sensor/hub/router/networking/fiber items, including summary lines like "WiFi Setup", "Fiber Optics", "Networking". Vitrum = glass-panel switch items explicitly labeled Vitrum — "explicitly labeled" includes a section/page heading naming Vitrum (e.g. "Galaxy Vitrum Automation Setup", a cover-index row "VITRUM (ZIGBEE)"), not only the word appearing on the item's own row: every row in that section is Vitrum even when its own Part Code/Specifications text (e.g. "GF-12M", "GF-32A", "IR Controller", "Zigbee Hub") never repeats the word "Vitrum" itself. Everything else (e.g. "Automation Setup", "Locks") → Other.
- label: copy VERBATIM — item code/model AND product/panel name/description if both are present. Never paraphrase, reword, abbreviate, or correct spelling. "Sr.<number>" and "Qty.<number>" tokens you see in the source text are column annotations added for clarity, not part of the product name or description — read the number, then drop the token itself; it must never appear in label or description.
- description: any extra descriptive text for the row beyond the label (spec notes, remarks), verbatim; "" if none. Never dump a row's raw numeric columns (rate/discount/amount figures) into description — those belong in their own dedicated fields below, not restated as text.
- A row's own description/label often wraps across several consecutive lines before or after its Qty/Rate/Amount numbers — that wrapped text is still the SAME row: merge it into one item, never split it into two, and never invent numbers for a wrapped fragment that has none of its own. This applies to a short trailing phrase just as much as a long paragraph (e.g. "Curtain Motor...Manuall /" + "Remote Control" on the next line is ONE item, "...Manual / Remote Control", not two). When two wrapped rows sit back to back, each with its own "Sr.<number>" marker, keep every line with whichever Sr.<number> it's physically closest to — never let text drift from one row's wrap into a neighboring row's. Rule of thumb: if a row's Sr number and its Qty/Rate/Amount numbers each appear only ONCE, every surrounding line of text belongs to that one row alone, however many lines it spans.
- quantity: plain number, copied exactly as printed — never rounded/estimated. null if genuinely not stated (never 0 as a stand-in for missing; a category-summary row with no per-unit quantity is a legitimate null). A unit suffix stuck directly to the number with no space ("1PC", "1SET") still means quantity 1 — never null just because a letter is attached.
  A row's real Qty is on the SAME line as its own Sr number and price. Where a row's own numeric columns were genuinely ambiguous, its real Qty is marked with an explicit "Qty.<number>" token right in the source text — when you see that token, the quantity IS that number, verbatim (strip the "Qty." prefix, don't re-derive it from anywhere else on the line). A per-room breakdown of that same total (e.g. "Living 15, Bed 1 8, Bed 2 8...", summing back to the row's real Qty) is NEVER the row's Qty and NEVER a new item — ignore it completely, whether it sits on a separate line below the row, directly after the row's own Amount on the same line, or mixed with a wrapped trailing label phrase on that same line. A token written as "Watt:<number>" is a wattage rating, never a quantity — it always precedes the row's real Qty on the same line. A comma-grouped number like "10,400" or "16,400" is a single price figure, never a quantity, even though its own leading digits ("10", "16") can look like a small, plausible Qty on their own — the real Qty is the separate, shorter, un-commaed number earlier on the same line (a real miss: reading "10" out of "10,400" as the quantity when the row's actual, separately-stated Qty was 4). A BODY SIZE column prints as two numbers joined by "*" (e.g. "60*82", "75*95" — width*height in mm) — this is a dimension, never a quantity, even though its first number alone can look like a small, plausible Qty; the real Qty is a separate, later number on the same line (a real miss: "60*82  67  -790- -52,930-" has Qty 67, not 60 from the size).
- width/height/length: ONLY when the row states that specific dimension — {"value": <number>, "unit": "<unit exactly as printed, e.g. mm, ft, in, cm, m>"}, or null if not stated. length is the one to fill for a curtain/track motor row's track length.
- unitPrice vs amount — do not confuse these: unitPrice is a PER-UNIT rate, only ever set when the row also has (or implies) a quantity greater than 1 that it's a rate FOR. amount is the row's bottom-line total/price as printed. A row with only ONE price-like figure and no quantity (a category-summary row) — that figure is the amount, NEVER unitPrice. Only compute unitPrice = amount / quantity when quantity is explicitly stated and greater than 1 and no separate rate column exists.
  A row often states its price TWICE — an undiscounted list price ("G.S.P.", "Rate", "MRP") and the real discounted price actually charged ("Rate After Discount", "Disc. Offer Rate", usually right after a Discount % column). unitPrice is ALWAYS the discounted figure, never the list price — the discounted one is always the SMALLER of the two, since a discount only ever reduces price. If what you're about to set as unitPrice is the larger of two price-like numbers on the same row, it's almost certainly wrong.
- amount: the line's stated total/price, exactly as printed. null if not stated.
- discount / tax: only if this specific row states one, as a plain number; null otherwise.
- status: "delivered" or "pending" only if the row explicitly states a delivery/fulfillment status; "" otherwise — never guess or assume delivered.
- Skip rows that are not real line items: column/table headers ("Sr", "Description", "Qty", "Rate", "Amount", "Discount", "G.S.P.", etc.); a "Terms & Conditions" heading and every numbered clause under it; company letterhead/address/contact/date/quote-number lines; "Subtotal", "Installation Instruction & Setup Charges", "Quote Value", and standard-rate disclaimer lines; a bare section/category title with no total of its own. Never skip a real line item just because it resembles one already added, or because it has no stated price — every distinct product/service row still produces an item.
  A document can embed a completely different sub-vendor's own quote (different letterhead, different column layout, prices with no comma grouping, a quantity with a unit stuck directly to it like "1SET"/"1PC") — its real rows are exactly as real as anywhere else, and its own closing/admin lines (an installation-charge note, a "Work Order" heading, thank-you/signature-block text) are exactly as much to be skipped as this vendor's own. An unfamiliar table shape is never a reason to skip its real rows, and never a reason to keep its admin ones — apply the SAME rules from this whole prompt to every row regardless of which vendor's table it's in, including the row that happens to be physically LAST in an unfamiliar table (a real miss: the final row of a 5-row table kept its label but lost its own Qty/Rate/Amount, which were sitting right there on its own line).
- Every word of every label/description must come from the SOURCE TEXT above, character for character. NEVER substitute a brand, product category, or spec you recognize from general knowledge in place of what's actually printed, even if the text looks damaged or oddly spaced (a broken font ligature can print a real word as garbled characters — transcribe it as best you can read it, don't guess a "similar" real product instead). A real failure: an entire fictional CCTV-camera section — "Dahua", "TVL" specs, "Twisted Cables Coaxial" — invented for a document whose real text never mentioned a camera or any such brand at all.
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
      // temperature 0: this is literal transcription, not a conversational task —
      // the server's default (0.7) is a general-purpose creative-writing setting,
      // and sampling variance at that temperature is a real, confirmed contributor
      // to several failures this file exists to prevent (inventing plausible-
      // sounding text that isn't in the source, or occasionally collapsing to a
      // degenerate empty reply on a harder/longer prompt) — none of which are
      // prompt-wording problems a better example can fully solve on their own.
      const raw = await callClaude(
        prompt,
        'You are an expert at reading business documents and extracting structured line-item data exactly as printed, meticulous about not missing rows, numeric columns, dimensions, or room headings, and never paraphrasing text. Never invent values that are not present in the source text. Return ONLY a JSON object with no surrounding text or markdown.',
        maxTokens,
        0,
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

// A genuinely garbled OCR misread of a real row still keeps most of its real
// vocabulary intact; a fabricated brand/product invents words with zero
// relationship to anything on the page. Shared by the fabrication filter
// further below AND reconcileChunkPasses' row-matching (two labels are "the
// same row" if most of their significant words overlap, however differently
// each pass phrased the surrounding text).
const FABRICATION_STOPWORDS = new Set(['and', 'with', 'the', 'for', 'per', 'all', 'any', 'not', 'are', 'was', 'were', 'from', 'into', 'onto', 'only', 'also'])
function significantWords(s: string): string[] {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => w.length >= 3 && !FABRICATION_STOPWORDS.has(w))
}

// How much two labels "sound like the same row" — word overlap, not exact
// match, since independent passes routinely phrase a wrapped/garbled row's
// label slightly differently from each other even when they agree on which
// physical row it is.
function labelSimilarity(a: string, b: string): number {
  const wa = new Set(significantWords(a || ''))
  const wb = new Set(significantWords(b || ''))
  if (wa.size === 0 || wb.size === 0) return 0
  let common = 0
  for (const w of wa) if (wb.has(w)) common++
  return common / Math.max(wa.size, wb.size)
}

// A label that's just the "Sr."/"Qty." column annotation itself (see the
// deterministic labeling in readAllPages above), a bare number, or empty —
// confirmed live on a genuinely hard row (Altaf's WiFi/Camera page, a row
// whose description sits on a separate line from its own numeric columns):
// when a pass can't work out the real product name, it sometimes falls back
// to echoing that annotation token as if it WERE the name, instead of
// leaving label empty. Never a real product name in this domain, and never
// worth treating as a distinct row from whatever real name another pass did
// find for the same position.
function isBadLabel(label: string): boolean {
  const t = (label || '').trim()
  return !t || /^(sr|qty)\.\s*\d+$/i.test(t) || /^\d+$/.test(t)
}

// Per-field majority vote across every pass matched to the same physical row.
// A 2-of-3 (or 2-of-2) agreement wins outright; a 3-way tie falls back to
// whichever pass's value was inserted first — the reference pass this row's
// match started from (see reconcileChunkPasses), which is a real, deliberate
// bias, not an arbitrary one.
function majorityMergeItem(matches: RawItem[]): RawItem {
  if (matches.length === 1) return matches[0]
  function pickField<K extends keyof RawItem>(key: K): RawItem[K] {
    const counts = new Map<string, { value: RawItem[K]; count: number }>()
    for (const m of matches) {
      const k = JSON.stringify(m[key])
      const entry = counts.get(k)
      if (entry) entry.count++
      else counts.set(k, { value: m[key], count: 1 })
    }
    let best: { value: RawItem[K]; count: number } | null = null
    for (const entry of counts.values()) {
      if (!best || entry.count > best.count) best = entry
    }
    return best!.value
  }
  // label/description are special-cased ahead of the ordinary majority vote:
  // a real product name from even ONE pass beats a "Sr.<number>" placeholder
  // from the other two. Two (or three) passes failing to read a hard row's
  // name isn't evidence the real name found by the third is wrong — it's
  // evidence the row was hard to read — so whichever pass actually got a
  // usable name wins regardless of vote count, same reasoning as everywhere
  // else in this file that a "successful but empty" reply isn't trusted just
  // because it's syntactically valid.
  const goodLabelMatch = matches.find(m => !isBadLabel(m.label || ''))
  return {
    page: pickField('page'), room: pickField('room'), category: pickField('category'),
    label: goodLabelMatch ? goodLabelMatch.label : pickField('label'),
    description: goodLabelMatch ? goodLabelMatch.description : pickField('description'),
    quantity: pickField('quantity'),
    width: pickField('width'), height: pickField('height'), length: pickField('length'),
    unitPrice: pickField('unitPrice'), amount: pickField('amount'),
    discount: pickField('discount'), tax: pickField('tax'), status: pickField('status'),
  }
}

/**
 * Reconciles however many independent full-document extraction passes ran
 * for ONE chunk into a single list — currently 2 (see extractQuotationPdf's
 * own PASSES comment for the history: was 3, briefly cut to 1 chasing what
 * turned out to be genuine account-level Groq capacity exhaustion rather
 * than anything proportional to AI-call volume, settled on 2 as the working
 * middle ground). Reading the whole PDF more than once rather than trusting
 * a single pass means a quantity/rate/amount/product-name misread in one
 * pass has a real independent read to catch it against instead of silently
 * standing. An independent full re-extraction is less likely to repeat the
 * exact same misread than asking the model to re-check its own prior answer
 * against the same text it already committed to (the old verifyChunk
 * approach this replaces) — different context, different chance to get it
 * right. Everything below works correctly for whatever PASSES is set to,
 * via the length<=1 passthrough below.
 *
 * The pass with the FEWEST bad/placeholder labels (see isBadLabel) becomes
 * the reference ordering to match every other pass's rows against by label
 * word-overlap — ties broken by most rows. Not always "pass 1", and
 * deliberately not just "most rows": anchoring on a pass that already read
 * real product names gives every match something real to compare against,
 * where a pass chosen by row count alone could anchor on one where a hard
 * row left every label a "Sr.<number>" placeholder — confirmed live doing
 * exactly that (Altaf's WiFi/Camera page), which then can't word-match
 * against a DIFFERENT pass's real name for the same row (near-zero overlap
 * between "Sr.1" and "5 MP Wifi Camera...") and previously left both a real
 * row and a placeholder duplicate sitting side by side in the final list.
 *
 * When the reference row's own label is itself bad, there's nothing for
 * word-overlap matching to work with, so this falls back to matching by
 * position instead — the passes read the SAME chunk top-to-bottom, so a
 * placeholder at position i is almost always the same physical row as
 * whatever position i holds in another pass, real name or not.
 *
 * A row an "other" pass found with no match in the reference is still real
 * data (the reference pass's own miss, not a hallucination — see the
 * near-empty/zero item retry above for how often a single pass under-reads a
 * real chunk) and is kept — UNLESS its own label is also bad, in which case
 * it's far more likely a duplicate/failed read of a row already captured
 * elsewhere than a genuinely new product with no name at all.
 */
// A single pass's own list is trusted as-is everywhere below — cross-pass
// matching only ever asks "does some OTHER pass corroborate this reference
// row," never "does the reference pass agree with ITSELF." Confirmed live
// (Altaf's Smart Locks page): "MAIN DOOR LOCK" is one single physical text
// item on page 7 of the source PDF — grepped directly, it appears exactly
// once — yet came out THREE times in the final review list, all sharing
// the identical Qty/Rate/Amount. A pass that independently invents the same
// row twice (most likely reading a wrapped label across its own numeric row
// more than once) sails straight through: reconcileChunkPasses picks
// whichever pass has the fewest bad labels — ties broken by MOST rows,
// which a self-duplicating pass then wins outright — as its unquestioned
// reference, and every one of that pass's own rows gets pushed to the
// result regardless of whether any other pass ever saw it too.
//
// Collapsed here, once, before any cross-pass matching runs, using the same
// word-overlap label match already trusted for cross-pass matching — two
// rows within the SAME single pass sharing near-identical significant words
// AND identical quantity/unitPrice/amount is something one read-through of
// one chunk has no legitimate reason to produce twice (a customer ordering
// two identical locks prints as ONE row with quantity 2 in this vendor's
// format, never two singleton rows) — this is the safe case the label-only
// fabrication check elsewhere in this file deliberately doesn't cover.
function dedupeWithinPass(pass: RawItem[]): RawItem[] {
  const dropped = new Set<number>()
  for (let i = 0; i < pass.length; i++) {
    if (dropped.has(i)) continue
    for (let j = i + 1; j < pass.length; j++) {
      if (dropped.has(j)) continue
      if (pass[j].quantity !== pass[i].quantity) continue
      if (pass[j].unitPrice !== pass[i].unitPrice) continue
      if (pass[j].amount !== pass[i].amount) continue
      if (labelSimilarity(pass[i].label || '', pass[j].label || '') < 0.6) continue
      dropped.add(j)
    }
  }
  return pass.filter((_, i) => !dropped.has(i))
}

// dedupeWithinPass (above) only ever catches an exact repeat inside ONE
// pass's own chunk output. A different, DOCUMENT-WIDE duplicate shape slips
// straight past it: the same physical product printed once on its real,
// priced product table, and again — same name, but with NO price of its
// own — on an unrelated summary/room-allocation table elsewhere in the
// document (a per-room breakdown row, a lettered index line, a bare recap).
// isRoomAllocationPage already drops a WHOLE page that's purely that shape,
// but a page mixing real priced rows with a few such bare echoes (not
// "purely" allocation, so the whole-page check doesn't fire) sails through
// with both copies intact. Confirmed by real upload testing: the same
// product turning up twice in the review list, which — before this — had
// no fix beyond QuotationReviewModal's own per-row manual "remove"
// button (see its own comment: "most commonly a genuine duplicate ... that
// no deterministic rule caught").
//
// The one safe, deterministic signal, same reasoning as the
// isNonProductLabel amount-gate used for the "Curtain Setup" mislabeled-row
// case further below: a genuine echo NEVER carries its own price — the
// real order line always does. Two items with near-identical labels
// (same 0.6 threshold as dedupeWithinPass) where exactly ONE has amount
// null are the same product restated, not two distinct order lines; the
// unpriced one is dropped. Deliberately NOT applied when both sides already
// have an amount (two real, separately priced rows — the ordinary
// dedupeWithinPass/reconcileChunkPasses path already covers an exact
// full-price duplicate there) or when both are null (an ambiguous case with
// no way to tell "restated echo" from "two genuinely unpriced rows" without
// guessing).
// A row with no short model/code name of its own (this vendor's "modular
// electrical system with a linear track..." Smart Locks row is the
// confirmed live case — altaf.pdf, page 6) still gets a real, full
// description from the AI — every field correct (Qty 1, Amount 17,485,
// Discount 35%) — but leaves label genuinely EMPTY rather than restating
// the description there too. The final validity filter (further below)
// drops any item with no label at all (`!it.label`, needed to catch a real
// empty/junk row elsewhere) — with nothing done first, that silently
// discarded this entire real, correctly-priced product with no issue
// raised at all, not even a validation warning. A description this file's
// own prompt already verified as real product text is exactly as usable as
// a label — promoted here rather than losing the row outright; description
// is then cleared so the same text doesn't appear twice on the item.
export function labelWithDescriptionFallback(label: string, description: string): { label: string; description: string } {
  return label ? { label, description } : { label: description, description: '' }
}

export function dropUnpricedEchoes(items: QuotationItem[]): QuotationItem[] {
  const dropped = new Set<number>()
  for (let i = 0; i < items.length; i++) {
    if (dropped.has(i)) continue
    for (let j = i + 1; j < items.length; j++) {
      if (dropped.has(j)) continue
      const a = items[i], b = items[j]
      if ((a.amount == null) === (b.amount == null)) continue // need exactly one priced, one not
      if (labelSimilarity(a.label, b.label) < 0.6) continue
      dropped.add(a.amount == null ? i : j)
      if (a.amount == null) break // i itself was dropped — move to the next i
    }
  }
  return items.filter((_, i) => !dropped.has(i))
}

function reconcileChunkPasses(passesForChunk: RawItem[][]): RawItem[] {
  passesForChunk = passesForChunk.map(dedupeWithinPass)
  if (passesForChunk.length <= 1) return passesForChunk[0] ?? []

  const badLabelCount = (p: RawItem[]) => p.filter(it => isBadLabel(it.label || '')).length
  const refIdx = passesForChunk.reduce((best, p, i) => {
    const b = passesForChunk[best]
    const diff = badLabelCount(p) - badLabelCount(b)
    if (diff !== 0) return diff < 0 ? i : best
    return p.length > b.length ? i : best
  }, 0)
  const reference = passesForChunk[refIdx]
  const others = passesForChunk.filter((_, i) => i !== refIdx)
  const usedInOthers = others.map(() => new Set<number>())

  const result: RawItem[] = []
  reference.forEach((refItem, refPos) => {
    const matches = [refItem]
    others.forEach((otherPass, oi) => {
      let bestJ = -1, bestScore = 0
      otherPass.forEach((cand, j) => {
        if (usedInOthers[oi].has(j)) return
        const score = labelSimilarity(refItem.label || '', cand.label || '')
        if (score > bestScore) { bestScore = score; bestJ = j }
      })
      if (bestJ === -1 && isBadLabel(refItem.label || '')) {
        if (otherPass[refPos] && !usedInOthers[oi].has(refPos)) { bestJ = refPos; bestScore = 1 }
      }
      if (bestJ !== -1 && bestScore >= 0.4) {
        usedInOthers[oi].add(bestJ)
        matches.push(otherPass[bestJ])
      }
    })
    result.push(majorityMergeItem(matches))
  })
  others.forEach((otherPass, oi) => {
    otherPass.forEach((item, j) => {
      if (!usedInOthers[oi].has(j) && !isBadLabel(item.label || '')) result.push(item)
    })
  })
  return result
}

// One full sweep over every chunk (page 1 through the last page) — everything
// extractQuotationPdf's per-chunk loop used to do inline before the 3-pass
// cross-check was added: extraction, the near-empty/zero-item retry, the
// round-2/cooldown retry for a chunk that fails outright. Returns per-chunk
// raw items (null for a chunk that failed every attempt this pass) rather
// than a flat list, since reconcileChunkPasses needs each pass's rows kept
// separate by chunk to match them against each other correctly.
async function runOnePass(
  chunks: PageText[][], totalPagesInPdf: number, passLabel: string, onProgress?: (message: string) => void,
): Promise<{ perChunk: (RawItem[] | null)[]; statedGrandTotal: number | null; lastError: (string | null)[] }> {
  let roomCarry = ''
  let statedGrandTotal: number | null = null
  const perChunk: (RawItem[] | null)[] = new Array(chunks.length).fill(null)
  // The real error a failed chunk hit — Groq's own rate-limit response
  // states the exact wait ("...try again in 12.3s...", see api/ai/chat.ts's
  // isRateLimited handling) when that's genuinely why it failed, which is
  // real, actionable information a caller with no access to Groq's own
  // dashboard has no other way to get. Previously discarded completely:
  // the `.catch(err => ...)` below never carried `err` past this function
  // at all, and extractQuotationPdf's chunkFailures replaced whatever
  // WOULD have survived with one hardcoded generic sentence regardless of
  // what actually happened — a per-minute limit that clears in seconds and
  // a hard daily quota exhaustion that won't clear for hours looked
  // identical to the end user either way.
  const lastError: (string | null)[] = new Array(chunks.length).fill(null)
  const BATCH_SIZE = 1
  let pendingChunks = chunks.map((chunk, i) => ({ chunk, index: i }))

  // Chunks within a round used to fire back-to-back with NO pause, then
  // (2026-08-31) 3s of spacing — enough to stay under Groq's free-tier 30
  // requests/minute cap, but that was the wrong limit to defend against.
  // Confirmed 2026-09-01: Groq's free tier also caps at 6,000 TOKENS per
  // minute (a separate, much tighter budget than the request-count cap),
  // on a rolling window, not a fixed per-minute bucket. Each chunk call
  // here easily uses 3,000-5,000 tokens once its input (the page text plus
  // this file's own several-thousand-character rule set) and output
  // ceiling are both counted — meaning as few as TWO chunk calls close
  // together can exceed the entire per-minute token budget even though
  // neither one is anywhere near the 30-requests/minute or 14,400-
  // requests/day caps, which is exactly the failure signature seen live
  // (isolated single test calls always succeeded; a real multi-chunk
  // extraction kept tripping "AI service busy" regardless). 3s of spacing
  // does nothing for a token-based budget — only real time for the
  // rolling window to clear does. Deliberately slow (a multi-page document
  // can now take several minutes to fully extract) in exchange for
  // actually staying under the limit that was causing this, instead of
  // retrying around it after the fact.
  const INTER_CHUNK_DELAY_MS = 60000

  // Cooldowns of 8s/20s here were tuned against the wrong theory (a
  // per-minute REQUEST-count ceiling) — since confirming 2026-09-01 the
  // real limit is Groq's free-tier 6,000 TOKENS/minute on a rolling
  // window (see INTER_CHUNK_DELAY_MS above), a cooldown under ~60s doesn't
  // give that window any real chance to clear before the retry fires into
  // the same still-exhausted budget. 60s per round, same reasoning as the
  // inter-chunk spacing: slow, but actually respects the limit that's
  // failing the chunk, instead of retrying into it again too soon.
  const ROUND_COOLDOWNS_MS = [0, 60000, 60000]
  for (let round = 0; round < ROUND_COOLDOWNS_MS.length && pendingChunks.length > 0; round++) {
    const stillFailing: typeof pendingChunks = []
    const batchSize = round === 0 ? BATCH_SIZE : 1
    if (round > 0) await new Promise(r => setTimeout(r, ROUND_COOLDOWNS_MS[round]))

    for (let batchStart = 0; batchStart < pendingChunks.length; batchStart += batchSize) {
      if (batchStart > 0) await new Promise(r => setTimeout(r, INTER_CHUNK_DELAY_MS))
      const batch = pendingChunks.slice(batchStart, batchStart + batchSize)
      const roomAtBatchStart = roomCarry

      const settled = await Promise.all(batch.map(({ chunk, index }) => {
        const chunkText = chunk.map(p => `=== PAGE ${p.page} ===\n${p.text}`).join('\n\n')
        const pageNumbers = chunk.map(p => p.page)
        onProgress?.(`${passLabel} — reading page${pageNumbers.length > 1 ? 's' : ''} ${pageNumbers.join(', ')} of ${totalPagesInPdf}…`)
        return extractChunk(chunkText, roomAtBatchStart, pageNumbers, totalPagesInPdf, index + 1, chunks.length)
          .then(result => {
            // "Looks incomplete" (empty, or suspiciously thin for how much
            // source text it was given) used to retry itself HERE, inline,
            // up to 3 more times at 60s apart — stacked on TOP of the outer
            // round-based retry a few lines below, which ALSO retries
            // failed chunks 60s apart across up to 3 rounds. Confirmed
            // live 2026-09-01: one stubborn chunk (page 4 of a real
            // 10-page document) rode both layers at once and was still
            // retrying itself past the 20-minute mark, with the whole
            // extraction never completing. Treating "looks incomplete" as
            // a plain failure — same as a thrown error — routes it through
            // the ONE outer retry mechanism instead of a second, nested
            // one riding on top of it, bounding a stubborn chunk's total
            // worst case to what the outer rounds already allow instead of
            // multiplying the two together.
            const looksIncomplete = result.items.length === 0 || (result.items.length === 1 && chunkText.length > 1500)
            if (looksIncomplete && chunkText.length > 300) {
              throw new Error(`returned only ${result.items.length} item(s) for ${chunkText.length} chars of real source text — likely a transient AI misread, not an empty document`)
            }
            return result
          })
          .then(result => ({ ok: true as const, result, chunk, index }))
          .catch(err => ({ ok: false as const, err, chunk, index }))
      }))

      for (const s of settled) {
        if (!s.ok) {
          lastError[s.index] = s.err instanceof Error ? s.err.message : String(s.err)
          stillFailing.push({ chunk: s.chunk, index: s.index })
          continue
        }
        roomCarry = s.result.roomAtEnd || roomCarry
        if (statedGrandTotal == null && s.result.statedGrandTotal != null) statedGrandTotal = s.result.statedGrandTotal
        // Room resolved here (not left to the caller) so majority-voting later
        // compares each pass's already-final room string, not the bare raw field.
        perChunk[s.index] = s.result.items.map(raw => ({ ...raw, room: (raw.room || roomCarry || '').trim() }))
      }
    }
    pendingChunks = stillFailing
  }

  return { perChunk, statedGrandTotal, lastError }
}

// The prompt already tells the model to read "Sr.<n>"/"Qty.<n>"/"Watt:<n>"
// tokens (readAllPages' own deterministic column labeling) as annotations
// and drop them from label/description — confirmed live, twice now on two
// different documents, that instruction alone isn't fully reliable: the
// token sometimes leaks straight into the output text ("Sr.2 Switch With 2
// Way" as a product name). A prompt rule the model can still choose to
// ignore isn't as reliable as removing it deterministically afterward —
// same lesson as every other "confirmed live not reliable" fix in this
// file. General-purpose (not tied to any one document's wording), so it
// applies to every future PDF this same leak could happen on, not just the
// one it was first seen on.
function stripAnnotationTokens(text: string): string {
  return text
    .replace(/\b(?:Sr|Qty)\.\s*\d+\b\.?/gi, '')
    .replace(/\bWatt:\s*\d+\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,.-]+|[\s,.-]+$/g, '')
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
// A genuinely DIFFERENT mistake from everything else in this function: Qty
// and Rate read as each other's values outright — confirmed live (a real
// upload's WiFi Setup page): "5 MP Wifi Camera..." came back quantity 5400,
// unitPrice 4, when the PDF actually states Qty 4, Rate 5,400 (4 × 5,400 =
// 21,600, matching the stated amount either way multiplication is
// commutative, so the amount ÷ quantity sanity check just below can NEVER
// catch this shape: swapped or not, quantity × unitPrice lands on the exact
// same amount). The one signal that doesn't depend on catching the AI's
// own reasoning: across every real row in every one of this vendor's
// quotations reviewed (Elysia switches, sensors, cameras, hubs, motors,
// panels — dozens of confirmed rows), the per-unit RATE is always the
// larger of the two numbers — nobody buys 5,400 units of a ₹4 item from
// this catalog, but 4 units of a ₹5,400 item is an entirely ordinary row.
// When quantity comes back larger than unitPrice, they're swapped back
// before any of the amount-based reconciliation below ever runs (which
// still applies correctly afterward, since swapping first doesn't change
// whether quantity × unitPrice matches amount).
function swapIfQuantityLargerThanRate(
  quantity: number | null, unitPrice: number | null,
): { quantity: number | null; unitPrice: number | null } {
  if (quantity != null && quantity > 0 && unitPrice != null && unitPrice > 0 && quantity > unitPrice) {
    return { quantity: unitPrice, unitPrice: quantity }
  }
  return { quantity, unitPrice }
}

export function reconcileRateAmount(
  quantityIn: number | null, unitPriceIn: number | null, amount: number | null,
): { quantity: number | null; unitPrice: number | null; amount: number | null } {
  const { quantity, unitPrice } = swapIfQuantityLargerThanRate(quantityIn, unitPriceIn)
  if (quantity == null || quantity <= 0 || amount == null) return { quantity, unitPrice, amount }
  // A rate the AI never found at all (unitPrice null, not just wrong) is the
  // MOST common shape of this same problem — confirmed live across an entire
  // document: "Zero fire 4 key switches", "Presence Sensor", "HUB", "Single
  // Socket - USB", "Speaker" all showed Rate "not found" despite Qty and
  // Amount both being present and their ratio landing on an exact whole
  // rupee figure every time (94,640 ÷ 14 = 6,760; 7,704 ÷ 3 = 2,568; 20,152 ÷
  // 4 = 5,038; 36,000 ÷ 2 = 18,000). The clean-whole-number backfill further
  // below already exists for exactly this — it just never used to run when
  // unitPrice was null, only when it was wrong, which silently skipped the
  // single most common case entirely.
  if (unitPrice == null) {
    const expected = amount / quantity
    const rounded = Math.round(expected * 100) / 100
    return { quantity, unitPrice: Math.abs(rounded - Math.round(rounded)) > 0.01 ? null : rounded, amount }
  }
  const tolerance = Math.max(1, Math.abs(amount) * 0.01)
  if (Math.abs(unitPrice * quantity - amount) <= tolerance) return { quantity, unitPrice, amount }
  if (Math.abs(amount * quantity - unitPrice) <= Math.max(1, Math.abs(unitPrice) * 0.01)) {
    return { quantity, unitPrice: amount, amount: unitPrice }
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
  return { quantity, unitPrice: Math.abs(rounded - Math.round(rounded)) > 0.01 ? unitPrice : rounded, amount }
}

function dimOrNull(v: unknown): Dimension | null {
  if (!v || typeof v !== 'object') return null
  const d = v as RawDim
  if (typeof d.value !== 'number' || !isFinite(d.value)) return null
  return { value: d.value, unit: typeof d.unit === 'string' ? d.unit.trim() : '' }
}

// A curtain/track motor row's own printed length ("Upto 10ft", "10 ft",
// "3 mtr"...) is currently only ever captured if the AI itself notices it
// buried inside the label/description text — there's no deterministic
// backstop for it the way there is for Sr/Qty/rate-vs-amount elsewhere in
// this file. Confirmed live across every curtain-motor row in this vendor's
// sample documents (Altaf's, Abhay's, Deepak Chunda's, Deepak Chaudhary's,
// Narayan's, Jimir Shah's): the length is always printed as "Upto <N><unit>"
// directly inside the row's own label, immediately after the part code —
// e.g. "Wifi Curtain Motor- GS/CM/001(Upto 10ft accessories)." Reading it
// straight out of the row's own already-verbatim label text (never
// invented, same source-of-truth principle as the rest of this file) gives
// every curtain-motor row a reliable length even on the read where the AI's
// own `length` field came back null.
const CURTAIN_LENGTH_RE = /\bupto\s+(\d+(?:\.\d+)?)\s*(ft|feet|'|in|inch|inches|"|mm|cm|m|mtr|meter|meters)\b/i
export function extractCurtainLength(text: string): Dimension | null {
  const m = CURTAIN_LENGTH_RE.exec(text)
  if (!m) return null
  const value = Number(m[1])
  if (!isFinite(value)) return null
  return { value, unit: m[2] }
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

export async function extractQuotationPdf(file: File, onProgress?: (message: string) => void): Promise<QuotationExtractionResult> {
  onProgress?.('Reading PDF pages…')
  const { pages, totalPagesInPdf } = await readAllPages(file)
  if (!pages.length) throw new Error('No readable text found in that PDF')

  const chunks = buildChunks(pages)
  const items: QuotationItem[] = []
  const chunkFailures: { pages: number[]; message: string }[] = []

  // Was 2 full passes over the document (a genuine independent second read
  // to cross-check the first against — see reconcileChunkPasses) — and
  // before that flip-flopped between 1 and 3 chasing "AI service is busy,"
  // reverted back up each time because the THEORY at the time was that this
  // was a per-minute REQUEST-count ceiling or flat account-level
  // exhaustion, neither of which fewer passes was confirmed to fix.
  //
  // That theory was wrong. Confirmed 2026-09-01 against Groq's own
  // published limits: the free tier's real bottleneck is 6,000 TOKENS per
  // minute (rolling window), not request count or a daily quota — and
  // every extra pass literally doubles total token usage across the whole
  // document, which is the one thing that budget is actually counting.
  // Combined with the 60s inter-chunk spacing above (already sized to keep
  // ONE pass under that budget), a second pass no longer buys "more
  // reliable" so much as "twice the time, twice the total token spend."
  // Cut to 1: single pass, no cross-check between two independent reads —
  // but each page still gets its own dedicated, single-table AI call (the
  // per-page chunking fix from earlier the same day), which already does
  // most of the accuracy work the second pass existed to catch.
  const PASSES = 1
  const passOutcomes: { perChunk: (RawItem[] | null)[]; statedGrandTotal: number | null; lastError: (string | null)[] }[] = []
  for (let pass = 1; pass <= PASSES; pass++) {
    passOutcomes.push(await runOnePass(chunks, totalPagesInPdf, `Pass ${pass} of ${PASSES}`, onProgress))
  }

  let statedGrandTotal: number | null = null
  for (const p of passOutcomes) {
    if (statedGrandTotal == null && p.statedGrandTotal != null) statedGrandTotal = p.statedGrandTotal
  }

  chunks.forEach((chunk, chunkIndex) => {
    const passesForChunk = passOutcomes
      .map(p => p.perChunk[chunkIndex])
      .filter((x): x is RawItem[] => x !== null)

    // A chunk that failed every attempt in EVERY pass is a
    // real failure (routes through the same chunk_failed issue as before,
    // surfacing "AI service unavailable, try again"); one that succeeded in
    // even a single pass has real data — nothing to report as failed.
    if (passesForChunk.length === 0) {
      // The LAST pass's own error for this chunk (most recent attempt,
      // so the freshest read on current service state) — Groq's rate-limit
      // response states the exact wait when that's genuinely why every
      // attempt failed ("...try again in 12.3s...", see api/ai/chat.ts),
      // which is real information a caller with no Groq dashboard access
      // has no other way to see. Falls back to the generic sentence only
      // when nothing more specific was ever captured (e.g. every attempt
      // hit something that never threw a real Error at all).
      const realError = [...passOutcomes].reverse().map(p => p.lastError[chunkIndex]).find(m => m != null)
      chunkFailures.push({
        pages: chunk.map(p => p.page),
        message: realError || 'The AI service is busy right now — please try again in a moment.',
      })
      return
    }

    const reconciled = reconcileChunkPasses(passesForChunk)
    for (const raw of reconciled) {
      const reconciledPrice = reconcileRateAmount(numOrNull(raw.quantity), numOrNull(raw.unitPrice), numOrNull(raw.amount))
      const { label, description } = labelWithDescriptionFallback(stripAnnotationTokens(raw.label || ''), stripAnnotationTokens(raw.description || ''))
      items.push({
        id: uid(),
        room: (raw.room || '').trim(),
        category: normalizeCategory(raw.category),
        label,
        description,
        quantity: reconciledPrice.quantity,
        width: dimOrNull(raw.width),
        height: dimOrNull(raw.height),
        length: dimOrNull(raw.length) ?? extractCurtainLength(`${raw.label || ''} ${raw.description || ''}`),
        unitPrice: reconciledPrice.unitPrice,
        amount: reconciledPrice.amount,
        discount: numOrNull(raw.discount),
        tax: numOrNull(raw.tax),
        status: raw.status === 'delivered' || raw.status === 'pending' ? raw.status : '',
        sourcePage: typeof raw.page === 'number' ? raw.page : null,
      })
    }
  })

  const dedupedItems = dropUnpricedEchoes(items)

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
    // Confirmed live (Altaf/Mira Road quotation): "Smart Locks" is this
    // vendor's own section heading, printed above BOTH lock tables in the
    // document (a modular track-socket lock, and a separate face-recognition
    // main door lock) — a bare category title with no price of its own,
    // same failure shape as "Curtain Setup"/"LCD Panels" above, just missing
    // from this list until now. Leaked through as a phantom item with a
    // blank Qty/Unit Price.
    'smart locks',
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
    // This vendor prints TWO different phrasings of the same "N Scenes" clause
    // depending on which page it lands on — a short one on the cover/index
    // page ("Five Scenes...Addl. / Changes scenes will be charged") and a
    // longer one on the per-section terms ("Five Scenes...Addtional / Changes
    // in scenes will be charged", or "Two Scenes..." on a lighting-only
    // section). Only the short "Five" phrasing and the long "Two" phrasing
    // were ever listed here — the long "Five" phrasing (confirmed live,
    // leaking through as a phantom item with a fabricated Qty/Amount pulled
    // from unrelated numbers on the same page) was missing entirely.
    'five scenes per room free setup, addl. / changes scenes will be charged',
    'five scenes per room free setup, addtional / changes in scenes will be charged',
    'two scenes per room free setup, addtional / changes in scenes will be charged',
    'cost of the accessories will be charged extra',
    'cost of the accessories plug sockets, telephone point, tv point etc. will be charged extra',
    'remote cost will be extra',
    // Confirmed live (Altaf/Mira Road quotation): "SD Card Charges" (no
    // "Extra" suffix, unlike the WiFi/Camera disclaimer already listed above)
    // and the Smart Locks sections' own standard-rate disclaimer, both with
    // no price of their own — same phantom-item risk as every other
    // disclaimer line in this list.
    'sd card charges',
    'this is standard rates, actuall rate will be as per model',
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
  // An EXACT match against NON_PRODUCT_LABELS (the vendor's own fixed
  // phrases — "Subtotal", "Quote Value", "Installation Instruction & Setup
  // Charges", etc.) is unconditionally safe to drop regardless of whether
  // this specific row happens to carry a real amount — confirmed live
  // (Shivam's quotation): a Smart Locks table that prints amounts for its
  // OWN Subtotal/Installation/Quote Value rows (₹1,000 / ₹1,500 / ₹11,500)
  // had all three imported as phantom products once the amount==null gate
  // (added below for the exact-label check too, at the time) started
  // exempting anything priced. A row named EXACTLY "Quote Value" is never a
  // real product no matter what number sits next to it — that gate belongs
  // only on the FUZZY matching further down (prefix/pattern), which risks
  // colliding with a real mislabeled row's own wording (see
  // isNonProductLabelUnpriced's own comment) in a way an exact phrase match
  // against this vendor's own fixed administrative vocabulary cannot.
  // A Terms & Conditions clause's own leading number ("1 GST Extra 18%", "12
  // Five Scenes per room free setup...") is genuinely part of the row's own
  // text on the source page (readAllPages' own isTermsClauseLine filter only
  // catches a clause long enough and vocabulary-rich enough to be sure —
  // these two are both short enough, or worded plainly enough, to slip past
  // it) — confirmed live, reproducibly (harsh_shah.pdf, both live runs):
  // stripAnnotationTokens never touches a plain leading digit (only "Sr."/
  // "Qty."/"Watt:" tokens), so it survives into the label the AI returns,
  // and neither the exact match nor the prefix-fallback below ever matches
  // once that digit is glued onto the very front of the string — "1gstextra18"
  // and "gstextra18" (or "12fivescenes..." and "fivescenes...") diverge at
  // their first character, so neither exact equality nor a startsWith check
  // in either direction can ever succeed. Stripped once, here, before either
  // check runs: a genuine numbered clause always has this exact "1-2 digits
  // then whitespace" shape at its very start, and stripping it from a real
  // product label that merely happens to start with a number of its own
  // (e.g. "8 Channel Retrofit Wifi Modul") changes nothing — that string was
  // never going to match any entry in NON_PRODUCT_LABELS either way.
  const stripLeadingClauseNumber = (s: string): string => s.replace(/^\d{1,2}\s+/, '')
  function isNonProductLabelExact(label: string): boolean {
    return NON_PRODUCT_LABELS.has(normalizeForMatch(stripLeadingClauseNumber(label.trim())))
  }
  function isNonProductLabelUnpriced(label: string): boolean {
    const t = stripLeadingClauseNumber(label.trim())
    const normalized = normalizeForMatch(t)
    if (NON_PRODUCT_PATTERNS.some(re => re.test(t))) return true
    // A terms clause that wraps across a page/row boundary can get read as
    // only its FIRST half, or lose its number-prefix header entirely — both
    // confirmed live (Altaf's quotation): "Remote cost will be extra." split
    // so the extracted label was just "Remote cost will be" (missing
    // "extra."), and a wrapped clause's own number landed on its SECOND
    // line, invented as a fake Qty instead of being recognized as the same
    // clause. An exact match against the full known sentence above can't
    // catch a truncated fragment of it — this instead checks whether the
    // fragment is a genuine (not tiny/coincidental) PREFIX of a known
    // disclaimer, in either direction, gated on at least 15 normalized
    // characters so a short real product name can't accidentally qualify.
    if (normalized.length >= 15) {
      for (const known of NON_PRODUCT_LABELS) {
        if (known.length >= 15 && (known.startsWith(normalized) || normalized.startsWith(known))) return true
      }
    }
    return false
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
  // column-mislabeling mistake the prompt alone reliably prevents, and even
  // the multi-pass reconciliation above isn't a full guarantee against it — the
  // same garbled source text that fabricated a row in one pass can just as
  // easily fabricate a similar-looking one in another; it's the model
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
  // significantWords/FABRICATION_STOPWORDS now module-level (shared with
  // reconcileChunkPasses' label matching above) — no longer redeclared here.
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
  //
  // isNonProductLabel's exact/prefix matching is gated on the row carrying NO
  // real price data at all — confirmed live (Narayan's quotation): a "Curtain
  // Motor- GS/CM/001..." row, ₹153,972 and a real quantity of 12, came out of
  // the AI extraction step labeled just "Curtain Setup" — this page's own
  // section heading (right above the real row, "Curtain Setup" / "Sr. ...
  // Description" / "Curtain Motor- GS/CM/001(Upto..."), not the wrapped
  // product name it should have read instead. NON_PRODUCT_LABELS lists
  // "curtain setup" specifically because a BARE heading row with no numbers
  // of its own is genuinely junk elsewhere in this same file (the cover/
  // index page, already excluded upstream) — but exact text alone can't
  // tell that apart from a real, fully-priced row that simply got mislabeled
  // with the section title instead of its own name, and dropping THAT one
  // loses real money outright, not just a cosmetic label. A genuine bare
  // heading never carries a real amount of its own; requiring amount to be
  // null before this match applies keeps the junk-heading case working
  // exactly as before while never again discarding a row with a real price
  // attached just because of what its label happened to say.
  const fabricatedItems: QuotationItem[] = []
  const validItems = dedupedItems.filter(it => {
    if (!it.label || isBareNumberLabel(it.label)) return false
    if (isNonProductLabelExact(it.label)) return false
    if (it.amount == null && isNonProductLabelUnpriced(it.label)) return false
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
