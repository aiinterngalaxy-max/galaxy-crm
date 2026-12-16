import { describe, it, expect } from 'vitest'
import { cleanOutstanding, cleanLedger, secretMatches } from '../../../api/tally-sync'

const id = 'a'.repeat(40)

describe('api/tally-sync validation', () => {
  it('keeps only whitelisted outstanding fields', () => {
    const r = cleanOutstanding({ id, kind: 'receivable', party: 'P', billRef: 'B1', pending: 10, dueDate: '2026-04-30', secret: 'x', phone: '1' })
    expect(r).toEqual({ id, kind: 'receivable', party: 'P', billRef: 'B1', pending: 10, dueDate: '2026-04-30' })
  })
  it('rejects bad outstandings', () => {
    expect(cleanOutstanding({ id: '../x', kind: 'receivable', party: 'P', billRef: 'B', pending: 1 })).toBeNull()
    expect(cleanOutstanding({ id, kind: 'other', party: 'P', billRef: 'B', pending: 1 })).toBeNull()
    expect(cleanOutstanding({ id, kind: 'payable', party: 'P', billRef: 'B', pending: -1 })).toBeNull()
    expect(cleanOutstanding({ id, kind: 'payable', party: 'P', billRef: 'B', pending: NaN })).toBeNull()
  })
  it('ledgers', () => {
    expect(cleanLedger({ id, name: 'Cash', group: 'Bank Accounts', balance: 5, side: 'Dr', extra: 1 })).toEqual({ id, name: 'Cash', group: 'Bank Accounts', balance: 5, side: 'Dr' })
    expect(cleanLedger({ id, name: 'Cash', group: 'G', balance: 5, side: 'X' })).toBeNull()
  })
  it('secret check', () => {
    expect(secretMatches('abc', 'abc')).toBe(true)
    expect(secretMatches('abd', 'abc')).toBe(false)
    expect(secretMatches('abc', undefined)).toBe(false)
    expect(secretMatches(undefined, 'abc')).toBe(false)
  })
})

import { cleanInvoice } from '../../../api/tally-sync'

describe('api/tally-sync invoices', () => {
  const base = { id, voucherNo: '378', date: '2026-12-04', party: 'Ashish Diwan', dispatchedThrough: 'Courier', items: [{ name: 'Switch', description: '6A', qty: 15, unit: 'Nos' }] }
  it('keeps only client, date, number, dispatch and stock lines', () => {
    const r = cleanInvoice({ ...base, amount: 16247, address: 'Kandivali', items: [{ ...base.items[0], rate: 107.8, amount: 1617 }] })
    expect(r).toEqual(base)
  })
  it('dispatch is optional', () => {
    const noVia: Record<string, unknown> = { ...base }
    delete noVia.dispatchedThrough
    expect(cleanInvoice(noVia)).toEqual(noVia)
  })
  it('rejects bad invoices', () => {
    expect(cleanInvoice({ ...base, id: '../x' })).toBeNull()
    expect(cleanInvoice({ ...base, date: '4-Dec-26' })).toBeNull()
    expect(cleanInvoice({ ...base, items: [] })).toBeNull()
    expect(cleanInvoice({ ...base, items: [{ name: 'X', qty: 0 }] })).toBeNull()
    expect(cleanInvoice({ ...base, items: [{ name: 'X', qty: NaN }] })).toBeNull()
    expect(cleanInvoice({ ...base, items: Array.from({ length: 201 }, () => ({ name: 'X', qty: 1 })) })).toBeNull()
    expect(cleanInvoice({ ...base, party: '' })).toBeNull()
  })
})
