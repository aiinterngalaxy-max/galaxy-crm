import toast from 'react-hot-toast'
import { renderChallanHtml } from './challanPrint'
import type { Challan } from './challan'

/** Opens the print layout in a new tab and prints it (Save as PDF from the print dialog). */
export function printChallan(c: Challan) {
  const w = window.open('', '_blank')
  if (!w) { toast.error('Allow pop-ups for this site to print the challan'); return }
  w.document.open()
  w.document.write(renderChallanHtml(c))
  w.document.close()
  w.focus()
  setTimeout(() => w.print(), 300)
}
