import { db, collection, getDocs, query, where } from '../../lib/firebase'
import type { OrderLine } from './shipments'

/** Projects that are finished or dropped have nothing left to ship. */
const CLOSED = ['completed', 'cancelled']
const CACHE_MS = 5 * 60 * 1000

// One customer's open order lines, kept for a few minutes so reopening shipments costs no reads.
const cache = new Map<string, { at: number; lines: Promise<OrderLine[]> }>()

async function fetchOrderLines(customerId: string): Promise<OrderLine[]> {
  const projects = await getDocs(query(collection(db, 'projects'), where('customerId', '==', customerId)))
  const live = projects.docs.filter(p => !CLOSED.includes(p.data().status))
  const lists = await Promise.all(live.map(async p => {
    const title = String(p.data().title || p.data().projectCode || 'Project')
    const items = await getDocs(collection(db, 'projects', p.id, 'orderItems'))
    return items.docs.map(o => ({
      projectId: p.id,
      projectTitle: title,
      projectCode: p.data().projectCode ? String(p.data().projectCode) : undefined,
      orderItemId: o.id,
      name: String(o.data().itemName || o.data().itemCode || 'Item'),
      ordered: Number(o.data().orderedQty) || 0,
      delivered: Number(o.data().deliveredQty) || 0,
    }))
  }))
  return lists.flat()
}

export function loadOrderLines(customerId: string, fresh = false): Promise<OrderLine[]> {
  const hit = cache.get(customerId)
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.lines
  const lines = fetchOrderLines(customerId)
  cache.set(customerId, { at: Date.now(), lines })
  lines.catch(() => cache.delete(customerId))
  return lines
}
