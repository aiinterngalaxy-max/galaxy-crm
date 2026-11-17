import type { VercelRequest, VercelResponse } from '@vercel/node'
import * as XLSX from 'xlsx'

/**
 * Fetches the data of a Sales Order / quotation spreadsheet from a Google Drive
 * share link and returns it as plain rows, so the CRM can show the current
 * products, rates and totals. The file must be shared "Anyone with the link".
 *
 * Only Google URLs built from the extracted file id are ever requested, so this
 * can't be pointed at arbitrary hosts.
 */

const MAX_BYTES = 8 * 1024 * 1024
const MAX_ROWS = 500
const MAX_COLS = 30

function sourceUrl(link: string): string | null {
  const sheet = link.match(/docs\.google\.com\/spreadsheets\/d\/([\w-]+)/)?.[1]
  if (sheet) return `https://docs.google.com/spreadsheets/d/${sheet}/export?format=xlsx`
  const file =
    link.match(/drive\.google\.com\/file\/d\/([\w-]+)/)?.[1] ||
    link.match(/drive\.google\.com\/open\?id=([\w-]+)/)?.[1] ||
    link.match(/drive\.google\.com\/uc\?(?:[^#]*&)?id=([\w-]+)/)?.[1]
  if (file) return `https://drive.google.com/uc?export=download&id=${file}`
  return null
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store')
  const link = String(req.query.url ?? '')
  const url = sourceUrl(link)
  if (!url) return res.status(400).json({ error: 'Not a Google Sheet or Drive file link.' })

  try {
    const r = await fetch(url, { redirect: 'follow' })
    const type = r.headers.get('content-type') ?? ''
    if (!r.ok || type.includes('text/html')) {
      return res.status(403).json({
        error: 'Could not read the file. Set it to "Anyone with the link can view" and make sure it is a Google Sheet or an Excel (.xlsx) file.',
      })
    }
    const buf = Buffer.from(await r.arrayBuffer())
    if (buf.length > MAX_BYTES) return res.status(413).json({ error: 'File is too large to read.' })

    const wb = XLSX.read(buf, { type: 'buffer' })
    const sheets = wb.SheetNames.map(name => {
      const rows = (XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, defval: '', blankrows: false }) as string[][])
        .slice(0, MAX_ROWS)
        .map(row => row.slice(0, MAX_COLS).map(c => String(c ?? '')))
      return { name, rows }
    }).filter(s => s.rows.length > 0)

    return res.status(200).json({ fetchedAt: new Date().toISOString(), sheets })
  } catch {
    return res.status(502).json({ error: 'Failed to fetch the file from Drive.' })
  }
}
