import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'fs'
import { generateKeyPairSync } from 'crypto'
import handler, { isOurShipment, parseTrackReply } from '../../../api/fedex-track'
import {
  allocationsOf, allocationSummary, allocationUpdate, STOCK, type Allocation, shipperCompanies,
  cleanProducts, dropUnpickedProducts, openQty, productsText, PRODUCTS_COLUMN, type ProductDraft,
  COLUMNS, NONE, filterShipments, formatInvoiceValue, formatRupees, inBox, isLabelCreated, needsRefresh, parseTrackingNumbers, readFitRows, TABLE_COLUMNS, trackDate, type Shipment,
} from '../../modules/accounts/shipments'

// Hand-made sample in the shape of FedEx's Track reply; not a real shipment.
const reply = {
  output: {
    completeTrackResults: [{
      trackingNumber: '123456789012',
      trackResults: [{
        latestStatusDetail: { code: 'IT', statusByLocale: 'In transit', scanLocation: { city: 'MUMBAI', countryCode: 'IN' } },
        dateAndTimes: [{ type: 'ESTIMATED_DELIVERY', dateTime: '2026-12-09T18:00:00+05:30' }],
        shipperInformation: { address: { city: 'SHENZHEN', countryCode: 'CN' } },
        scanEvents: [
          { date: '2026-12-03T10:00:00+08:00', eventDescription: 'Picked up', scanLocation: { city: 'SHENZHEN', countryCode: 'CN' } },
          { date: '2026-12-05T10:00:00+05:30', eventDescription: 'At local facility', scanLocation: { city: 'MUMBAI', countryCode: 'IN' } },
        ],
      }],
    }],
  },
}

describe('FedEx reply parsing', () => {
  it('picks out status, ETA, origin and newest scan first', () => {
    const [r] = parseTrackReply(reply)
    expect(r.status).toBe('In transit')
    expect(r.delivered).toBe(false)
    expect(trackDate(r.estimatedDelivery)).toBe('9 Dec 2026')
    expect(r.origin).toBe('SHENZHEN, CN')
    expect(r.events[0].description).toBe('At local facility')
  })

  it('leaves missing values empty and survives an empty reply', () => {
    expect(parseTrackReply({})).toEqual([])
    const [r] = parseTrackReply({ output: { completeTrackResults: [{ trackingNumber: '1', trackResults: [{ error: { message: 'not found' } }] }] } })
    expect(r.error).toBe('not found')
    expect(r.estimatedDelivery).toBe('')
    expect(r.origin).toBe('')
  })
})

describe('FedEx package details', () => {
  it('reads service, weight, size and delivery spot, preferring kg and cm', () => {
    const [r] = parseTrackReply({ output: { completeTrackResults: [{ trackingNumber: '1', trackResults: [{
      serviceDetail: { description: 'FedEx International Priority' },
      shipmentDetails: { weight: [{ value: '7.05', unit: 'LB' }, { value: '3.2', unit: 'KG' }] },
      packageDetails: { count: '1', weightAndDimensions: { dimensions: [{ length: 22, width: 42, height: 18, units: 'CM' }] } },
      deliveryDetails: { locationDescription: 'Receptionist/Front Desk' },
    }] }] } })
    expect([r.service, r.weight, r.packages, r.dimensions, r.receivedAt, r.handling])
      .toEqual(['FedEx International Priority', '3.2 KG', '1', '22 × 42 × 18 CM', 'Receptionist/Front Desk', ''])
  })
})

describe('FedEx endpoint', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })
  const call = (body: unknown) => handler(new Request('http://x/api/fedex-track', { method: 'POST', body: JSON.stringify(body) }))
  const good = { idToken: 't', trackingNumbers: ['123456789012'] }
  const answer = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status })

  it('rejects anonymous callers, bad numbers and users without access', async () => {
    expect((await call({ trackingNumbers: ['123456789012'] })).status).toBe(401)
    expect((await call({ idToken: 't', trackingNumbers: ['abc'] })).status).toBe(400)
    vi.stubGlobal('fetch', vi.fn(async () => answer({}, 403)))
    expect((await call(good)).status).toBe(403)
  })

  it('says so when no keys are set', async () => {
    vi.stubEnv('FEDEX_API_KEY', '')
    vi.stubGlobal('fetch', vi.fn(async () => answer({})))
    expect((await call(good)).status).toBe(501)
  })

  it('gets a token, then tracks', async () => {
    vi.stubEnv('FEDEX_API_KEY', 'k')
    vi.stubEnv('FEDEX_SECRET_KEY', 's')
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      url.includes('oauth') ? answer({ access_token: 'a' }) : url.includes('/track/') ? answer(reply) : answer({})))
    const res = await call(good)
    expect(res.status).toBe(200)
    expect((await res.json()).results[0].origin).toBe('SHENZHEN, CN')
  })
})

describe('mailbox import', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })
  const extract = new Function(`${readFileSync('scripts/fedex-gmail/Code.gs', 'utf8')}; return extractNumbers`)() as (t: string) => string[]

  it('finds labelled and linked numbers, ignores phone and other numbers', () => {
    expect(extract('FedEx Shipment 860000766526: delivered').sort()).toEqual(['860000766526'])
    expect(extract('AWB No: 7712 3456 7890\nTracking number is 123456789012345').sort()).toEqual(['123456789012345', '771234567890'])
    expect(extract('https://www.fedex.com/fedextrack/?trknbr=860000766526%2C771234567890').length).toBe(2)
    expect(extract('Call 919819268979. GSTIN 270000000000. Invoice 4567')).toEqual([])
  })

  it('skips numbers FedEx does not know or that never touch India', () => {
    const [r] = parseTrackReply(reply)
    expect(isOurShipment({ ...r, destination: 'MUMBAI, MH, India' })).toBe(true)
    expect(isOurShipment({ ...r, origin: 'SPOKANE, WA, United States', destination: 'NORTON, VA, United States' })).toBe(false)
    expect(isOurShipment({ ...r, error: 'not found' })).toBe(false)
  })

  const send = (secret: string) => handler(new Request('http://x', { method: 'POST', headers: { 'x-inbox-secret': secret }, body: JSON.stringify({ trackingNumbers: ['123456789012', '860000766526'] }) }))

  it('refuses a wrong secret', async () => {
    vi.stubEnv('FEDEX_INBOX_SECRET', 'right')
    expect((await send('wrong')).status).toBe(403)
  })

  it('adds only new numbers that FedEx recognises', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
    vi.stubEnv('FEDEX_INBOX_SECRET', 'right')
    vi.stubEnv('FEDEX_API_KEY', 'k')
    vi.stubEnv('FEDEX_SECRET_KEY', 's')
    vi.stubEnv('FIREBASE_SERVICE_ACCOUNT_JSON', JSON.stringify({ project_id: 'p', client_email: 'a@b', private_key: privateKey }))
    const created: string[] = []
    const answer = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status })
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('oauth')) return answer({ access_token: 'a' })
      if (url.includes('/track/')) return answer(reply)
      if (url.includes('?documentId=')) { created.push(url.split('=')[1]); return answer({}) }
      return url.endsWith('860000766526') ? answer({}) : answer({}, 404)
    }))
    const res = await send('right')
    expect(await res.json()).toEqual({ added: ['123456789012'], existing: ['860000766526'], skipped: [] })
    expect(created).toEqual(['123456789012'])
  })
})

describe('FedEx Import Tool file', () => {
  // Made-up rows with the file's real column names.
  const [row, ...rest] = readFitRows([
    { 'Tracking Number': '123456789012', Status: 'Documents Missing', Actions: 'Upload Clearance Documents', 'Invoice Value': '10.00 USD', 'Shipper Company': 'ACME, LTD', 'Ship Date': '08/04/2026', 'Service Type': '-', 'Duties & Taxes Charges': '1,234.80', 'Duties & Taxex Status': 'PAYMENT_PENDING' },
    { 'Tracking Number': '', Status: 'Delivered' },
  ])

  it('reads columns, day-first dates and blanks', () => {
    expect(rest).toEqual([])
    expect(row.fit).toMatchObject({ shipDate: '2026-04-08', serviceType: '', dutiesCharges: 1234.8, dutiesStatus: 'PAYMENT PENDING', supplierCompany: 'ACME, LTD' })
  })

  it('shows only what FedEx gave: everything else is a dash, even if something else is stored', () => {
    const bare = { id: '1', trackingNumber: '123456789012', createdAtMs: 0, supplier: 'typed by hand', product: 'typed', dutyTotal: 5 } as unknown as Shipment
    const values = COLUMNS.map(([, value]) => value(bare))
    expect(values[0]).toBe('123456789012')
    expect(values.slice(1).every(v => v === NONE)).toBe(true)
    const shown = Object.fromEntries(COLUMNS.map(([label, value]) => [label, value({ ...bare, fit: row.fit })]))
    expect(shown).toMatchObject({ 'Shipper company': 'ACME, LTD', 'Duties and taxes charges': '₹1,234.80', Product: NONE, 'Service type': NONE })
  })

  it('counts boxes; delivered shipments only count in all', () => {
    const s: Shipment = { id: '1', trackingNumber: '1', createdAtMs: 0, fit: row.fit }
    expect(['transit', 'documents', 'payment', 'cleared', 'all'].map(b => inBox(s, b as 'all'))).toEqual([false, true, true, false, true])
    const done = { ...s, fit: { ...row.fit, status: 'Delivered' } }
    expect(inBox(done, 'documents')).toBe(false)
    expect(filterShipments([done, { ...s, removed: true }], 'acme', 'all')).toHaveLength(1)
  })
})

describe('shipment helpers', () => {
  it('shows USD invoice values with a dollar sign and leaves other currencies alone', () => {
    expect(formatInvoiceValue('273.00 USD')).toBe('$273.00')
    expect(formatInvoiceValue('1,234.50 usd')).toBe('$1,234.50')
    expect(formatInvoiceValue('USD 11.50')).toBe('$11.50')
    expect(formatInvoiceValue('100.00 EUR')).toBe('100.00 EUR')
    expect(formatInvoiceValue('')).toBe('')
    expect(formatInvoiceValue(undefined)).toBe('')
  })

  it('shows duties and taxes in rupees', () => {
    expect(formatRupees(1234.8)).toBe('₹1,234.80')
    expect(formatRupees(123456.5)).toBe('₹1,23,456.50')
    expect(formatRupees(0)).toBe('₹0.00')
    expect(formatRupees(null)).toBe('')
    expect(formatRupees(undefined)).toBe('')
  })

  it('keeps Product out of the table but in the details and download', () => {
    expect(TABLE_COLUMNS.map(([label]) => label)).not.toContain('Product')
    expect(COLUMNS.map(([label]) => label)).toContain('Product')
    expect(TABLE_COLUMNS[0][0]).toBe('Tracking number')
  })

  it('puts label-created shipments first, then newest ship date first', () => {
    const track = (status: string, statusCode: string, shipDate: string) =>
      ({ status, statusCode, shipDate, service: '', delivered: false, fetchedAt: 0 }) as unknown as Shipment['tracking']
    const list: Shipment[] = [
      { id: 'old', trackingNumber: '1', createdAtMs: 1, tracking: track('In transit', 'IT', '2026-12-01') },
      { id: 'new', trackingNumber: '2', createdAtMs: 2, tracking: track('In transit', 'IT', '2026-12-05') },
      { id: 'label', trackingNumber: '3', createdAtMs: 3, tracking: track('Label created', 'OC', '') },
      { id: 'fileLabel', trackingNumber: '4', createdAtMs: 4, fit: { status: 'Label Created' } as Shipment['fit'] },
    ]
    expect(filterShipments(list, '', 'all').map(s => s.id)).toEqual(['fileLabel', 'label', 'new', 'old'])
    // Live tracking wins over an older file status.
    expect(isLabelCreated({ ...list[3], tracking: track('In transit', 'IT', '2026-12-06') })).toBe(false)
  })

  it('asks FedEx again about label-created shipments after 15 minutes, others after 3 hours', () => {
    const at = (status: string, statusCode: string) =>
      ({ id: 'x', trackingNumber: 'x', createdAtMs: 0, tracking: { status, statusCode, service: '', delivered: false, fetchedAt: 0 } }) as unknown as Shipment
    const min = 60 * 1000
    expect(needsRefresh(at('Label created', 'OC'), 10 * min)).toBe(false)
    expect(needsRefresh(at('Label created', 'OC'), 16 * min)).toBe(true)
    expect(needsRefresh(at('In transit', 'IT'), 16 * min)).toBe(false)
    expect(needsRefresh(at('In transit', 'IT'), 181 * min)).toBe(true)
  })

  it('clubs one shipment for several customers and/or stock', () => {
    const acme: Allocation = { kind: 'customer', id: 'a', name: 'Acme Homes' }
    const mehta: Allocation = { kind: 'customer', id: 'm', name: 'Mehta Residence' }
    expect(allocationSummary([])).toBe('Not assigned')
    expect(allocationSummary([STOCK])).toBe('Stock')
    expect(allocationSummary([acme])).toBe('Acme Homes')
    expect(allocationSummary([acme, mehta])).toBe('Acme Homes +1')
    expect(allocationSummary([acme, STOCK])).toBe('Stock + 1 customer')
    expect(allocationSummary([acme, STOCK, mehta])).toBe('Stock + 2 customers')
    // Stock is listed first; customerId/customerName follow the first customer.
    expect(allocationUpdate([acme, STOCK, mehta])).toEqual({ allocations: [STOCK, acme, mehta], customerId: 'a', customerName: 'Acme Homes' })
    expect(allocationUpdate([STOCK])).toEqual({ allocations: [STOCK], customerId: '', customerName: '' })
    expect(allocationUpdate([])).toEqual({ allocations: [], customerId: '', customerName: '' })
  })

  it('reads shipments saved with a single customer before clubbing existed', () => {
    expect(allocationsOf({ customerId: 'a', customerName: 'Acme Homes' })).toEqual([{ kind: 'customer', id: 'a', name: 'Acme Homes' }])
    expect(allocationsOf({ customerId: '', customerName: '' })).toEqual([])
    expect(allocationsOf({})).toEqual([])
    // Once a list is saved it wins, even when empty.
    expect(allocationsOf({ allocations: [], customerId: 'a', customerName: 'Acme Homes' })).toEqual([])
    const customer = COLUMNS.find(([label]) => label === 'Customer')![1]
    const s = { id: '1', trackingNumber: '1', createdAtMs: 0 }
    expect(customer({ ...s, allocations: [{ kind: 'customer', id: 'a', name: 'Acme Homes' }, STOCK] })).toBe('Stock, Acme Homes')
    expect(customer({ ...s, customerId: 'a', customerName: 'Acme Homes' })).toBe('Acme Homes')
    expect(customer(s)).toBe(NONE)
  })

  it('lists each shipper company once and filters by it', () => {
    const ship = (id: string, supplierCompany: string, extra: Partial<Shipment> = {}): Shipment =>
      ({ id, trackingNumber: id, createdAtMs: Number(id), fit: { supplierCompany } as Shipment['fit'], ...extra })
    const list = [
      ship('1', 'ACME, LTD'), ship('2', 'Acme,  Ltd '), ship('3', 'ACME, LTD'),
      ship('4', 'Zeta Electric'), ship('5', ''), ship('6', 'Beta Corp', { removed: true }),
      { id: '7', trackingNumber: '7', createdAtMs: 7 },
    ]
    expect(shipperCompanies(list)).toEqual([
      { key: 'acme, ltd', name: 'ACME, LTD', count: 3 },
      { key: 'zeta electric', name: 'Zeta Electric', count: 1 },
      { key: '', name: 'No shipper company', count: 2 },
    ])
    expect(filterShipments(list, '', 'all', 'acme, ltd').map(s => s.id).sort()).toEqual(['1', '2', '3'])
    expect(filterShipments(list, '', 'all', '').map(s => s.id).sort()).toEqual(['5', '7'])
    expect(filterShipments(list, '', 'all', null)).toHaveLength(6)
    // Works together with search.
    expect(filterShipments(list, '3', 'all', 'acme, ltd').map(s => s.id)).toEqual(['3'])
  })

  it('reads pasted tracking numbers', () => {
    expect(parseTrackingNumbers('7712 3456 7890, 771234567890\nhello')).toEqual({ valid: ['771234567890'], invalid: ['hello'] })
  })
})

describe('products in a shipment', () => {
  const acme: Allocation = { kind: 'customer', id: 'c1', name: 'Acme Homes' }
  const line = { projectId: 'p1', projectTitle: 'Villa', orderItemId: 'o1' }
  const draft = (over: Partial<ProductDraft>): ProductDraft => ({ forId: 'c1', name: 'Hub', qty: '1', checked: true, ...over })

  it('counts what is still to come on an order line', () => {
    expect(openQty({ ordered: 10, delivered: 4 })).toBe(6)
    expect(openQty({ ordered: 3, delivered: 5 })).toBe(0)
  })

  it('keeps ticked, named rows for picked customers, with the order link when there is one', () => {
    const { items, error } = cleanProducts([
      draft({ name: '  Motion   sensor ', qty: '4', ...line }),
      draft({ name: 'Unticked', checked: false, ...line, orderItemId: 'o2' }),
      draft({ name: '' }),
      draft({ forId: 'gone', name: 'Old pick' }),
      draft({ forId: 'stock', name: 'Cable', qty: '10' }),
    ], ['c1', 'stock'])
    expect(error).toBeUndefined()
    expect(items).toEqual([
      { forId: 'c1', name: 'Motion sensor', qty: 4, projectId: 'p1', projectTitle: 'Villa', orderItemId: 'o1' },
      { forId: 'stock', name: 'Cable', qty: 10 },
    ])
  })

  it('refuses a ticked row without a quantity above 0', () => {
    for (const qty of ['', '0', '-1', 'x']) {
      const r = cleanProducts([draft({ name: 'Switch', qty })], ['c1'])
      expect(r.items).toEqual([])
      expect(r.error).toMatch(/Switch: enter a quantity above 0/)
    }
  })

  it('reads as one line per pick, and appears in the download and search but not the table', () => {
    const s: Shipment = {
      id: 's', trackingNumber: '1', createdAtMs: 0, allocations: [STOCK, acme],
      products: [{ forId: 'c1', name: 'Motion sensor', qty: 4 }, { forId: 'c1', name: 'Hub', qty: 1 }, { forId: 'stock', name: 'Cable', qty: 10 }],
    }
    expect(productsText(s)).toBe('Acme Homes: Motion sensor × 4, Hub × 1 · Stock: Cable × 10')
    expect(COLUMNS.find(([l]) => l === PRODUCTS_COLUMN)?.[1](s)).toBe(productsText(s))
    expect(TABLE_COLUMNS.some(([l]) => l === PRODUCTS_COLUMN)).toBe(false)
    expect(filterShipments([s], 'motion sensor', 'all').map(x => x.id)).toEqual(['s'])
  })

  it('drops the products of a customer who is unticked, and nothing otherwise', () => {
    const s = { products: [{ forId: 'c1', name: 'Hub', qty: 1 }, { forId: 'stock', name: 'Cable', qty: 2 }] }
    expect(dropUnpickedProducts(s, [STOCK])).toEqual({ products: [{ forId: 'stock', name: 'Cable', qty: 2 }] })
    expect(dropUnpickedProducts(s, [STOCK, acme])).toEqual({})
    expect(dropUnpickedProducts({}, [])).toEqual({})
  })
})
