import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  closingOf, txnKindOf, isOutwardKind, TXN_LABEL, todayKey, rollLedgerForToday,
  movementStamp, formatStockDate, stockDatesOf, datedMovementStamp, STOCK_DATE_HEADERS,
} from '../stock'

describe('closingOf', () => {
  it('adds imports and subtracts what left', () => {
    expect(closingOf({ openingStock: 10, importedQty: 5, issuedQty: 2, outwardQty: 3 })).toBe(10)
  })

  it('treats a missing outward as zero, so rows saved before the column still add up', () => {
    expect(closingOf({ openingStock: 10, importedQty: 5, issuedQty: 2 })).toBe(13)
  })

  it('can go negative rather than silently clamping', () => {
    expect(closingOf({ openingStock: 1, importedQty: 0, issuedQty: 0, outwardQty: 4 })).toBe(-3)
  })
})

describe('txnKindOf', () => {
  it('trusts the recorded kind when there is one', () => {
    expect(txnKindOf({ txnKind: 'sent', type: 'issue' })).toBe('sent')
    expect(txnKindOf({ txnKind: 'returned', type: 'import' })).toBe('returned')
    expect(txnKindOf({ txnKind: 'received', type: 'import' })).toBe('received')
  })

  it('reads an old outgoing row as Sent', () => {
    expect(txnKindOf({ type: 'issue' })).toBe('sent')
  })

  it('reads an old incoming row as Received, not Returned', () => {
    // A Stock In, a sheet edit or a CSV merge is a delivery arriving. Calling
    // it a return said a supplier was a customer sending goods back.
    expect(txnKindOf({ type: 'import' })).toBe('received')
  })

  it('ignores a kind it does not recognise', () => {
    expect(txnKindOf({ txnKind: 'nonsense', type: 'issue' })).toBe('sent')
    expect(txnKindOf({ txnKind: null, type: 'import' })).toBe('received')
  })
})

describe('isOutwardKind', () => {
  it('counts only Sent as stock leaving', () => {
    expect(isOutwardKind('sent')).toBe(true)
    expect(isOutwardKind('returned')).toBe(false)
    expect(isOutwardKind('received')).toBe(false)
  })
})

describe('TXN_LABEL', () => {
  it('names every kind', () => {
    expect(TXN_LABEL).toEqual({ sent: 'Sent', returned: 'Returned', received: 'Received' })
  })
})

describe('todayKey', () => {
  it('formats as local YYYY-MM-DD, zero-padded', () => {
    expect(todayKey(new Date(2026, 0, 5))).toBe('2026-01-05') // January is month 0
    expect(todayKey(new Date(2026, 11, 25))).toBe('2026-12-25')
  })
})

describe('rollLedgerForToday', () => {
  it('is a true no-op when the ledger is already dated to today', () => {
    const l = { openingStock: 5, importedQty: 3, issuedQty: 1, outwardQty: 0, ledgerDate: '2026-09-03' }
    expect(rollLedgerForToday(l, '2026-09-03')).toEqual({})
  })

  it('promotes closingOf(l) to the new Opening and resets movement fields when the ledger is stale', () => {
    const l = { openingStock: 5, importedQty: 3, issuedQty: 1, outwardQty: 0, ledgerDate: '2026-09-01' }
    const rolled = rollLedgerForToday(l, '2026-09-03')
    expect(rolled).toEqual({
      openingStock: 7, // closingOf(l) = 5 + 3 - 1 - 0
      importedQty: 0,
      issuedQty: 0,
      outwardQty: 0,
      closingStock: 7,
      ledgerDate: '2026-09-03',
    })
  })

  it('rolls a row with no ledgerDate at all (pre-existing data), promoting its real current closing', () => {
    const l = { openingStock: 1, importedQty: 5, issuedQty: 4, outwardQty: 0 }
    const rolled = rollLedgerForToday(l, '2026-09-03')
    expect(rolled.openingStock).toBe(2) // closingOf(l) = 1 + 5 - 4 - 0
    expect(rolled.closingStock).toBe(2)
    expect(rolled.importedQty).toBe(0)
    expect(rolled.issuedQty).toBe(0)
    expect(rolled.ledgerDate).toBe('2026-09-03')
  })

  it('a stale ledger already below zero rolls to a negative Opening rather than clamping', () => {
    // Same "no silent clamping" contract as closingOf itself.
    const l = { openingStock: 1, importedQty: 0, issuedQty: 4, outwardQty: 0, ledgerDate: 'yesterday' }
    expect(rollLedgerForToday(l, 'today').openingStock).toBe(-3)
  })

  it('defaults `today` to the real current date when not passed', () => {
    const l = { openingStock: 1, importedQty: 0, issuedQty: 0, outwardQty: 0, ledgerDate: '2000-01-01' }
    expect(rollLedgerForToday(l).ledgerDate).toBe(todayKey())
  })
})

// ─── Stock dates: Date Added / Last In / Last Out ─────────────────────────────

describe('movementStamp', () => {
  it('stock coming in stamps Last In, stock going out stamps Last Out', () => {
    expect(movementStamp('import', 'NOW')).toEqual({ lastInAt: 'NOW' })
    expect(movementStamp('issue', 'NOW')).toEqual({ lastOutAt: 'NOW' })
  })
})

describe('formatStockDate', () => {
  it('formats a Firestore Timestamp, a Date, seconds and an ISO string the same way', () => {
    const d = new Date(2026, 9, 2, 15, 30)
    expect(formatStockDate(d)).toBe('02 Oct 2026')
    expect(formatStockDate({ toDate: () => d })).toBe('02 Oct 2026')
    expect(formatStockDate({ seconds: Math.floor(d.getTime() / 1000) })).toBe('02 Oct 2026')
    expect(formatStockDate('2026-10-02T15:30:00')).toBe('02 Oct 2026')
  })

  it('is empty when the date is unknown (older rows, a pending write)', () => {
    expect(formatStockDate(undefined)).toBe('')
    expect(formatStockDate(null)).toBe('')
    expect(formatStockDate('not a date')).toBe('')
  })
})

describe('stockDatesOf', () => {
  it('gives Date Added, Last In, Last Out in header order', () => {
    expect(STOCK_DATE_HEADERS).toEqual(['Date Added', 'Last In', 'Last Out'])
    expect(stockDatesOf({
      createdAt: new Date(2026, 0, 5),
      lastInAt: new Date(2026, 8, 1),
      lastOutAt: undefined,
    })).toEqual(['05 Jan 2026', '01 Sep 2026', ''])
  })
})

describe('datedMovementStamp (Daily Register / Google Sheet entries with their own date)', () => {
  const today = '2026-10-02'
  it("an entry for today uses the server time", () => {
    expect(datedMovementStamp('issue', today, {}, 'NOW', today)).toEqual({ lastOutAt: 'NOW' })
  })
  it('a back-dated entry uses that day', () => {
    const r = datedMovementStamp('import', '2026-09-28', {}, 'NOW', today) as { lastInAt: Date }
    expect(formatStockDate(r.lastInAt)).toBe('28 Sep 2026')
  })
  it('a back-dated entry never hides a newer date already on the item', () => {
    expect(datedMovementStamp('import', '2026-09-28', { lastInAt: new Date(2026, 9, 1) }, 'NOW', today)).toEqual({})
    const r = datedMovementStamp('issue', '2026-09-30', { lastOutAt: new Date(2026, 8, 20) }, 'NOW', today) as { lastOutAt: Date }
    expect(formatStockDate(r.lastOutAt)).toBe('30 Sep 2026')
  })
})

// Every place that logs a stock movement must also stamp Last In / Last Out on the
// item, or that column silently goes stale for movements made from that screen.
describe('every stock movement write path stamps its date', () => {
  const root = resolve(__dirname, '../../..')
  it.each([
    'src/modules/inventory/InventoryPage.tsx',
    'src/modules/inventory/ElysiaSpreadsheet.tsx',
    'src/modules/inventory/ElysiaRegister.tsx',
    'src/modules/inventory/SheetImportModal.tsx',
    'src/modules/inventory/CurtainDispatchModal.tsx',
    'src/modules/projects/ProjectMaterials.tsx',
  ])('%s', file => {
    const src = readFileSync(resolve(root, file), 'utf8')
    const moves = (src.match(/newIssued|newImported|issuedQty:\s*newIssued|stockTransactions/g) ?? []).length
    expect(moves).toBeGreaterThan(0)
    expect(src).toMatch(/movementStamp\(|datedMovementStamp\(/)
  })

  it('the stock table and CSV export put the dates before Item Name', () => {
    const page = readFileSync(resolve(root, 'src/modules/inventory/InventoryPage.tsx'), 'utf8')
    expect(page).toContain("'Category', ...STOCK_DATE_HEADERS, 'Item Name'")
    expect(page).toContain('i.itemCode, i.category, ...stockDatesOf(i), i.itemName')
    expect(page).toContain('...STOCK_DATE_HEADERS, ...getCsvHeaders(line)')
  })
})
