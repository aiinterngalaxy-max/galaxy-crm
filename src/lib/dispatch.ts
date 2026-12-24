/**
 * Delivery maths on a project order line (projects/{id}/orderItems), shared by Projects → Materials & Delivery
 * and the Accounts → Tally → Challan tab, so the two can never disagree about what "delivered" means.
 */

import type { StockStatus } from '../types'

export interface OrderQtys {
  orderedQty: number
  deliveredQty: number
  addedQty?: number
}

/**
 * Dispatching more than the quotation quantity is allowed: the extra shows beside Ordered as "+N" and is
 * simply overwritten (recomputed) on every dispatch — extra = delivered beyond the quotation qty.
 */
export function dispatchPatch(order: Pick<OrderQtys, 'orderedQty' | 'addedQty'>, newDelivered: number) {
  const base = order.orderedQty - (order.addedQty ?? 0)
  const added = Math.max(order.addedQty ?? 0, newDelivered - base, 0)
  return { deliveredQty: newDelivered, orderedQty: base + added, addedQty: added }
}

/**
 * Undo `qty` of a dispatch. A return first cancels the "+N" extra (3 dispatched on a 2 order = 2 +1; return 1 ->
 * back to 2); anything beyond the extra just lowers Delivered so the item shows as pending again.
 */
export function returnPatch(order: OrderQtys, qty: number) {
  const added = order.addedQty ?? 0
  const newAdded = Math.max(0, added - qty)
  return {
    deliveredQty: Math.max(0, order.deliveredQty - qty),
    addedQty: newAdded,
    orderedQty: order.orderedQty - (added - newAdded),
  }
}

/** Units of an order line still to be sent. */
export const openQty = (o: Pick<OrderQtys, 'orderedQty' | 'deliveredQty'>) => Math.max(0, o.orderedQty - o.deliveredQty)

export function computeStatus(closing: number, reorder: number): StockStatus {
  if (closing <= 0) return 'out_of_stock'
  if (closing <= reorder) return 'low_stock'
  return 'in_stock'
}
