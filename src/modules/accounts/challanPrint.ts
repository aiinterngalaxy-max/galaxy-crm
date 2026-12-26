import { printDate, qtyLabel, totalQty, type Challan } from './challan'

/** Printed in the header, as on the Tally invoice. */
export const COMPANY = {
  name: 'Galaxy Home Automation',
  address: ['508, Conwood Paragaon,', 'Cama Industrial Estate, Goregaon East', 'Mumbai 400063, Maharashtra'],
  contact: 'Contact : 8363351704,7718882898',
}

export const esc = (s: unknown) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
const multiline = (s: unknown) => esc(s).replace(/\r?\n/g, '<br>')

export const CSS = `
@page { size: A4; margin: 10mm; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #fff; color: #000; font-family: Arial, Helvetica, sans-serif; font-size: 11px; }
.page { width: 190mm; margin: 0 auto; }
h1 { font-size: 13px; text-align: center; margin: 0 0 2px; letter-spacing: .5px; }
.box { border: 1px solid #000; }
.head { display: flex; border-bottom: 1px solid #000; }
.head .left { width: 50%; border-right: 1px solid #000; display: flex; flex-direction: column; }
.head .right { width: 50%; }
.company { padding: 4px 6px 6px; border-bottom: 1px solid #000; line-height: 1.35; }
.company b { font-size: 12px; }
.buyer { padding: 4px 6px; flex: 1; min-height: 38mm; line-height: 1.4; }
.buyer .lbl { color: #222; }
.buyer .name { font-weight: bold; font-size: 12px; }
.grid { display: grid; grid-template-columns: 1fr 1fr; }
.cell { min-height: 11mm; padding: 2px 6px; border-bottom: 1px solid #000; }
.cell:nth-child(odd) { border-right: 1px solid #000; }
.cell:nth-last-child(-n+2) { border-bottom: 0; }
.cell .lbl { display: block; color: #222; }
.cell .val { display: block; font-weight: bold; font-size: 12px; margin-top: 1px; overflow-wrap: anywhere; }
table { width: 100%; border-collapse: collapse; }
th { font-weight: normal; text-align: center; border-bottom: 1px solid #000; border-left: 1px solid #000; padding: 4px 6px; }
th.sl { border-left: 0; }
th.sl, td.sl { width: 14mm; text-align: left; white-space: nowrap; }
th.qty, td.qty { width: 38mm; text-align: right; }
td { padding: 2px 6px; vertical-align: top; }
td.name { font-size: 12px; }
td.name b { font-size: 12px; }
td.name i { display: block; margin: 1px 0 3px 8px; font-size: 11px; }
td.sl, td.name, td.qty { border-left: 1px solid #000; }
td.sl { border-left: 0; font-size: 12px; }
tr.fill td { height: 78mm; border-bottom: 0; }
tr.total td { border-top: 1px solid #000; border-bottom: 1px solid #000; font-weight: bold; padding: 4px 6px; border-left: 0; }
tr.total td.name { text-align: right; font-weight: normal; }
tr.total td.qty { border-left: 1px solid #000; font-size: 12px; }
.foot { display: flex; min-height: 38mm; }
.foot .remarks { width: 50%; padding: 4px 6px; border-right: 1px solid #000; display: flex; flex-direction: column; justify-content: flex-end; }
.foot .remarks .lbl { font-style: italic; }
.foot .sign { width: 50%; display: flex; flex-direction: column; justify-content: space-between; padding: 4px 6px; }
.foot .sign .co { text-align: right; font-weight: bold; }
.foot .sign .auth { text-align: right; margin-top: 14mm; }
.note { text-align: center; margin-top: 6px; }
.stamp { text-align: center; font-weight: bold; font-size: 15px; letter-spacing: 2px; border: 2px solid #b00; color: #b00; padding: 2px 10px; margin: 0 auto 4px; width: max-content; }
`

/** The challan as a complete HTML document, laid out like the Tally invoice but without rates and amounts. */
export function renderChallanHtml(c: Challan): string {
  const units = new Set(c.lines.map(l => (l.unit || 'Nos').replace(/\.$/, '')))
  const totalUnit = units.size === 1 ? [...units][0] : 'Nos'
  const rows = c.lines.map((l, i) =>
    `<tr><td class="sl">${i + 1}</td><td class="name"><b>${esc(l.name)}</b>${l.description ? `<i>${esc(l.description)}</i>` : ''}</td>` +
    `<td class="qty"><b>${esc(qtyLabel(l.qty, l.unit))}</b></td></tr>`).join('')
  const cell = (label: string, value?: string) =>
    `<div class="cell"><span class="lbl">${esc(label)}</span><span class="val">${esc(value ?? '')}</span></div>`
  const number = c.status === 'draft' ? 'DRAFT' : c.number ?? ''
  const stamp = c.status === 'cancelled' ? '<div class="stamp">CANCELLED</div>' : c.status === 'draft' ? '<div class="stamp">DRAFT</div>' : ''

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Challan ${esc(c.number ?? 'draft')} - ${esc(c.customerName)}</title><style>${CSS}</style></head><body><div class="page">
${stamp}
<h1>DELIVERY CHALLAN</h1>
<div class="box">
  <div class="head">
    <div class="left">
      <div class="company"><b>${esc(COMPANY.name)}</b><br>${COMPANY.address.map(esc).join('<br>')}<br>${esc(COMPANY.contact)}</div>
      <div class="buyer"><span class="lbl">Buyer (Bill to)</span><br><span class="name">${esc(c.customerName)}</span>${c.customerAddress ? `<br>${multiline(c.customerAddress)}` : ''}</div>
    </div>
    <div class="right"><div class="grid">
      ${cell('Challan No.', number)}${cell('Dated', printDate(c.date))}
      ${cell('Delivery Note', c.deliveryNote)}${cell('', '')}
      ${cell("Buyer's Order No.", c.projectCode)}${cell('Dated', '')}
      ${cell('Dispatch Doc No.', c.dispatchDocNo)}${cell('Delivery Note Date', '')}
      ${cell('Dispatched through', c.dispatchedThrough)}${cell('Destination', c.destination)}
    </div></div>
  </div>
  <table>
    <thead><tr><th class="sl">Sl No.</th><th>Description of Goods</th><th class="qty">Quantity</th></tr></thead>
    <tbody>${rows}<tr class="fill"><td class="sl"></td><td class="name"></td><td class="qty"></td></tr>
    <tr class="total"><td class="sl"></td><td class="name">Total</td><td class="qty">${esc(qtyLabel(totalQty(c.lines), totalUnit))}</td></tr></tbody>
  </table>
  <div class="foot">
    <div class="remarks"><span class="lbl">Remarks:</span>${multiline(c.remarks)}</div>
    <div class="sign"><div class="co">for ${esc(COMPANY.name)}</div><div class="auth">Authorised Signatory</div></div>
  </div>
</div>
<div class="note">This is a Computer Generated Challan</div>
</div></body></html>`
}
