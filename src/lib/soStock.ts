import { useEffect, useMemo, useState } from 'react'
import { doc, onSnapshot, db } from './firebase'

/**
 * Live stock from the SO Google Sheets linked on the Elysia / Vitrum / Lights inventory pages
 * (settings/<line>SoSheet, kept in step by ElysiaSoTable). Used by Projects → Materials & Delivery so
 * "In Stock" and dispatch checks follow the sheets instead of the old inventory records.
 *
 * Any tab with an Item Code column and a stock column (Closing Stock / In Stock / Balance …) counts.
 */
const LINES = ['elysia', 'vitrum', 'lights'] as const

interface SheetTab { name: string; rows: { c: string[] }[] }

export const stockKey = (s: unknown) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '')
const normHead = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z]+/g, ' ').trim()

const CODE_H = /^(item code|code|part code|product code)$/
const NAME_H = /^(item name|name|description|product|product name)$/
const STOCK_H = [/^closing stock$/, /^in stock$/, /^closing$/, /^current stock$/, /^available( stock| qty)?$/, /^balance( stock| qty)?$/, /^stock$/]

function readTab(tab: SheetTab, into: Map<string, number>) {
  const rows = tab.rows.map(r => r.c)
  for (let h = 0; h < Math.min(rows.length, 10); h++) {
    const head = rows[h].map(normHead)
    const codeCol = head.findIndex(x => CODE_H.test(x))
    const nameCol = head.findIndex(x => NAME_H.test(x))
    let stockCol = -1
    for (const re of STOCK_H) { stockCol = head.findIndex(x => re.test(x)); if (stockCol >= 0) break }
    if ((codeCol < 0 && nameCol < 0) || stockCol < 0) continue
    for (const r of rows.slice(h + 1)) {
      const n = Number(String(r[stockCol] ?? '').replace(/,/g, ''))
      if (!String(r[stockCol] ?? '').trim() || !Number.isFinite(n)) continue
      for (const k of [codeCol >= 0 ? r[codeCol] : '', nameCol >= 0 ? r[nameCol] : '']) {
        const key = stockKey(k)
        if (key) into.set(key, n)
      }
    }
    return
  }
}

export function useSoStock() {
  const [docs, setDocs] = useState<Record<string, SheetTab[]>>({})
  useEffect(() => {
    const unsubs = LINES.map(line => onSnapshot(
      doc(db, 'settings', `${line}SoSheet`),
      snap => setDocs(prev => ({ ...prev, [line]: (snap.data() as { sheets?: SheetTab[] } | undefined)?.sheets ?? [] })),
      err => console.error(err),
    ))
    return () => unsubs.forEach(u => u())
  }, [])
  return useMemo(() => {
    const map = new Map<string, number>()
    for (const tabs of Object.values(docs)) for (const t of tabs) readTab(t, map)
    /** true once at least one SO sheet with a stock column has been synced */
    const active = map.size > 0
    /** stock for an item by any of its codes / names; undefined when the sheets don't list it */
    const lookup = (...keys: (string | undefined)[]): number | undefined => {
      for (const k of keys) { const v = map.get(stockKey(k)); if (v !== undefined) return v }
      return undefined
    }
    return { active, lookup }
  }, [docs])
}
