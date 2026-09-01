import { describe, it, expect } from 'vitest'
import { extractCurtainLength, dimensionToFeet, dropUnpricedEchoes } from '../quotationPdfExtraction'
import type { QuotationItem } from '../quotationPdfExtraction'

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
