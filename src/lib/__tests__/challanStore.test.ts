import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * issueChallan / cancelChallan against a tiny in-memory Firestore: numbering, order-line and stock changes,
 * the stock check, the SO-sheet branch, and that cancelling undoes exactly what issuing did.
 */
const store = new Map<string, Record<string, unknown>>()
let autoId = 0
const ref = (path: string) => ({ path })
const TS = { __ts: true }

vi.mock('../firebase', () => {
  const read = (p: string) => (store.has(p) ? { exists: () => true, data: () => structuredClone(store.get(p)) } : { exists: () => false, data: () => undefined })
  const strip = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))
  return {
    db: {},
    serverTimestamp: () => TS,
    // doc(collectionRef) is Firestore's auto-id form
    doc: (a: unknown, ...segs: string[]) => (a as { isCollection?: boolean }).isCollection ? ref(`${(a as { path: string }).path}/auto${++autoId}`) : ref(segs.join('/')),
    collection: (_db: unknown, ...segs: string[]) => ({ path: segs.join('/'), isCollection: true }),
    getDoc: async (r: { path: string }) => read(r.path),
    addDoc: async (c: { path: string }, data: Record<string, unknown>) => { const id = `auto${++autoId}`; store.set(`${c.path}/${id}`, strip(data)); return { id } },
    updateDoc: async (r: { path: string }, data: Record<string, unknown>) => { store.set(r.path, { ...store.get(r.path), ...strip(data) }) },
    deleteDoc: async (r: { path: string }) => { store.delete(r.path) },
    runTransaction: async (_db: unknown, fn: (tx: unknown) => Promise<unknown>) => {
      const writes: (() => void)[] = []
      const tx = {
        get: async (r: { path: string }) => read(r.path),
        update: (r: { path: string }, data: Record<string, unknown>) => writes.push(() => store.set(r.path, { ...store.get(r.path), ...strip(data) })),
        set: (r: { path: string; isCollection?: boolean }, data: Record<string, unknown>) => writes.push(() => store.set(r.path, strip(data))),
      }
      const out = await fn(tx) // a throw here leaves the store untouched, like a real aborted transaction
      writes.forEach(w => w())
      return out
    },
  }
})

import { issueChallan, cancelChallan, saveDraft, deleteChallan, StockShortError } from '../../modules/accounts/challanStore'

const who = { uid: 'u1', name: 'Dev' }
const inv = (o: Record<string, unknown> = {}) => ({ itemCode: 'SW1', itemName: 'Switch', openingStock: 10, importedQty: 0, issuedQty: 0, closingStock: 10, reorderLevel: 2, ...o })
const orderItem = (o: Record<string, unknown> = {}) => ({ itemId: 'i1', itemCode: 'SW1', itemName: 'Switch', orderedQty: 10, deliveredQty: 0, addedQty: 0, ...o })
const noSheet = () => undefined

async function draft(qty: number, extra: Record<string, unknown> = {}) {
  return saveDraft(null, {
    date: '2026-12-05', customerName: 'Naad', customerId: 'c1', projectId: 'p1', projectCode: 'PRJ-1',
    lines: [{ key: 'a', name: 'Switch', qty, unit: 'Nos', projectId: 'p1', orderItemId: 'o1' }], ...extra,
  } as never, who)
}

beforeEach(() => {
  store.clear(); autoId = 0
  store.set('inventory/i1', inv())
  store.set('projects/p1/orderItems/o1', orderItem())
})

describe('challan issue / cancel', () => {
  it('saving a draft changes nothing else and gives no number', async () => {
    const id = await draft(4)
    expect(store.get(`challans/${id}`)).toMatchObject({ status: 'draft', totalQty: 4 })
    expect(store.get(`challans/${id}`)).not.toHaveProperty('number')
    expect(store.get('inventory/i1')).toMatchObject({ closingStock: 10, issuedQty: 0 })
    expect(store.get('projects/p1/orderItems/o1')).toMatchObject({ deliveredQty: 0 })
    expect(store.has('counters/challan')).toBe(false)
  })

  it('issuing numbers it, raises delivered, deducts stock and logs the movement', async () => {
    const id = await draft(4)
    expect(await issueChallan(id, who, noSheet)).toBe('CH-0001')
    expect(store.get(`challans/${id}`)).toMatchObject({ status: 'issued', number: 'CH-0001', seq: 1 })
    expect(store.get('projects/p1/orderItems/o1')).toMatchObject({ deliveredQty: 4, orderedQty: 10, addedQty: 0 })
    expect(store.get('inventory/i1')).toMatchObject({ issuedQty: 4, closingStock: 6, stockStatus: 'in_stock' })
    expect(store.get('counters/challan')).toEqual({ next: 2 })
    const txns = [...store].filter(([k]) => k.startsWith('stockTransactions/'))
    expect(txns).toHaveLength(1)
    expect(txns[0][1]).toMatchObject({ type: 'issue', quantity: 4, itemId: 'i1', projectId: 'p1' })
  })

  it('an order sent in two parts gets two numbers and the quantities add up', async () => {
    const first = await draft(6)
    const second = await draft(4)
    expect(await issueChallan(first, who, noSheet)).toBe('CH-0001')
    expect(await issueChallan(second, who, noSheet)).toBe('CH-0002')
    expect(store.get('projects/p1/orderItems/o1')).toMatchObject({ deliveredQty: 10 })
    expect(store.get('inventory/i1')).toMatchObject({ closingStock: 0, stockStatus: 'out_of_stock' })
  })

  it('refuses to issue more than the stock, and changes nothing', async () => {
    const id = await draft(11)
    await expect(issueChallan(id, who, noSheet)).rejects.toThrow(/Only 10/)
    expect(store.get(`challans/${id}`)).toMatchObject({ status: 'draft' })
    expect(store.get('inventory/i1')).toMatchObject({ closingStock: 10 })
    expect(store.has('counters/challan')).toBe(false)
  })

  it('goes beyond the order as an extra, like the Dispatch button does', async () => {
    store.set('inventory/i1', inv({ closingStock: 50, openingStock: 50 }))
    const id = await draft(12)
    await issueChallan(id, who, noSheet)
    expect(store.get('projects/p1/orderItems/o1')).toMatchObject({ deliveredQty: 12, orderedQty: 12, addedQty: 2 })
  })

  it('cannot issue twice', async () => {
    const id = await draft(1)
    await issueChallan(id, who, noSheet)
    await expect(issueChallan(id, who, noSheet)).rejects.toThrow(/Only a draft/)
    expect(store.get('inventory/i1')).toMatchObject({ issuedQty: 1 })
  })

  it('stock held in the SO sheet is checked there and the inventory record is left alone', async () => {
    const id = await draft(4)
    await expect(issueChallan(id, who, () => 3)).rejects.toThrow(/Only 3.*SO sheet/)
    await issueChallan(id, who, () => 9)
    expect(store.get('projects/p1/orderItems/o1')).toMatchObject({ deliveredQty: 4 })
    expect(store.get('inventory/i1')).toMatchObject({ issuedQty: 0, closingStock: 10 })
    expect([...store].some(([k]) => k.startsWith('stockTransactions/'))).toBe(false)
  })

  it('cancelling restores the order line and the stock, and says what to fix by hand for sheet stock', async () => {
    const id = await draft(4)
    await issueChallan(id, who, noSheet)
    expect((await cancelChallan(id, 'wrong client', who)).sheetItems).toEqual([])
    expect(store.get(`challans/${id}`)).toMatchObject({ status: 'cancelled', cancelReason: 'wrong client' })
    expect(store.get('projects/p1/orderItems/o1')).toMatchObject({ deliveredQty: 0, orderedQty: 10, addedQty: 0 })
    expect(store.get('inventory/i1')).toMatchObject({ importedQty: 4, issuedQty: 4, closingStock: 10 })
    expect([...store].filter(([k]) => k.startsWith('stockTransactions/')).map(([, v]) => v.type).sort()).toEqual(['import', 'issue'])

    const sheet = await draft(2)
    await issueChallan(sheet, who, () => 9)
    expect((await cancelChallan(sheet, 'oops', who)).sheetItems).toEqual(['2 × Switch'])
    expect(store.get('inventory/i1')).toMatchObject({ closingStock: 10 })
  })

  it('cancelling needs a reason and only works on an issued challan', async () => {
    const id = await draft(1)
    await expect(cancelChallan(id, 'x', who)).rejects.toThrow(/Only an issued/)
    await issueChallan(id, who, noSheet)
    await expect(cancelChallan(id, '  ', who)).rejects.toThrow(/reason/)
    await cancelChallan(id, 'x', who)
    await expect(cancelChallan(id, 'again', who)).rejects.toThrow(/Only an issued/)
  })

  it('extra products and invalid drafts', async () => {
    const id = await saveDraft(null, { date: '2026-12-05', customerName: 'Naad', lines: [{ key: 'z', name: 'Cable', qty: 2.5, unit: 'm', extra: true }] } as never, who)
    await issueChallan(id, who, noSheet) // nothing on the order to move
    expect(store.get(`challans/${id}`)).toMatchObject({ status: 'issued' })
    expect(store.get('inventory/i1')).toMatchObject({ closingStock: 10 })
    await expect(saveDraft(null, { date: '2026-12-05', customerName: '', lines: [] } as never, who)).rejects.toThrow()
  })
})

describe('a challan made new, with no order behind it', () => {
  it('keeps its source, gets a number when issued, and changes no order line or stock', async () => {
    const id = await saveDraft(null, {
      source: 'new', date: '2026-12-05', customerName: 'Walk-in', lines: [{ key: 'z', name: 'Cable', qty: 4, unit: 'm' }],
    } as never, who)
    expect(store.get(`challans/${id}`)).toMatchObject({ status: 'draft', source: 'new' })
    expect(await issueChallan(id, who, noSheet)).toBe('CH-0001')
    expect(store.get(`challans/${id}`)).toMatchObject({ status: 'issued', source: 'new', totalQty: 4 })
    expect(store.get('projects/p1/orderItems/o1')).toMatchObject({ deliveredQty: 0 })
    expect(store.get('inventory/i1')).toMatchObject({ closingStock: 10, issuedQty: 0 })
    expect([...store.keys()].some(k => k.startsWith('stockTransactions/'))).toBe(false)
  })
})

describe('issuing while stock is not loaded yet', () => {
  it('a short issue lists everything that is short, by item code, and changes nothing', async () => {
    store.set('inventory/i1', inv({ closingStock: 0, openingStock: 0 }))
    const id = await draft(4)
    const err = await issueChallan(id, who, noSheet).catch(e => e)
    expect(err).toBeInstanceOf(StockShortError)
    expect(err.shortages).toEqual([{ name: 'SW1', have: 0, qty: 4, sheet: false }])
    expect(err.message).toBe('Only 0 × SW1 in stock.')
    expect(store.get(`challans/${id}`)).toMatchObject({ status: 'draft' })
    expect(store.get('projects/p1/orderItems/o1')).toMatchObject({ deliveredQty: 0 })
    expect(store.has('counters/challan')).toBe(false)
  })

  it('"issue anyway" numbers it and marks it delivered but never touches or goes below zero on stock', async () => {
    store.set('inventory/i1', inv({ closingStock: 0, openingStock: 0 }))
    const id = await draft(4)
    expect(await issueChallan(id, who, noSheet, { allowShort: true })).toBe('CH-0001')
    expect(store.get('projects/p1/orderItems/o1')).toMatchObject({ deliveredQty: 4 })
    expect(store.get('inventory/i1')).toMatchObject({ closingStock: 0, issuedQty: 0 })
    expect([...store].some(([k]) => k.startsWith('stockTransactions/'))).toBe(false)
    expect((store.get(`challans/${id}`) as { applied: { stockSkipped?: boolean }[] }).applied[0].stockSkipped).toBe(true)
  })

  it('cancelling such a challan restores the order line and returns no stock that was never taken', async () => {
    store.set('inventory/i1', inv({ closingStock: 0, openingStock: 0 }))
    const id = await draft(4)
    await issueChallan(id, who, noSheet, { allowShort: true })
    expect((await cancelChallan(id, 'redo', who)).sheetItems).toEqual([])
    expect(store.get('projects/p1/orderItems/o1')).toMatchObject({ deliveredQty: 0, orderedQty: 10, addedQty: 0 })
    expect(store.get('inventory/i1')).toMatchObject({ closingStock: 0, importedQty: 0 })
  })

  it('mixes: lines with enough stock are still deducted, only the short one is skipped', async () => {
    store.set('inventory/i2', inv({ itemCode: 'T1E', itemName: 'Panel', closingStock: 0, openingStock: 0 }))
    store.set('projects/p1/orderItems/o2', orderItem({ itemId: 'i2', itemCode: 'T1E', itemName: 'Panel', orderedQty: 2 }))
    const id = await saveDraft(null, { date: '2026-12-05', customerName: 'Naad', lines: [
      { key: 'a', name: 'Switch', qty: 3, unit: 'Nos', projectId: 'p1', orderItemId: 'o1' },
      { key: 'b', name: 'Panel', qty: 2, unit: 'Nos', projectId: 'p1', orderItemId: 'o2' },
    ] } as never, who)
    await expect(issueChallan(id, who, noSheet)).rejects.toThrow(/Only 0 × T1E/)
    await issueChallan(id, who, noSheet, { allowShort: true })
    expect(store.get('inventory/i1')).toMatchObject({ issuedQty: 3, closingStock: 7 })
    expect(store.get('inventory/i2')).toMatchObject({ closingStock: 0, issuedQty: 0 })
    expect(store.get('projects/p1/orderItems/o2')).toMatchObject({ deliveredQty: 2 })
  })

  it('an order item with no inventory record counts as no stock, and can still be issued anyway', async () => {
    store.set('projects/p1/orderItems/o1', orderItem({ itemId: undefined }))
    const id = await draft(2)
    await expect(issueChallan(id, who, noSheet)).rejects.toBeInstanceOf(StockShortError)
    await issueChallan(id, who, noSheet, { allowShort: true })
    expect(store.get('projects/p1/orderItems/o1')).toMatchObject({ deliveredQty: 2 })
  })

  it('SO-sheet shortages are reported as such and also allowed through', async () => {
    const id = await draft(4)
    const err = await issueChallan(id, who, () => 1).catch(e => e)
    expect(err.message).toBe('Only 1 × SW1 in stock (SO sheet).')
    await issueChallan(id, who, () => 1, { allowShort: true })
    expect(store.get('projects/p1/orderItems/o1')).toMatchObject({ deliveredQty: 4 })
  })
})

describe('deleting challans', () => {
  it('deletes a draft', async () => {
    const id = await draft(2)
    await deleteChallan(id)
    expect(store.has(`challans/${id}`)).toBe(false)
  })

  it('refuses an issued challan and leaves stock and the order alone', async () => {
    const id = await draft(2)
    await issueChallan(id, who, noSheet)
    await expect(deleteChallan(id)).rejects.toThrow(/Cancel it first/)
    expect(store.has(`challans/${id}`)).toBe(true)
    expect(store.get('inventory/i1')).toMatchObject({ closingStock: 8 })
    expect(store.get('projects/p1/orderItems/o1')).toMatchObject({ deliveredQty: 2 })
  })

  it('deletes a cancelled challan without touching stock again, and its number is not reused', async () => {
    const id = await draft(2)
    await issueChallan(id, who, noSheet)
    await cancelChallan(id, 'mistake', who)
    await deleteChallan(id)
    expect(store.has(`challans/${id}`)).toBe(false)
    expect(store.get('inventory/i1')).toMatchObject({ closingStock: 10 })
    expect(store.get('projects/p1/orderItems/o1')).toMatchObject({ deliveredQty: 0 })
    const next = await draft(1)
    expect(await issueChallan(next, who, noSheet)).toBe('CH-0002')
  })

  it('deleting something that is already gone is harmless', async () => {
    await expect(deleteChallan('missing')).resolves.toBeUndefined()
  })
})
