import { describe, it, expect, vi } from 'vitest'
import * as XLSX from 'xlsx'
import { hasChinese, keepsCodes, translateToEnglish } from '../../modules/accounts/ciTranslate'
import { parseCiFile } from '../../modules/accounts/ciParse'
import { ciDraftsFromSaved, cleanCiDrafts } from '../../modules/accounts/shipments'

describe('hasChinese / keepsCodes', () => {
  it('detects Chinese only', () => {
    expect(hasChinese('SOCKET 黑色带USB插座')).toBe(true)
    expect(hasChinese('4T Aluminum alloy – black')).toBe(false)
  })
  it('requires model codes and sizes to survive', () => {
    expect(keepsCodes('GD-WB11 智能开关 86型', 'GD-WB11 smart switch type 86')).toBe(true)
    expect(keepsCodes('GD-WB11 智能开关', 'smart switch')).toBe(false)
  })
})

describe('translateToEnglish', () => {
  it('never calls the AI when nothing is Chinese', async () => {
    const ask = vi.fn()
    const r = await translateToEnglish([{ id: 'a', text: 'KNOB – gold' }], ask)
    expect(ask).not.toHaveBeenCalled()
    expect(r.found).toEqual({})
  })

  it('sends only the Chinese lines, and keeps only translations that pass the checks', async () => {
    const ask = vi.fn().mockResolvedValue('Here you go: ' + JSON.stringify([
      { id: 'a', en: 'Black socket with USB, 3 pcs, GD-WB11' },
      { id: 'b', en: 'Smart switch' },            // lost the code 86
      { id: 'c', en: '黑色插座 86' },              // still Chinese
      { id: 'zzz', en: 'not asked for' },
    ]))
    const r = await translateToEnglish([
      { id: 'a', text: '黑色带USB插座-3个 GD-WB11' },
      { id: 'b', text: '智能开关 86' },
      { id: 'c', text: '黑色插座 86' },
      { id: 'd', text: 'KNOB' },
    ], ask)
    const prompt = ask.mock.calls[0][0] as string
    expect(prompt).toContain('智能开关 86')
    expect(prompt).not.toContain('KNOB')
    expect(r.found).toEqual({ a: 'Black socket with USB, 3 pcs, GD-WB11' })
    expect(r.error).toBeUndefined()
  })

  it('reports an error instead of throwing when the AI cannot be reached', async () => {
    const r = await translateToEnglish([{ id: 'a', text: '开关' }], async () => { throw new Error('busy') })
    expect(r.found).toEqual({})
    expect(r.error).toBe('busy')
  })

  it('ignores a reply that is not JSON', async () => {
    const r = await translateToEnglish([{ id: 'a', text: '开关' }], async () => 'sorry, no')
    expect(r.found).toEqual({})
  })
})

describe('English text is kept on saved lines', () => {
  it('survives the draft round trip and is left off when blank', () => {
    const drafts = ciDraftsFromSaved([{ id: '1', supplierText: '开关', ourName: '', qty: 2, englishText: 'Switch' }, { id: '2', supplierText: 'KNOB', ourName: '', qty: 1 }])
    const { lines } = cleanCiDrafts(drafts)
    expect(lines[0].englishText).toBe('Switch')
    expect('englishText' in lines[1]).toBe(false)
  })
})

describe('stated total', () => {
  const book = (rows: unknown[][]) => XLSX.write(
    (() => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'CI'); return wb })(),
    { type: 'array', bookType: 'xlsx' }) as ArrayBuffer

  it('reads a labelled TOTAL row, and a bare total under the quantity column', async () => {
    const head = ['Sr.No', 'Description', 'QTY', 'Price']
    const a = await parseCiFile(book([head, [1, 'KNOB', 3, 1], [2, 'DIAL', 4, 1], ['TOTAL', '', 7, 8]]))
    expect(a.statedTotal).toBe(7)
    const b = await parseCiFile(book([head, [1, 'KNOB', 3, 1], [2, 'DIAL', 4, 1], ['', '', 7, 8]]))
    expect(b.statedTotal).toBe(7)
  })

  it('is absent when the invoice has no total row', async () => {
    const r = await parseCiFile(book([['Sr.No', 'Description', 'QTY'], [1, 'KNOB', 3]]))
    expect(r.statedTotal).toBeUndefined()
  })
})
