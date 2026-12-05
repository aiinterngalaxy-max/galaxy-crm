export const config = { runtime: 'edge' }

// Fetches a Google Sheet / Drive-hosted Excel file as .xlsx bytes so the CRM can
// read it. The browser can't do this itself (Google's export URLs send no CORS
// headers). The file must be shared "Anyone with the link can view".
// Only Google hosts are ever contacted — the file id is extracted and the URL
// rebuilt, so arbitrary URLs can't be proxied through here.

function extractId(link: string): { id: string; kind: 'sheet' | 'drive' } | null {
  let u: URL
  try { u = new URL(link) } catch { return null }
  if (u.hostname === 'docs.google.com') {
    const m = u.pathname.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/)
    if (m) return { id: m[1], kind: 'sheet' }
  }
  if (u.hostname === 'drive.google.com') {
    const m = u.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) || u.pathname.match(/\/d\/([a-zA-Z0-9_-]+)/)
    const id = m?.[1] || u.searchParams.get('id')
    if (id && /^[a-zA-Z0-9_-]+$/.test(id)) return { id, kind: 'drive' }
  }
  return null
}

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

export default async function handler(req: Request) {
  const link = new URL(req.url).searchParams.get('link') || ''
  const ref = extractId(link)
  if (!ref) return json({ error: 'Not a Google Sheets / Drive link' }, 400)

  const candidates =
    ref.kind === 'sheet'
      ? [`https://docs.google.com/spreadsheets/d/${ref.id}/export?format=xlsx`]
      : [
          `https://docs.google.com/spreadsheets/d/${ref.id}/export?format=xlsx`,
          `https://drive.google.com/uc?export=download&id=${ref.id}`,
        ]

  for (const url of candidates) {
    try {
      const r = await fetch(url, { redirect: 'follow', cache: 'no-store' })
      const type = r.headers.get('content-type') || ''
      if (r.ok && !type.includes('text/html')) {
        // Streamed: sheets with pictures run to 15 MB, and waiting for the whole
        // file before answering ran past the function's time limit.
        return new Response(r.body, {
          headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' },
        })
      }
    } catch { /* try next */ }
  }
  return json({
    error: 'Could not read the sheet. Set its sharing to "Anyone with the link → Viewer" and make sure it is a Google Sheet or an Excel file.',
  }, 403)
}
