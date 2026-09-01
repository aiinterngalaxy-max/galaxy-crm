import { describe, it, expect } from 'vitest'
import { extractCurtainLength, dimensionToFeet } from '../quotationPdfExtraction'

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
