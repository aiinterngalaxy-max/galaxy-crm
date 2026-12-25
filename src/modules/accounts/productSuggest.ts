/**
 * Product suggestions for the challan, the way Tally does it: type a few letters of any word and the matching
 * items come up. Pure functions only; productOptions.ts loads the lists.
 */
export interface ProductOption {
  name: string
  /** Item code / part code, when there is one. */
  code?: string
  category?: string
  /** 'stock' = a warehouse inventory item, 'catalog' = the product catalog. */
  source: 'stock' | 'catalog'
}

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/** Join the two lists. An item in both shows once, as the stock item. */
export function mergeProducts(stock: ProductOption[], catalog: ProductOption[]): ProductOption[] {
  const seen = new Set<string>()
  const out: ProductOption[] = []
  for (const p of [...stock, ...catalog]) {
    const keys = [norm(p.name), p.code ? norm(p.code) : ''].filter(Boolean)
    if (keys.length === 0 || keys.some(k => seen.has(k))) continue
    keys.forEach(k => seen.add(k))
    out.push(p)
  }
  return out
}

/**
 * Items matching what was typed. Every word typed must appear somewhere in the code or name, so "4m touch" finds
 * "4M Touch Vitrum" and "sock usb" finds "Single Socket USB + C". Better matches come first: the code starting with
 * the text, then the name starting with it, then words starting with it, then anything containing it.
 */
export function filterProducts(list: ProductOption[], text: string, limit = 8): ProductOption[] {
  const q = norm(text)
  if (!q) return []
  const words = q.split(' ')
  const scored: { p: ProductOption; score: number; i: number }[] = []
  list.forEach((p, i) => {
    const name = norm(p.name)
    const code = p.code ? norm(p.code) : ''
    const hay = `${code} ${name}`
    if (!words.every(w => hay.includes(w))) return
    let score = 4
    if (code && code.startsWith(q)) score = 0
    else if (name.startsWith(q)) score = 1
    else if (words.every(w => hay.split(' ').some(h => h.startsWith(w)))) score = 2
    else score = 3
    scored.push({ p, score, i })
  })
  return scored.sort((a, b) => a.score - b.score || a.p.name.length - b.p.name.length || a.i - b.i).slice(0, limit).map(x => x.p)
}
