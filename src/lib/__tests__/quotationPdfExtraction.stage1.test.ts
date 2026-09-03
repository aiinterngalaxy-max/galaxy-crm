/**
 * Offline Stage-1 diagnostic/regression harness for quotationPdfExtraction.ts.
 *
 * Runs ONLY the deterministic row-clustering stage (readAllPages) plus page
 * filtering (buildChunks) against real sample quotation PDFs — no AI call,
 * no cost, no network. Most "wrong qty/missing product" reports are already
 * decidable at this stage: if the row-clustered text handed to the AI is
 * already wrong, no prompt fix downstream can recover it.
 *
 * Fixture PDFs live in ./fixtures (gitignored — real client quotations,
 * never committed). This test is skipped entirely if that folder is empty
 * so it never fails a fresh checkout that doesn't have the fixtures.
 */
import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import path from 'node:path'

// pdfjs-dist's main (browser) build touches DOMMatrix at import time and
// resolves its worker script via a `new URL(..., import.meta.url)` that only
// Vite's browser bundling step can rewrite to something loadable — neither
// exists in this Node test environment, and readAllPages (production code,
// correct for the browser) isn't changed just to accommodate this harness.
// Redirecting the dynamic `import('pdfjs-dist')` inside readAllPages to the
// package's own Node-targeted legacy build, with the worker disabled (main-
// thread parsing — fine for a one-off test read), keeps production code
// untouched while still exercising its exact row-clustering logic here.
vi.mock('pdfjs-dist', async () => {
  const legacy = await import('pdfjs-dist/legacy/build/pdf.mjs')
  return {
    ...legacy,
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: (params: Record<string, unknown>) =>
      (legacy.getDocument as (p: Record<string, unknown>) => ReturnType<typeof legacy.getDocument>)({ ...params, disableWorker: true }),
  }
})

const { readAllPages, buildChunks, isLightingPage } = await import('../quotationPdfExtraction')

const FIXTURES_DIR = path.join(__dirname, 'fixtures')

function loadFixture(name: string): File {
  const buf = readFileSync(path.join(FIXTURES_DIR, name))
  return new File([buf], name, { type: 'application/pdf' })
}

const haveFixtures = existsSync(FIXTURES_DIR) && readdirSync(FIXTURES_DIR).some(f => f.endsWith('.pdf'))

describe.skipIf(!haveFixtures)('quotationPdfExtraction Stage 1 (row clustering)', () => {
  const fixtures = haveFixtures ? readdirSync(FIXTURES_DIR).filter(f => f.endsWith('.pdf')) : []

  for (const fixture of fixtures) {
    it(`reads ${fixture} without throwing, and reports per-page row output`, async () => {
      const file = loadFixture(fixture)
      const { pages, totalPagesInPdf } = await readAllPages(file)
      expect(pages.length).toBeGreaterThan(0)

      const chunks = buildChunks(pages)
      const keptPages = chunks.flat().map(p => p.page)
      const droppedPages = pages.map(p => p.page).filter(p => !keptPages.includes(p))

      console.log(`\n=== ${fixture} — ${pages.length}/${totalPagesInPdf} pages read, ${droppedPages.length} dropped (cover/room/lighting): [${droppedPages.join(', ')}] ===`)

      for (const p of pages) {
        const lighting = isLightingPage(p.text)
        const hasCurtainMotor = /curtain\s*motor/i.test(p.text)
        const hasSrRows = /\bSr\.\d+\b/.test(p.text)
        if (lighting || hasCurtainMotor || hasSrRows) {
          console.log(`--- page ${p.page} (lighting=${lighting}, curtainMotor=${hasCurtainMotor}) ---`)
          console.log(p.text)
        }
      }
    }, 30000)
  }

  // Regression coverage for the "Motor Controller Double"/"Channel-GS/CM/005"
  // trailing-run fix (see readAllPages' isLabelFragmentWithNumericEcho and
  // the Sr-row-boundary comment on the trailing-run merge) — confirmed live
  // against BOTH altaf.pdf (a numeric per-room-total echo glued onto the
  // fragment line by Y_TOLERANCE) and jimir_shah.pdf (the fragment sits
  // between two real, already-complete Sr rows with no table-end marker
  // between them at all). Both previously left "Channel-GS/CM/005" — this
  // product's own model-code suffix — orphaned on its own line, never
  // merged into Sr.7's real product name.
  it.skipIf(!haveFixtures)('merges the Curtain Setup motor-controller model-code suffix into its own row, not an orphan line (altaf.pdf, jimir_shah.pdf)', async () => {
    for (const fixture of ['altaf.pdf', 'jimir_shah.pdf']) {
      if (!fixtures.includes(fixture)) continue
      const { pages } = await readAllPages(loadFixture(fixture))
      const fullText = pages.map(p => p.text).join('\n')
      expect(fullText).toMatch(/Motor Controller Double\s*Channel-GS\/CM\/005/)
      expect(fullText).not.toMatch(/^Channel-GS\/CM\/005\s*$/m)
    }
  }, 30000)

  // Regression coverage for the labelReadsIncomplete fix in the backward
  // prefix-merge walk — the guard that decides whether a short standalone
  // text line between two Sr rows belongs to the row AFTER it (as a missing
  // prefix) or the row BEFORE it (as an already-attached suffix it should
  // leave alone). Two real, opposite-direction fixtures pin both halves of
  // this: Jimir Shah's "eap 225 router" (WiFi Setup) is a genuine, complete
  // row in its own right and must NOT steal "Night Detector" — the real
  // trailing suffix of the Wifi Camera row before it; Narayan's and Deepak
  // Chunda's "Zero-fire 8-key switches (4-way scenario...)" (Elysia) rows
  // must NOT steal "Composite Switch" — the real trailing suffix of the
  // Intelligent Dimming Switch row before them — even though, mid-walk,
  // their own accumulating label still carries an unmatched "(" that a
  // naive "any unmatched paren anywhere" check would wrongly read as still
  // incomplete.
  it.skipIf(!haveFixtures)('does not let a Sr row steal the row before it\'s own trailing suffix text (jimir_shah.pdf, narayan.pdf, deepak_chunda.pdf)', async () => {
    if (fixtures.includes('jimir_shah.pdf')) {
      const { pages } = await readAllPages(loadFixture('jimir_shah.pdf'))
      const fullText = pages.map(p => p.text).join('\n')
      expect(fullText).not.toMatch(/Night Detector\s*eap/i)
    }
    for (const fixture of ['narayan.pdf', 'deepak_chunda.pdf']) {
      if (!fixtures.includes(fixture)) continue
      const { pages } = await readAllPages(loadFixture(fixture))
      const fullText = pages.map(p => p.text).join('\n')
      expect(fullText).not.toMatch(/Composite Switch\s*Zero-fire 8-key/i)
      expect(fullText).toMatch(/Switch With 2 Way\s*Composite Switch/i)
    }
  }, 30000)

  // Regression coverage for the mirror case of the check just above — same
  // underlying shape (a color-list line sitting between two Sr rows, mixed
  // with real label text so isColorListLine doesn't drop it), but the OLD
  // release-back check only read the BOUNDING row's own label
  // (nextLabel — Sr.8's row-line text, "Grey / Gold way scenario + 4-way
  // load") for an unmatched open paren, which has none at all, so it never
  // fired. Confirmed live on jimir_shah.pdf: "Zero-fire 8-key switches (4-"
  // — the real start of Sr.8's own name — was staying glued onto Sr.6's
  // label ("Zero fire 4 key switches Zero-fire 8-key switches (4-") instead
  // of being released for Sr.8's own backward prefix-walk. The real signal
  // was on the fragment ITSELF, not the bounding row: it ends mid-sentence
  // with its own unmatched "(", which can only mean its name continues in
  // what comes after it.
  it.skipIf(!haveFixtures)('releases a color-list-mixed fragment ending in an unmatched open paren back to the next row instead of the row before it (jimir_shah.pdf)', async () => {
    if (!fixtures.includes('jimir_shah.pdf')) return
    const { pages } = await readAllPages(loadFixture('jimir_shah.pdf'))
    const fullText = pages.map(p => p.text).join('\n')
    expect(fullText).toMatch(/Sr\.6\s*\t\s*Zero fire 4 key switches\s*\t\s*Qty\.7/i)
    expect(fullText).not.toMatch(/Zero fire 4 key switches\s*Zero-fire 8-key/i)
  }, 30000)

  // Regression coverage for the "nextLooksSubstantial" (2+ words) narrowing
  // of the trailing-run merge's Sr-row boundary — a first attempt at the
  // Motor Controller fix above (checking only "non-empty, not
  // lowercase/paren-starting") was too loose and caused a real regression on
  // Narayan's Elysia table: "SMART VIDEO DOOR PHONE" sits between Sr.13's
  // own complete row ("Presence Sensor") and Sr.17's row, whose own label is
  // just the bare abbreviation "VDP" — capitalized and non-empty, so the
  // old check wrongly called it "complete" and let Sr.13 steal the fragment
  // as its own suffix instead of leaving it for Sr.17 (its real owner,
  // "VDP SMART VIDEO DOOR PHONE" per the source PDF, though the row-
  // clustering alone still doesn't confidently attach it there either —
  // "never guess wrong" leaves it unmerged rather than reattaching it
  // automatically).
  it.skipIf(!haveFixtures)('does not let a short Sr row steal a preceding row\'s trailing text just because it starts with a capital letter (narayan.pdf)', async () => {
    if (!fixtures.includes('narayan.pdf')) return
    const { pages } = await readAllPages(loadFixture('narayan.pdf'))
    const fullText = pages.map(p => p.text).join('\n')
    expect(fullText).not.toMatch(/Presence Sensor\s*SMART VIDEO DOOR PHONE/i)
  }, 30000)

  // Regression coverage for the multi-line jPrevIsCompletedRow lookback fix
  // — confirmed live (Sachin's Vitrum table): "+ SKT" is the real trailing
  // suffix of Sr.32's own part code ("...+2 SOCKET + SKT"), sitting TWO
  // lines after Sr.32's own numeric row ("SOCKET" in between). A
  // single-line-only jPrev check couldn't see back far enough to recognize
  // Sr.32 as the real owner, so Sr.41's own backward prefix-walk wrongly
  // grabbed "+ SKT" as if it were ITS missing prefix ("+ SKT GF-32A")
  // instead of leaving it alone.
  it.skipIf(!haveFixtures)('does not let a row steal trailing text from a completed row two lines back (sachin.pdf)', async () => {
    if (!fixtures.includes('sachin.pdf')) return
    const { pages } = await readAllPages(loadFixture('sachin.pdf'))
    const fullText = pages.map(p => p.text).join('\n')
    expect(fullText).not.toMatch(/\+\s*SKT\s*GF-32A/i)
    expect(fullText).toMatch(/GF-32A\s*\t\s*32A RELAY/i)
  }, 30000)

  // Regression coverage for the trailing-run boundary's nextLooksSubstantial
  // check reading only the single column right after the Sr number —
  // confirmed live (Sachin's Vitrum/Zigbee table, via extractQuotationPdf
  // end-to-end, not just this Stage-1 layer): that table's own layout splits
  // a row's label across TWO columns ("Part Code" then "Specifications"
  // right next to it — "GF-32A" / "32A RELAY" for Sr.41), so reading column
  // 1 alone saw only the one-word "GF-32A" and wrongly judged Sr.41 "not
  // substantial enough" to bound Sr.32's own trailing run — discarding
  // Sr.32's real suffix ("SOCKET" / "+ SKT") entirely instead of merging it
  // in. Fixed by walking forward through every consecutive still-label-
  // shaped column, not just the first one, when deciding whether the next
  // Sr row already reads as a complete name.
  it.skipIf(!haveFixtures)('merges a row\'s trailing suffix even when the next row\'s own label is split across two columns (sachin.pdf)', async () => {
    if (!fixtures.includes('sachin.pdf')) return
    const { pages } = await readAllPages(loadFixture('sachin.pdf'))
    const fullText = pages.map(p => p.text).join('\n')
    expect(fullText).toMatch(/Sr\.32\s*\t[^\n]*SOCKET[^\n]*\+ SKT/i)
    expect(fullText).not.toMatch(/^SOCKET\s*$/m)
    expect(fullText).not.toMatch(/^\+\s*SKT\s*$/m)
  }, 30000)

  // Regression coverage for the isBareNumericJunkRow trailing-run boundary
  // fix — confirmed live (Sunil Patil's quotation): the document's ONE real
  // product row (Sr.1, "8 Channel Retrofit Wifi Modul", Qty 1, Rate 10500)
  // has its own label text sitting entirely on the line BELOW its numeric
  // columns, with no label of its own on the priced line at all. Rows 2-5
  // are bare, unpriced placeholder Sr rows (blank or "0") that an earlier
  // merge pass glues into one combined junk line ("2 3 0 4 0 5 0" — never
  // Sr-prefixed, since it never carries a real comma-grouped price). Before
  // this fix, Sr.1's trailing-run walk hit that junk line immediately after
  // "8 Channel Retrofit Wifi Modul" and discarded the ENTIRE run rather than
  // accepting what it had already collected — leaving the real product's
  // own name stranded as an orphaned line and Sr.1 itself unlabeled.
  it.skipIf(!haveFixtures)('merges a trailing label line into its row even when followed by an unlabeled numeric-junk row (sunil_patil.pdf)', async () => {
    if (!fixtures.includes('sunil_patil.pdf')) return
    const { pages } = await readAllPages(loadFixture('sunil_patil.pdf'))
    const fullText = pages.map(p => p.text).join('\n')
    expect(fullText).toMatch(/Sr\.1\s*\t\s*8 Channel Retrofit Wifi Modul\s*\t\s*Qty\.1/i)
    expect(fullText).not.toMatch(/^8 Channel Retrofit Wifi Modul\s*$/m)
  }, 30000)

  // Regression coverage for three fixes confirmed live against Lalaram's
  // Curtain Setup table, all on the same page:
  // (1) isPriceish-gated Sr/Qty labeling — Sr.10's row ("extra Curtain
  //     Track (Ft.) Straight tabular", Qty 2, Rate 480, Amount 960) has
  //     every number under 1,000 (no comma-grouped amount anywhere), so the
  //     PRICE_LIKE-only gate never triggered Sr/Qty labeling on it at all —
  //     invisible to every downstream prefix/suffix/trailing-run merge.
  // (2) nextLooksSubstantial's startsWith('(') narrowing — Sr.9's own
  //     trailing suffix ("Straight") was discarded outright (not merged)
  //     because Sr.10's label ("extra Curtain Track (Ft.)") starts with a
  //     lowercase word and the old check wrongly read that as "not yet
  //     substantial enough to bound the run."
  // (3) the startsWithBareModelCode addition to labelReadsIncomplete —
  //     Sr.5's own prefix ("Tabular Curtain Motor") was left unclaimed by
  //     Sr.5's own backward walk (blocked by jPrevIsCompletedRow, since
  //     Sr.5's raw label already read as the bare model code "GS/CM/003
  //     (Upto 10ft" with no leading paren) and instead got stolen by Sr.2's
  //     own trailing-run walk as if it were Sr.2's own suffix.
  it.skipIf(!haveFixtures)('correctly labels a sub-1000 row, keeps a lowercase-starting row from losing its own suffix, and stops a bare model-code row from losing its prefix to its neighbor (lalaram_curtain.pdf)', async () => {
    if (!fixtures.includes('lalaram_curtain.pdf')) return
    const { pages } = await readAllPages(loadFixture('lalaram_curtain.pdf'))
    const fullText = pages.map(p => p.text).join('\n')
    expect(fullText).toMatch(/Sr\.10\s*\t\s*extra Curtain Track \(Ft\.\) Straight tabular\s*\t\s*Qty\.2/i)
    expect(fullText).toMatch(/Sr\.9\s*\t\s*extra Curtain Track \(Ft\.\) Straight\s*\t\s*Qty\.36/i)
    expect(fullText).toMatch(/Sr\.5\s*\t\s*Tabular Curtain Motor GS\/CM\/003/i)
    expect(fullText).not.toMatch(/Remote Control\.\s*Tabular Curtain Motor/i)
  }, 30000)

  // Regression coverage for the isBareRoomNumber trailing-run fix —
  // confirmed live (Ruchir's Curtain Setup table): a lone "2" — this
  // vendor's own per-room quantity echo, printed under the "Living" column
  // header — sits on its own standalone line (no tab) between Sr.2's real
  // suffix ("Manual / Remote Control.") and the table's Subtotal marker.
  // Before this fix, the trailing-run walk's isTextOnlyShort check accepted
  // it as ordinary label-continuation text with nothing to rule out a bare
  // digit, producing "...Manual / Remote Control. 2" instead of stopping at
  // the real suffix.
  it.skipIf(!haveFixtures)('does not glue a standalone per-room quantity echo digit onto a row\'s own label (ruchir.pdf)', async () => {
    if (!fixtures.includes('ruchir.pdf')) return
    const { pages } = await readAllPages(loadFixture('ruchir.pdf'))
    const fullText = pages.map(p => p.text).join('\n')
    expect(fullText).toMatch(/Remote Control\.\s*\t\s*Qty\.2/i)
    expect(fullText).not.toMatch(/Remote Control\.\s*2\s*\t/i)
  }, 30000)

  // Regression coverage for two fixes confirmed live against Manoj
  // Bokadia's quotation:
  // (1) the trailing-run "restated caption" guard — "IR - RF" (this
  //     vendor's own Colors-column value for Sr.11's row, "IR - RF
  //     Controller Controller") sits on its own standalone line between
  //     Sr.8's suffix ("...load control)") and Sr.11's row. Before this
  //     fix, Sr.8's own trailing run swept it up as its own suffix
  //     ("...control) IR - RF") even though it's an exact restatement of
  //     Sr.11's own label start — the same shape already guarded against
  //     in the backward prefix-walk (Altaf's own "IR - RF"/"IR - RF
  //     Controller"), now applied symmetrically to the forward walk.
  // (2) the implausible-Qty guard on the 2-candidate Sr/Qty labeling path —
  //     Sr.1's own row ("5 MP Wifi Camera...") has no real Qty column on
  //     its own line at all (this table's Qty column prints on a separate
  //     line per row); the only other candidate before the price is really
  //     the Rate (5,400), which used to get mislabeled "Qty.5400" outright
  //     — an implausible quantity no real order in this file's history
  //     ever approaches. Now left bare instead of mislabeled.
  it.skipIf(!haveFixtures)('does not let a restated Colors-column caption get stolen as a neighboring row\'s suffix, and does not mislabel an implausibly large Rate as Qty (manoj_bokadia.pdf)', async () => {
    if (!fixtures.includes('manoj_bokadia.pdf')) return
    const { pages } = await readAllPages(loadFixture('manoj_bokadia.pdf'))
    const fullText = pages.map(p => p.text).join('\n')
    expect(fullText).not.toMatch(/control\)\s*IR - RF/i)
    expect(fullText).toMatch(/Sr\.11\s*\t\s*IR - RF Controller Controller/i)
    expect(fullText).not.toMatch(/Qty\.5400/i)
  }, 60000)

  // Regression coverage for the isColorListToken tab-joined-line fix —
  // confirmed live (Nishit's quotation): Sr.1's own real label prefix
  // ("Zero-fire 4 -key switch") happens to land at the exact same Y
  // position as its row's own "Black / White /" Colors-column text,
  // clustering them into ONE tab-joined 2-column line — unlike every other
  // confirmed Colors-column case in this file, where the Colors text sits
  // on its own separate line and isColorListLine's own no-tab gate is
  // enough. A tab-joined line can never pass isTextOnlyShort either, so
  // neither this line nor its matching suffix line below ("Grey / Gold /
  // (4-way load control)") could ever be merged into Sr.1's row by
  // anything downstream, leaving Sr.1 with a completely EMPTY label
  // instead of just a truncated one.
  it.skipIf(!haveFixtures)('strips a Colors-column value glued by Y-clustering onto a row\'s own label line instead of losing the whole label (nishit.pdf)', async () => {
    if (!fixtures.includes('nishit.pdf')) return
    const { pages } = await readAllPages(loadFixture('nishit.pdf'))
    const fullText = pages.map(p => p.text).join('\n')
    expect(fullText).toMatch(/Sr\.1\s*\t\s*Zero-fire 4 -key switch \(4-way load control\)\s*\t\s*Qty\.5/i)
    expect(fullText).not.toMatch(/Black \/ White/i)
  }, 60000)

  // Regression coverage for the hasOrphanedQtyPlaceholder fix — confirmed
  // live (Manoj Bokadia's WiFi Setup table): the "Deco - / eap 225 router"
  // row's own real Qty (5) sits on a separate orphaned line further down
  // the page, so its own numeric row prints "3 \t - \t 4,900 \t ...": a
  // lone Sr digit followed by a bare "-" placeholder, not a second numeric
  // candidate. The pre-existing 2-candidate-only Sr labeling had NO branch
  // for a single candidate at all, leaving this row's Sr number bare —
  // indistinguishable from junk to the model, and confirmed live to simply
  // be dropped from extraction entirely, not misread. Deliberately narrow
  // (gated on column 1 being EXACTLY "-", not just any single-candidate
  // row) — an earlier, unconditional version of this same fix was
  // confirmed live to ALSO mislabel an unrelated stray digit in front of a
  // "Subtotal" row and a per-room quantity echo digit on two OTHER
  // documents as fake "Sr.N" rows, corrupting them instead.
  //
  // Updated for the isBareLabelTabJoinedCandidate fix (below): Sr.3's own
  // real name, "Deco - eap 225 router", sits on the line immediately
  // before this row as a tab-joined two-column fragment ("Deco - \t eap
  // 225 router" — a Y-clustering split, not a genuine second table
  // column). It's now correctly merged into the row instead of being left
  // as an orphan line above a bare "-" placeholder, so this assertion was
  // updated from expecting the bare placeholder to expecting the real,
  // now-complete label.
  it.skipIf(!haveFixtures)('labels a lone Sr digit followed by an orphaned-Qty placeholder dash, and recovers its real label from the tab-joined line above it, without mislabeling Subtotal or per-room echo digits elsewhere (manoj_bokadia_19p.pdf, altaf.pdf, lalaram_curtain.pdf, ruchir.pdf)', async () => {
    if (!fixtures.includes('manoj_bokadia_19p.pdf')) return
    const { pages } = await readAllPages(loadFixture('manoj_bokadia_19p.pdf'))
    const fullText = pages.map(p => p.text).join('\n')
    expect(fullText).toMatch(/Sr\.3\s*\t\s*Deco - eap 225 router\s*\t\s*4,900/i)
    expect(fullText).not.toMatch(/^3\s*\t\s*-\s*\t\s*4,900/im)
    expect(fullText).not.toMatch(/^Deco - \t eap 225 router\s*$/im)
    // The other 3 documents are checked by their own dedicated tests above
    // (altaf.pdf, lalaram_curtain.pdf, ruchir.pdf) — this test exists
    // purely to name them here too, so a future regression in THIS fix
    // specifically is easy to find by searching for it.
  }, 60000)

  // Regression coverage for the orphanQtyEligibleSrNumbers fix — confirmed
  // live, the SAME WiFi Setup table, a DIFFERENT row (Sr.1, "5 MP Wifi
  // Camera with 2 way Audio, with Motion Detector, Night Detector"). This
  // row's only two numeric candidates are Sr (1) and what looks like a
  // second candidate right after it (5400) — but 5400 is really the Rate,
  // not the Qty (looksLikeImplausibleQty, an already-existing check, left
  // it correctly unlabeled for exactly this reason). The row's REAL Qty
  // (4) turned out to be sitting on its own bare orphaned line further
  // down the page, past this row's own trailing suffix text ("Night
  // Detector") — previously silently discarded as if it were an ordinary
  // per-room quantity echo digit (the isBareRoomNumber case, confirmed
  // correct and still needed for Ruchir's document), losing the row's real
  // Qty entirely rather than just leaving it ambiguous.
  it.skipIf(!haveFixtures)('recovers a row\'s real orphaned Qty digit from its own trailing run instead of discarding it as per-room noise (manoj_bokadia_19p.pdf)', async () => {
    if (!fixtures.includes('manoj_bokadia_19p.pdf')) return
    const { pages } = await readAllPages(loadFixture('manoj_bokadia_19p.pdf'))
    const fullText = pages.map(p => p.text).join('\n')
    expect(fullText).toMatch(/Sr\.1\s*\t\s*5 MP Wifi Camera with 2 way Audio, with Motion Detector, Night Detector Qty\.4\s*\t\s*5400/i)
  }, 60000)

  // Regression coverage for extending isBareLabelTabJoinedCandidate to a
  // genuinely EMPTY label column, not just the "-" placeholder — confirmed
  // live end-to-end (nishit.pdf's LCD Panels table, Sr.9, "1-GS-T2E-TPA10-M2A
  // MAX is a Smart Central Control Panel, Zigbee & Bluetooth support chips,
  // integrate Zigbee and Bluetooth gateway functions, support Bluetooth BLE &
  // BLE mesh Sub-devicee."). Unlike Manoj Bokadia's Sr.3 above (whose own raw
  // line prints a literal "-" placeholder where its label would be, from
  // hasOrphanedQtyPlaceholder), this row's own raw line has NOTHING at all
  // between "Sr.9" and "Qty.1" — no placeholder character, just an empty
  // column — because this row never went through hasOrphanedQtyPlaceholder in
  // the first place (its own line has zero numeric candidates at all, not
  // one). Its real name sits on the line immediately above as a tab-joined
  // two-column fragment ("GS-T2E-TPA1 \t Bluetooth support chips, integrate
  // Zigbee and" — a Y-clustering split of the same wrapped label line, not a
  // genuine second table column), which the old "-"-only check couldn't
  // touch (isTextOnlyShort requires no tab at all, and the row's own label
  // wasn't literally "-"). Confirmed live end-to-end: with the label left
  // fully blank, the model reconstructed a garbled, incomplete model code
  // ("GS-T2E-TPA0-M2A") with none of the row's real description text at all
  // — a real, deterministic loss, not run-to-run variance (identical on two
  // independent live calls). This test only recovers the SAME-line-above
  // fragment (the forward suffix half — "0-M2A" and "Bluetooth gateway
  // functions..." two lines further down — is a separate, still-open gap not
  // addressed by this fix); a partial, verbatim-sourced label is still a
  // strictly better model input than a totally blank one.
  it.skipIf(!haveFixtures)('recovers a row\'s real label from a tab-joined line above it even when the row itself has NO placeholder at all, not just a bare "-" (nishit.pdf)', async () => {
    if (!fixtures.includes('nishit.pdf')) return
    const { pages } = await readAllPages(loadFixture('nishit.pdf'))
    const fullText = pages.map(p => p.text).join('\n')
    expect(fullText).toMatch(/Sr\.9\s*\t\s*GS-T2E-TPA1 Bluetooth support chips, integrate Zigbee and\s*\t\s*Qty\.1/i)
    expect(fullText).not.toMatch(/^GS-T2E-TPA1\s*\t\s*Bluetooth support chips, integrate Zigbee and\s*$/im)
    expect(fullText).not.toMatch(/Sr\.9\s*\t\s*Qty\.1/i)
  }, 60000)
})
