import { db, collection, getDocs, limit, query } from '../../lib/firebase'
import rawProducts from '../../data/products.json'
import { mergeProducts, type ProductOption } from './productSuggest'

/**
 * The items to suggest while typing a product on a challan: the warehouse inventory (what we hold and dispatch)
 * plus the product catalog bundled with the app (no read cost). The inventory is read once, only when someone
 * first types a product, and kept for 10 minutes, so it is not a read on every page load or keystroke.
 */
interface CatalogRow { name: string; partCode?: string; category?: string; active?: boolean }

const TTL_MS = 10 * 60_000
let cache: { at: number; list: ProductOption[] } | null = null
let pending: Promise<ProductOption[]> | null = null

const catalog = (): ProductOption[] =>
  (rawProducts as CatalogRow[]).filter(p => p.name && p.active !== false)
    .map(p => ({ name: p.name, code: p.partCode, category: p.category, source: 'catalog' as const }))

/** Inventory + catalog. A failed inventory read is thrown after the catalog is still returned through `onPartial`. */
export async function loadProductOptions(force = false): Promise<ProductOption[]> {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.list
  if (!force && pending) return pending
  pending = (async () => {
    const snap = await getDocs(query(collection(db, 'inventory'), limit(3000)))
    const stock: ProductOption[] = snap.docs.map(d => d.data() as { itemName?: string; itemCode?: string; category?: string })
      .filter(i => i.itemName || i.itemCode)
      .map(i => ({ name: String(i.itemName || i.itemCode), code: i.itemCode || undefined, category: i.category, source: 'stock' as const }))
    const list = mergeProducts(stock, catalog())
    cache = { at: Date.now(), list }
    return list
  })().finally(() => { pending = null })
  return pending
}

/** The catalog alone, for when the inventory cannot be read. */
export const catalogOptions = catalog
