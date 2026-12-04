import { describe, it, expect } from 'vitest'
import { filterGeneratedDocuments, documentTotal } from '../../modules/accounts/generatedDocuments'
import type { AccountDocument } from '../../types'

function make(id: string, invoiceNumber: string, buyerName: string, saved: string): AccountDocument {
  return {
    id,
    invoiceNumber,
    savedAt: { toDate: () => new Date(saved) },
    extractedData: { buyerName, items: [{ id: 'a', description: 'x', quantity: 3, unitPrice: 10.5 }] },
  } as unknown as AccountDocument
}

const docs = [
  make('1', 'INV-001', 'Asha Mehta', '2026-11-01T10:00:00Z'),
  make('2', 'INV-002', 'Ravi Kumar', '2026-12-03T10:00:00Z'),
]
const dayKey = (d: Date) => d.toISOString().slice(0, 10)
const ids = (search = '', from = '', to = '') =>
  filterGeneratedDocuments(docs, { search, from, to }, dayKey).map(d => d.id)

describe('generated documents list', () => {
  it('shows newest saved first', () => expect(ids()).toEqual(['2', '1']))
  it('searches by buyer, ignoring case', () => expect(ids('asha')).toEqual(['1']))
  it('searches by invoice number', () => expect(ids('002')).toEqual(['2']))
  it('includes both ends of the date range', () => {
    expect(ids('', '2026-11-01', '2026-11-01')).toEqual(['1'])
    expect(ids('', '2026-11-02')).toEqual(['2'])
  })
  it('totals the line items', () => expect(documentTotal(docs[0])).toBe(31.5))
})
