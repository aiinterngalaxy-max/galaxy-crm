import { describe, it, expect } from 'vitest'
import { extractCurtainLength, dimensionToFeet, dropUnpricedEchoes, reconcileRateAmount, buildChunks, labelWithDescriptionFallback } from '../quotationPdfExtraction'
import type { QuotationItem, PageText } from '../quotationPdfExtraction'

function item(overrides: Partial<QuotationItem>): QuotationItem {
  return {
    id: Math.random().toString(36),
    room: '', category: 'Elysia', label: 'Widget', description: '',
    quantity: 1, width: null, height: null, length: null,
    unitPrice: null, amount: 100, discount: null, tax: null,
    status: '', sourcePage: 1,
    ...overrides,
  }
}

describe('extractCurtainLength', () => {
  it('reads "Upto 10ft" out of a real curtain motor label', () => {
    expect(extractCurtainLength('Wifi Curtain Motor- GS/CM/001(Upto 10ft accessories). Automation in built / Manual / Remote Control.'))
      .toEqual({ value: 10, unit: 'ft' })
  })

  it('reads a metric unit', () => {
    expect(extractCurtainLength('Tabular Curtain Motor GS/CM/003 (Upto 3.5 mtr accessories).'))
      .toEqual({ value: 3.5, unit: 'mtr' })
  })

  it('returns null when no length is printed', () => {
    expect(extractCurtainLength('Motor Controller Double Channel-GS/CM/005')).toBeNull()
  })

  it('feeds cleanly into dimensionToFeet', () => {
    const d = extractCurtainLength('(Upto 10ft accessories).')
    expect(dimensionToFeet(d)).toBe(10)
  })
})

describe('reconcileRateAmount', () => {
  it('swaps qty/rate back when the AI read them reversed (real reported case: "5 MP Wifi Camera")', () => {
    // PDF states Qty 4, Rate 5,400, Amount 21,600 — AI returned quantity=5400, unitPrice=4
    expect(reconcileRateAmount(5400, 4, 21600)).toEqual({ quantity: 4, unitPrice: 5400, amount: 21600 })
  })

  it('leaves an ordinary row alone (quantity already smaller than rate)', () => {
    expect(reconcileRateAmount(4, 5400, 21600)).toEqual({ quantity: 4, unitPrice: 5400, amount: 21600 })
  })

  it('still backfills a missing rate from amount ÷ quantity after any swap check', () => {
    expect(reconcileRateAmount(4, null, 21600)).toEqual({ quantity: 4, unitPrice: 5400, amount: 21600 })
  })

  it('does not touch a null quantity or unitPrice', () => {
    expect(reconcileRateAmount(null, 5400, 21600)).toEqual({ quantity: null, unitPrice: 5400, amount: 21600 })
  })
})

describe('labelWithDescriptionFallback', () => {
  it('promotes description to label when the AI left label genuinely empty (real reported case: altaf.pdf Smart Locks row)', () => {
    const desc = 'A modular electrical system with a linear track and movable sockets, Equipped with surge protection, overload protection, and fire-resistant materials for secure use, with some having blue LED indicators on activated sockets. Length: 1.5 mtr Sockets: 4'
    expect(labelWithDescriptionFallback('', desc)).toEqual({ label: desc, description: '' })
  })

  it('leaves label and description alone when label is already present', () => {
    expect(labelWithDescriptionFallback('Presence Sensor', 'extra notes')).toEqual({ label: 'Presence Sensor', description: 'extra notes' })
  })

  it('leaves both empty when there is genuinely nothing to promote', () => {
    expect(labelWithDescriptionFallback('', '')).toEqual({ label: '', description: '' })
  })
})

describe('dropUnpricedEchoes', () => {
  it('drops an unpriced echo of a priced row with the same name', () => {
    const priced = item({ label: 'Zero fire 4 key switches', amount: 24960, quantity: 4 })
    const echo = item({ label: 'Zero fire 4 key switches', amount: null, quantity: null })
    const result = dropUnpricedEchoes([priced, echo])
    expect(result).toEqual([priced])
  })

  it('drops the echo regardless of which one comes first', () => {
    const priced = item({ label: 'HUB for controlling All devices', amount: 9300 })
    const echo = item({ label: 'HUB for controlling All devices', amount: null, quantity: null })
    const result = dropUnpricedEchoes([echo, priced])
    expect(result).toEqual([priced])
  })

  it('keeps two distinct real rows even if one has no amount', () => {
    const a = item({ label: 'Presence Sensor', amount: 4740 })
    const b = item({ label: 'Smart Video Door Bell', amount: null, quantity: null })
    const result = dropUnpricedEchoes([a, b])
    expect(result).toEqual([a, b])
  })

  it('keeps two rows that both have an amount, even if similarly named (handled elsewhere)', () => {
    const a = item({ label: 'Zero fire 4 key switches', amount: 24960 })
    const b = item({ label: 'Zero fire 4 key switches', amount: 24960 })
    const result = dropUnpricedEchoes([a, b])
    expect(result).toEqual([a, b])
  })

  it('keeps two rows that both lack an amount (ambiguous, not deduped)', () => {
    const a = item({ label: 'Presence Sensor', amount: null, quantity: null })
    const b = item({ label: 'Presence Sensor', amount: null, quantity: null })
    const result = dropUnpricedEchoes([a, b])
    expect(result).toEqual([a, b])
  })
})

describe('buildChunks', () => {
  // Regression coverage for the SINGLE_CALL_TOTAL_BUDGET early-return
  // predating (and never actually covered by) the "never combine different
  // pages into one chunk" fix (commit 18d6989) — it summed characters across
  // every filtered page with no check on how many distinct pages that total
  // came from, so a small multi-page document still went out as one combined
  // multi-table call. Confirmed live, twice reproducibly (deepak_chunda.pdf,
  // Elysia page 2 + Fiber Optics page 6 combined under budget): every row's
  // unitPrice/amount came back null, with Stage-1 text confirmed already
  // correct — the AI losing the numeric columns specifically when asked to
  // hold two structurally different tables in mind for one call. Splitting
  // by page here eliminated the systematic (100%-repro) failure; each page
  // now gets its own call, same as any other multi-page document.
  function page(n: number, text: string): PageText { return { page: n, text } }

  it('never combines two different pages into one chunk, even when both fit comfortably under the single-call budget', () => {
    const pages = [page(2, 'Elysia table text, short'), page(6, 'Fiber Optics table text, short')]
    const chunks = buildChunks(pages)
    expect(chunks.length).toBe(2)
    expect(chunks[0].map(p => p.page)).toEqual([2])
    expect(chunks[1].map(p => p.page)).toEqual([6])
  })

  it('still sends a genuinely single-page document as one chunk', () => {
    const pages = [page(2, 'One page of table text, short')]
    const chunks = buildChunks(pages)
    expect(chunks.length).toBe(1)
    expect(chunks[0].map(p => p.page)).toEqual([2])
  })
})
