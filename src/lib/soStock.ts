import { useEffect, useMemo, useState } from 'react'
import { doc, onSnapshot, db } from './firebase'
import { downloadSheet } from './soSheetParse'

/**
 * Live stock from the SO Google Sheets linked on the Elysia / Vitrum / Lights inventory pages
 * (settings/<line>SoSheet, kept in step by ElysiaSoTable). Used by Projects → Materials & Delivery so
 * "In Stock" and dispatch checks follow the sheets instead of the old inventory records.
 *
 * Any tab with an Item Code column and a stock column (Closing Stock / In Stock / Balance …) counts.
 */
const LINES = ['elysia', 'vitrum', 'lights', 'general'] as const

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

const POLL_MS = 15_000

export function useSoStock() {
  const [docs, setDocs] = useState<Record<string, SheetTab[]>>({})
  const [links, setLinks] = useState<Record<string, string>>({})
  // tabs read straight from the Google Sheet by this page, newer than the saved copy in Firestore
  const [live, setLive] = useState<Record<string, SheetTab[]>>({})
  useEffect(() => {
    const unsubs = LINES.map(line => onSnapshot(
      doc(db, 'settings', `${line}SoSheet`),
      snap => {
        const d = snap.data() as { sheets?: SheetTab[]; link?: string } | undefined
        setDocs(prev => ({ ...prev, [line]: d?.sheets ?? [] }))
        setLinks(prev => (prev[line] === (d?.link ?? '') ? prev : { ...prev, [line]: d?.link ?? '' }))
      },
      err => console.error(err),
    ))
    return () => unsubs.forEach(u => u())
  }, [])
  // Re-read every linked sheet every 15 s while the page is open, so stock follows the sheet even when nobody
  // has the SO sheet page open (the saved copy is only refreshed from that page).
  const linkKey = LINES.map(l => links[l] ?? '').join('|')
  useEffect(() => {
    let stop = false
    const pull = async () => {
      if (document.visibilityState !== 'visible') return
      const XLSX = await import('xlsx')
      for (const line of LINES) {
        const url = links[line]
        if (!url) continue
        try {
          const wb = XLSX.read(await downloadSheet(url), { cellDates: true })
          const tabs: SheetTab[] = wb.SheetNames.map(name => ({
            name,
            rows: XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, raw: true, defval: '' })
              .filter(r => r.some(v => String(v ?? '').trim() !== ''))
              .map(r => ({ c: r.map(v => String(v ?? '').trim()) })),
          }))
          if (!stop) setLive(prev => ({ ...prev, [line]: tabs }))
        } catch (err) { console.error(`SO sheet (${line}) refresh failed`, err) }
      }
    }
    pull()
    const t = setInterval(pull, POLL_MS)
    document.addEventListener('visibilitychange', pull)
    return () => { stop = true; clearInterval(t); document.removeEventListener('visibilitychange', pull) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkKey])
  return useMemo(() => {
    const map = new Map<string, number>()
    for (const line of LINES) for (const t of ((links[line] ? live[line] : undefined) ?? docs[line] ?? [])) readTab(t, map)
    /** true once at least one SO sheet with a stock column has been synced */
    const active = map.size > 0
    /** stock for an item by any of its codes / names; undefined when the sheets don't list it */
    const lookup = (...keys: (string | undefined)[]): number | undefined => {
      for (const k of keys) { const v = map.get(stockKey(k)); if (v !== undefined) return v }
      return undefined
    }
    return { active, lookup }
  }, [docs, live, links])
}
