import { renderChallanHtml } from './challanPrint'
import type { Challan } from './challan'

/** The challan page with a line that opens the print dialog from inside the page itself, once it has loaded. */
export function printableHtml(html: string): string {
  const script = `<script>window.addEventListener('load',function(){setTimeout(function(){window.print()},300)})</script>`
  return html.includes('</body>') ? html.replace('</body>', `${script}</body>`) : html + script
}

/**
 * Opens the print layout in its own tab and prints it (Save as PDF from the print dialog).
 *
 * The tab prints itself and is opened with noopener, so it shares nothing with the CRM tab. The old version wrote
 * into a tab the CRM had opened and called print() on it from the CRM, which left the CRM tab frozen until the
 * print dialog was closed, and sometimes after it.
 */
export function printChallan(c: Challan) {
  openHtmlTab(printableHtml(renderChallanHtml(c)))
}

/** Opens a complete HTML page in its own tab (opened with noopener, so it shares nothing with the CRM tab). */
export function openHtmlTab(html: string) {
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
  const a = document.createElement('a')
  a.href = url
  a.target = '_blank'
  a.rel = 'noopener noreferrer'
  document.body.appendChild(a)
  a.click()
  a.remove()
  // the new tab has read the page long before this
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
