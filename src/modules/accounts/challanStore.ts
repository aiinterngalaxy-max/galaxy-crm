import {
  db, collection, doc, getDoc, addDoc, updateDoc, deleteDoc, runTransaction, serverTimestamp,
} from '../../lib/firebase'
import { closingOf, movementStamp } from '../../lib/stock'
import { computeStatus, dispatchPatch, returnPatch } from '../../lib/dispatch'
import type { InventoryItem } from '../../types'
import {
  challanNumber, cleanLine, compact, groupByOrderLine, lineProblem, totalQty,
  type AppliedLine, type Challan, type ChallanLine,
} from './challan'

/**
 * All the writes for challans. Saving a draft changes nothing else. Issuing is the dispatch: it raises each order
 * line's Delivered count and takes the stock out, in one transaction with the challan number, so two people
 * issuing at once cannot hand out the same number or send the same stock twice. Cancelling puts both back.
 */

const COLLECTION = 'challans'

export interface Actor { uid: string; name: string }

/** Looks a stock level up in the SO sheets (soStock.lookup); undefined when the sheets don't list the item. */
export type SheetLookup = (...keys: (string | undefined)[]) => number | undefined

export type ChallanDraft = Omit<Challan, 'id' | 'status' | 'totalQty' | 'number' | 'seq' | 'applied'>

/** Create or update a draft. Returns the document id. */
export async function saveDraft(id: string | null, d: ChallanDraft, who: Actor): Promise<string> {
  const problem = lineProblem(d.lines)
  if (problem) throw new Error(problem)
  if (!d.customerName.trim()) throw new Error('Pick the client.')
  const lines = d.lines.map(cleanLine)
  const body = compact({
    status: 'draft' as const,
    source: d.source,
    date: d.date,
    customerId: d.customerId,
    customerName: d.customerName.trim(),
    customerAddress: d.customerAddress?.trim() || undefined,
    projectId: d.projectId,
    projectCode: d.projectCode,
    projectTitle: d.projectTitle,
    deliveryNote: d.deliveryNote?.trim() || undefined,
    dispatchDocNo: d.dispatchDocNo?.trim() || undefined,
    dispatchedThrough: d.dispatchedThrough?.trim() || undefined,
    destination: d.destination?.trim() || undefined,
    remarks: d.remarks?.trim() || undefined,
    lines,
    totalQty: totalQty(lines),
  })
  if (id) {
    await updateDoc(doc(db, COLLECTION, id), { ...body, updatedAt: serverTimestamp() })
    return id
  }
  const ref = await addDoc(collection(db, COLLECTION), { ...body, createdBy: who.uid, createdByName: who.name, createdAt: serverTimestamp() })
  return ref.id
}

/**
 * Delete a draft, or a cancelled challan (its stock and delivered quantities were already put back when it was
 * cancelled). An issued challan is refused: cancel it first. The number of a deleted cancelled challan is not reused.
 */
export async function deleteChallan(id: string): Promise<void> {
  const snap = await getDoc(doc(db, COLLECTION, id))
  if (!snap.exists()) return
  if ((snap.data() as Challan).status === 'issued') throw new Error('An issued challan has moved stock. Cancel it first, then delete it.')
  await deleteDoc(doc(db, COLLECTION, id))
}

interface OrderItemDoc {
  itemId?: string
  itemCode?: string
  itemName?: string
  orderedQty: number
  deliveredQty: number
  addedQty?: number
}

/** One product the recorded stock cannot cover. */
export interface Shortage { name: string; have: number; qty: number; sheet?: boolean }

/** Thrown by issueChallan when recorded stock is too low; carries the list so the screen can offer "Issue anyway". */
export class StockShortError extends Error {
  shortages: Shortage[]
  constructor(shortages: Shortage[]) {
    super(shortages.map(s => `Only ${s.have} × ${s.name} in stock${s.sheet ? ' (SO sheet)' : ''}.`).join(' '))
    this.name = 'StockShortError'
    this.shortages = shortages
  }
}

/**
 * Issue a draft: hands out the next number, raises Delivered on each order line, deducts stock. Returns the number.
 * If recorded stock is too low it throws StockShortError and changes nothing; with allowShort the short lines are
 * issued anyway: the order line is still marked delivered but their stock record is left alone (never negative).
 */
export async function issueChallan(id: string, who: Actor, lookup: SheetLookup, opts: { allowShort?: boolean } = {}): Promise<string> {
  const allowShort = !!opts.allowShort
  // Before the transaction: find out, per order line, whether its stock lives in the SO sheet or in the inventory
  // record (the same rule the Dispatch button in Materials & Delivery uses), and collect everything that is short.
  const draftSnap = await getDoc(doc(db, COLLECTION, id))
  if (!draftSnap.exists()) throw new Error('This challan no longer exists.')
  const draft = draftSnap.data() as Challan
  if (draft.status !== 'draft') throw new Error('Only a draft can be issued.')
  const problem = lineProblem(draft.lines)
  if (problem) throw new Error(problem)

  const groups = groupByOrderLine(draft.lines)
  const sheet = new Map<string, boolean>()
  const short: Shortage[] = []
  for (const g of groups) {
    const oSnap = await getDoc(doc(db, 'projects', g.projectId, 'orderItems', g.orderItemId))
    if (!oSnap.exists()) throw new Error(`"${g.name}" is no longer on the order. Remove it from the challan.`)
    const o = oSnap.data() as OrderItemDoc
    const label = o.itemCode || g.name
    const invSnap = o.itemId ? await getDoc(doc(db, 'inventory', o.itemId)) : null
    const inv = invSnap?.exists() ? (invSnap.data() as InventoryItem) : undefined
    const sheetStock = lookup(o.itemCode, o.itemName, inv?.itemCode, inv?.itemName)
    sheet.set(`${g.projectId}/${g.orderItemId}`, sheetStock !== undefined)
    const have = sheetStock ?? inv?.closingStock ?? 0
    if (g.qty > have) short.push({ name: label, have, qty: g.qty, sheet: sheetStock !== undefined })
  }
  if (short.length && !allowShort) throw new StockShortError(short)

  return runTransaction(db, async tx => {
    const cRef = doc(db, COLLECTION, id)
    const cSnap = await tx.get(cRef)
    if (!cSnap.exists() || (cSnap.data() as Challan).status !== 'draft') throw new Error('This challan is no longer a draft.')
    const counterRef = doc(db, 'counters', 'challan')
    const counterSnap = await tx.get(counterRef)
    const seq = counterSnap.exists() ? Number(counterSnap.data().next) : 1
    const number = challanNumber(seq)

    // All reads first.
    const plan: { g: (typeof groups)[number]; oRef: ReturnType<typeof doc>; o: OrderItemDoc; iRef?: ReturnType<typeof doc>; inv?: InventoryItem; sheet: boolean; skip: boolean }[] = []
    const raced: Shortage[] = []
    for (const g of groups) {
      const oRef = doc(db, 'projects', g.projectId, 'orderItems', g.orderItemId)
      const oSnap = await tx.get(oRef)
      if (!oSnap.exists()) throw new Error(`"${g.name}" is no longer on the order.`)
      const o = oSnap.data() as OrderItemDoc
      const isSheet = sheet.get(`${g.projectId}/${g.orderItemId}`) === true
      if (isSheet) { plan.push({ g, oRef, o, sheet: true, skip: false }); continue }
      const iSnap = o.itemId ? await tx.get(doc(db, 'inventory', o.itemId)) : null
      const inv = iSnap?.exists() ? (iSnap.data() as InventoryItem) : undefined
      if (!inv || g.qty > inv.closingStock) {
        // Not enough recorded stock (or no inventory record at all). Only reachable without allowShort if stock
        // changed since the check above.
        if (!allowShort) raced.push({ name: o.itemCode || g.name, have: inv?.closingStock ?? 0, qty: g.qty })
        plan.push({ g, oRef, o, sheet: false, skip: true })
        continue
      }
      plan.push({ g, oRef, o, iRef: doc(db, 'inventory', o.itemId as string), inv, sheet: false, skip: false })
    }
    if (raced.length) throw new StockShortError(raced)

    // Then the writes.
    const applied: AppliedLine[] = []
    for (const p of plan) {
      tx.update(p.oRef, dispatchPatch(p.o, p.o.deliveredQty + p.g.qty))
      if (!p.sheet && !p.skip && p.iRef && p.inv) {
        const newIssued = p.inv.issuedQty + p.g.qty
        const newClosing = closingOf({ ...p.inv, issuedQty: newIssued })
        tx.update(p.iRef, {
          issuedQty: newIssued,
          closingStock: newClosing,
          stockStatus: computeStatus(newClosing, p.inv.reorderLevel ?? 0),
          ...movementStamp('issue', serverTimestamp()),
          updatedAt: serverTimestamp(),
        })
        tx.set(doc(collection(db, 'stockTransactions')), compact({
          itemId: p.o.itemId, itemCode: p.o.itemCode, itemName: p.o.itemName, type: 'issue', quantity: p.g.qty,
          projectId: p.g.projectId, note: `Challan ${number} dispatch`,
          recordedBy: who.uid, recordedByName: who.name, createdAt: serverTimestamp(),
        }))
      }
      applied.push(compact({
        projectId: p.g.projectId, orderItemId: p.g.orderItemId, itemId: p.o.itemId, itemCode: p.o.itemCode,
        itemName: p.o.itemName, qty: p.g.qty, sheet: p.sheet, stockSkipped: p.skip || undefined,
      }) as AppliedLine)
    }
    tx.set(counterRef, { next: seq + 1 })
    tx.update(cRef, { status: 'issued', number, seq, applied, issuedAt: serverTimestamp(), issuedBy: who.uid, issuedByName: who.name })
    return number
  })
}

/** Cancel an issued challan: order lines go back to their earlier Delivered count and the stock is returned. */
export async function cancelChallan(id: string, reason: string, who: Actor): Promise<{ sheetItems: string[] }> {
  if (!reason.trim()) throw new Error('Write a reason for the cancellation.')
  return runTransaction(db, async tx => {
    const cRef = doc(db, COLLECTION, id)
    const cSnap = await tx.get(cRef)
    if (!cSnap.exists()) throw new Error('This challan no longer exists.')
    const c = cSnap.data() as Challan
    if (c.status !== 'issued') throw new Error('Only an issued challan can be cancelled.')

    const plan: { a: AppliedLine; oRef: ReturnType<typeof doc>; o?: OrderItemDoc; iRef?: ReturnType<typeof doc>; inv?: InventoryItem }[] = []
    for (const a of c.applied ?? []) {
      const oRef = doc(db, 'projects', a.projectId, 'orderItems', a.orderItemId)
      const oSnap = await tx.get(oRef)
      let iRef: ReturnType<typeof doc> | undefined
      let inv: InventoryItem | undefined
      if (!a.sheet && !a.stockSkipped && a.itemId) {
        iRef = doc(db, 'inventory', a.itemId)
        const iSnap = await tx.get(iRef)
        if (iSnap.exists()) inv = iSnap.data() as InventoryItem
      }
      plan.push({ a, oRef, o: oSnap.exists() ? (oSnap.data() as OrderItemDoc) : undefined, iRef, inv })
    }

    const sheetItems: string[] = []
    for (const p of plan) {
      if (p.o) tx.update(p.oRef, returnPatch(p.o, p.a.qty))
      if (p.a.stockSkipped) continue
      if (p.a.sheet) { sheetItems.push(`${p.a.qty} × ${p.a.itemName ?? p.a.itemCode ?? 'item'}`); continue }
      if (p.iRef && p.inv) {
        const newImported = p.inv.importedQty + p.a.qty
        const newClosing = closingOf({ ...p.inv, importedQty: newImported })
        tx.update(p.iRef, {
          importedQty: newImported,
          closingStock: newClosing,
          stockStatus: computeStatus(newClosing, p.inv.reorderLevel ?? 0),
          ...movementStamp('import', serverTimestamp()),
          updatedAt: serverTimestamp(),
        })
        tx.set(doc(collection(db, 'stockTransactions')), compact({
          itemId: p.a.itemId, itemCode: p.a.itemCode, itemName: p.a.itemName, type: 'import', quantity: p.a.qty,
          projectId: p.a.projectId, note: `Challan ${c.number} cancelled: ${reason.trim()}`,
          recordedBy: who.uid, recordedByName: who.name, createdAt: serverTimestamp(),
        }))
      }
    }
    tx.update(cRef, { status: 'cancelled', cancelReason: reason.trim(), cancelledAt: serverTimestamp(), cancelledBy: who.uid, cancelledByName: who.name })
    return { sheetItems }
  })
}

export type { ChallanLine }
