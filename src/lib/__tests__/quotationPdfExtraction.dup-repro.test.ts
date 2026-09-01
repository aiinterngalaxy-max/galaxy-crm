import { describe, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

vi.mock('pdfjs-dist', async () => {
  const legacy = await import('pdfjs-dist/legacy/build/pdf.mjs')
  return {
    ...legacy,
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: (params: Record<string, unknown>) =>
      (legacy.getDocument as (p: Record<string, unknown>) => ReturnType<typeof legacy.getDocument>)({ ...params, disableWorker: true }),
  }
})

const origFetch = global.fetch
global.fetch = ((url: string, init?: RequestInit) => {
  if (typeof url === 'string' && url.startsWith('/api/')) {
    return origFetch('https://galaxy-home-automation-crm.vercel.app' + url, init)
  }
  return origFetch(url as string, init)
}) as typeof fetch

const { extractQuotationPdf } = await import('../quotationPdfExtraction')

describe('duplicate repro', () => {
  it('runs full extraction on jimir_shah.pdf and reports any duplicate labels', async () => {
    const buf = readFileSync(path.join(__dirname, 'fixtures', 'jimir_shah.pdf'))
    const file = new File([buf], 'jimir_shah.pdf', { type: 'application/pdf' })
    const result = await extractQuotationPdf(file, (msg) => console.log('[progress]', msg))
    console.log('TOTAL ITEMS:', result.items.length)
    console.log('ALL ITEMS:', result.items.map(it => `[p${it.sourcePage}] ${it.category}: "${it.label}" qty=${it.quantity} rate=${it.unitPrice} amt=${it.amount}`).join('\n'))
  }, 170000)
})
