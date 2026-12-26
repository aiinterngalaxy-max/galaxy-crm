import { printDate, qtyLabel, totalQty } from './challan'
import { COMPANY, CSS, esc } from './challanPrint'
import { NOT_RECORDED, viaOf, type TallyInvoice } from './tallyView'

const EXTRA_CSS = `
.toolbar { text-align: right; margin: 0 0 8px; }
.toolbar button { font: inherit; font-size: 12px; padding: 5px 12px; border: 1px solid #444; border-radius: 4px; background: #f4f4f4; cursor: pointer; }
.fine { text-align: center; margin-top: 6px; color: #333; }
@media print { .toolbar { display: none; } }
`

/**
 * One Tally sales invoice as a readable page: who it went to, when, how it was sent, and every product with its
 * quantity. It is built from the fields the sync agent copies (no rates, amounts, tax or addresses are stored in
 * the CRM), laid out like the challan, and says so in the footer: it is a copy for viewing, not the tax invoice.
 */
export function renderInvoiceHtml(inv: TallyInvoice, company?: string): string {
  const units = new Set(inv.items.map(i => (i.unit || 'Nos').replace(/\.$/, '')))
  const totalUnit = units.size === 1 ? [...units][0] : 'Nos'
  const rows = inv.items.map((l, i) =>
    `<tr><td class="sl">${i + 1}</td><td class="name"><b>${esc(l.name)}</b>${l.description ? `<i>${esc(l.description)}</i>` : ''}</td>` +
    `<td class="qty"><b>${esc(qtyLabel(l.qty, l.unit ?? ''))}</b></td></tr>`).join('')
  const cell = (label: string, value?: string) =>
    `<div class="cell"><span class="lbl">${esc(label)}</span><span class="val">${esc(value ?? '')}</span></div>`
  const via = viaOf(inv) === NOT_RECORDED ? '' : viaOf(inv)

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Invoice ${esc(inv.voucherNo)} - ${esc(inv.party)}</title><style>${CSS}${EXTRA_CSS}</style></head><body><div class="page">
<div class="toolbar"><button type="button" id="print-btn">Print / Save as PDF</button></div>
<h1>INVOICE (COPY FROM TALLY)</h1>
<div class="box">
  <div class="head">
    <div class="left">
      <div class="company"><b>${esc(COMPANY.name)}</b><br>${COMPANY.address.map(esc).join('<br>')}<br>${esc(COMPANY.contact)}</div>
      <div class="buyer"><span class="lbl">To (Buyer)</span><br><span class="name">${esc(inv.party)}</span></div>
    </div>
    <div class="right"><div class="grid">
      ${cell('Invoice No.', inv.voucherNo)}${cell('Dated', printDate(inv.date))}
      ${cell('Dispatched through', via)}${cell('Dispatch Doc No.', inv.dispatchDocNo)}
    </div></div>
  </div>
  <table>
    <thead><tr><th class="sl">Sl No.</th><th>Description of Goods</th><th class="qty">Quantity</th></tr></thead>
    <tbody>${rows}<tr class="fill"><td class="sl"></td><td class="name"></td><td class="qty"></td></tr>
    <tr class="total"><td class="sl"></td><td class="name">Total</td><td class="qty">${esc(qtyLabel(totalQty(inv.items), totalUnit))}</td></tr></tbody>
  </table>
</div>
<div class="fine">Products and quantities as recorded in ${esc(company || 'Tally')}. Rates, amounts and tax are not copied here: open Tally for the tax invoice.</div>
</div><script>document.getElementById('print-btn').addEventListener('click',function(){window.print()})</script></body></html>`
}
