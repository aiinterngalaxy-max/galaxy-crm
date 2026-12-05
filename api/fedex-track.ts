export const config = { runtime: 'edge' }

/**
 * FedEx tracking proxy (Track API / Basic Integrated Visibility).
 *
 * The FedEx secret key stays on the server. Only a signed-in CRM user whose
 * role can read `fedexShipments` (checked against Firestore with their own
 * token, so firestore.rules stays the one source of truth) gets an answer.
 *
 * Vercel → Settings → Environment Variables:
 *   FEDEX_API_KEY      from developer.fedex.com → project → Production Key
 *   FEDEX_SECRET_KEY   same page (shown only once)
 *   FEDEX_API_BASE     optional; set to https://apis-sandbox.fedex.com for test keys
 *
 * Second caller: the mailbox script (scripts/fedex-gmail/Code.gs). It sends
 * header x-inbox-secret instead of a user token; numbers FedEx recognises are
 * added as new shipments. Needs FEDEX_INBOX_SECRET and the existing
 * FIREBASE_SERVICE_ACCOUNT_JSON.
 *
 * Self-contained on purpose: files under api/ are bundled one by one.
 */

export interface TrackEvent {
  date: string
  description: string
  location: string
}

export interface TrackResult {
  trackingNumber: string
  error: string
  status: string
  statusCode: string
  delivered: boolean
  estimatedDelivery: string
  actualDelivery: string
  shipDate: string
  origin: string
  destination: string
  lastLocation: string
  service: string
  weight: string
  packages: string
  dimensions: string
  receivedAt: string
  handling: string
  contents: string
  events: TrackEvent[]
}

type Obj = Record<string, any>

function place(address: Obj | undefined): string {
  if (!address) return ''
  return [address.city, address.stateOrProvinceCode, address.countryName || address.countryCode]
    .filter(Boolean)
    .join(', ')
}

/** Turns FedEx's reply into the flat shape the CRM stores. Missing values stay ''. */
export function parseTrackReply(reply: unknown): TrackResult[] {
  const complete: Obj[] = (reply as Obj)?.output?.completeTrackResults ?? []
  return complete.map(c => {
    const t: Obj = c.trackResults?.[0] ?? {}
    const dates: Obj[] = t.dateAndTimes ?? []
    const dateOf = (type: string): string => dates.find(d => d.type === type)?.dateTime ?? ''
    const scans: Obj[] = t.scanEvents ?? []
    const events = scans
      .map(e => ({
        date: String(e.date ?? ''),
        description: String(e.eventDescription ?? ''),
        location: place(e.scanLocation),
      }))
      .sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0))
    const oldestPlaced = [...events].reverse().find(e => e.location)
    const statusCode = String(t.latestStatusDetail?.code ?? '')
    const actualDelivery = dateOf('ACTUAL_DELIVERY')

    const weights: Obj[] = t.shipmentDetails?.weight ?? t.packageDetails?.weightAndDimensions?.weight ?? []
    const kg = weights.find(w => w.unit === 'KG') ?? weights[0]
    const sizes: Obj[] = t.packageDetails?.weightAndDimensions?.dimensions ?? []
    const size = sizes.find(d => d.units === 'CM') ?? sizes[0]

    const contents = ((t.packageDetails?.packageContent ?? []) as any[])
      .map(x => (typeof x === 'string' ? x : x?.description)).filter(Boolean).join(', ')

    return {
      contents,
      service: String(t.serviceDetail?.description ?? ''),
      weight: kg?.value ? `${kg.value} ${kg.unit ?? ''}`.trim() : '',
      packages: String(t.packageDetails?.count ?? ''),
      dimensions: size?.length ? `${size.length} × ${size.width} × ${size.height} ${size.units ?? ''}`.trim() : '',
      receivedAt: String(t.deliveryDetails?.locationDescription ?? ''),
      handling: ((t.specialHandlings ?? []) as Obj[]).map(h => h.description).filter(Boolean).join(', '),
      trackingNumber: String(c.trackingNumber ?? t.trackingNumberInfo?.trackingNumber ?? ''),
      error: String(t.error?.message ?? ''),
      status: String(t.latestStatusDetail?.statusByLocale || t.latestStatusDetail?.description || ''),
      statusCode,
      delivered: statusCode === 'DL' || actualDelivery !== '',
      estimatedDelivery: dateOf('ESTIMATED_DELIVERY') || String(t.estimatedDeliveryTimeWindow?.window?.ends ?? ''),
      actualDelivery,
      shipDate: dateOf('SHIP') || dateOf('ACTUAL_PICKUP'),
      origin:
        place(t.originLocation?.locationContactAndAddress?.address) ||
        place(t.shipperInformation?.address) ||
        oldestPlaced?.location ||
        '',
      destination:
        place(t.destinationLocation?.locationContactAndAddress?.address) ||
        place(t.recipientInformation?.address),
      lastLocation: place(t.latestStatusDetail?.scanLocation) || events.find(e => e.location)?.location || '',
      events: events.slice(0, 40),
    }
  })
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })

async function canUseShipments(idToken: string): Promise<boolean> {
  const project = process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || 'galaxy-crm-7d4dc'
  const r = await fetch(
    `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/fedexShipments?pageSize=1`,
    { headers: { Authorization: `Bearer ${idToken}` } },
  )
  return r.ok
}

async function fedexToken(base: string, key: string, secret: string): Promise<string> {
  const r = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: key, client_secret: secret }).toString(),
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok || !data?.access_token) {
    throw new Error(`FedEx refused the keys (${r.status}). Check FEDEX_API_KEY and FEDEX_SECRET_KEY in Vercel.`)
  }
  return data.access_token
}

async function askFedex(numbers: string[], key: string, secret: string): Promise<TrackResult[]> {
  const base = process.env.FEDEX_API_BASE || 'https://apis.fedex.com'
  const token = await fedexToken(base, key, secret)
  const r = await fetch(`${base}/track/v1/trackingnumbers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-locale': 'en_US' },
    body: JSON.stringify({
      includeDetailedScans: true,
      trackingInfo: numbers.map(n => ({ trackingNumberInfo: { trackingNumber: n } })),
    }),
  })
  const data = await r.json().catch(() => null)
  if (!r.ok) throw new Error(data?.errors?.[0]?.message || `FedEx tracking failed (${r.status})`)
  return parseTrackReply(data)
}

// ─── Mailbox import: server-side Firestore writes with the service account ────

const b64url = (data: ArrayBuffer | string) => {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function serviceToken(account: { client_email: string; private_key: string }): Promise<string> {
  const der = Uint8Array.from(atob(account.private_key.replace(/-----[^-]+-----|\s/g, '')), c => c.charCodeAt(0))
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'])
  const now = Math.floor(Date.now() / 1000)
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({
    iss: account.client_email, scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 600,
  }))}`
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned))
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${b64url(signature)}` }).toString(),
  })
  const data = await r.json().catch(() => ({}))
  if (!data?.access_token) throw new Error('The database sign-in failed. Check FIREBASE_SERVICE_ACCOUNT_JSON.')
  return data.access_token
}

function firestoreValue(v: unknown): Obj {
  if (v === null || v === undefined) return { nullValue: null }
  if (typeof v === 'string') return { stringValue: v }
  if (typeof v === 'boolean') return { booleanValue: v }
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }
  if (Array.isArray(v)) return { arrayValue: { values: v.map(firestoreValue) } }
  return { mapValue: { fields: firestoreFields(v as Obj) } }
}
const firestoreFields = (o: Obj) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, firestoreValue(v)]))

/** A number in a mail is only a shipment of ours if FedEx knows it and it doesn't run between two other countries. */
export function isOurShipment(r: TrackResult): boolean {
  if (r.error || !r.status) return false
  // The country is the last part; "IN" earlier in an address would be Indiana.
  const inIndia = (place: string) => ['India', 'IN'].includes(place.split(', ').pop() ?? '')
  return !r.origin || !r.destination || inIndia(r.origin) || inIndia(r.destination)
}

async function importFromMailbox(numbers: string[], key: string, secret: string) {
  const account = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || 'null')
  if (!account) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON not configured')
  const auth = { Authorization: `Bearer ${await serviceToken(account)}` }
  const docs = `https://firestore.googleapis.com/v1/projects/${account.project_id}/databases/(default)/documents/fedexShipments`

  const added: string[] = []
  const existing: string[] = []
  const missing: string[] = []
  // All at once, not one by one: the mailbox script runs in the US, the database is far
  // from there, and an edge function is cut off after about 25 seconds.
  await Promise.all(numbers.map(async n => {
    const r = await fetch(`${docs}/${n}`, { headers: auth })
    if (r.ok) existing.push(n)
    else if (r.status === 404) missing.push(n)
    else throw new Error(`Could not read the database (${r.status})`)
  }))
  const results = missing.length ? await askFedex(missing, key, secret) : []
  await Promise.all(missing.map(async n => {
    const t = results.find(x => x.trackingNumber === n && isOurShipment(x))
    if (!t) return
    const now = Date.now()
    // createDocument never overwrites: a row someone added meanwhile is left alone.
    const r = await fetch(`${docs}?documentId=${n}`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: firestoreFields({
        trackingNumber: n, supplier: '', product: '', invoiceNumber: '', boeNumber: '',
        bcd: null, sws: null, igst: null, otherCharges: null, dutyTotal: null, notes: '',
        documents: [], createdBy: 'mailbox', createdByName: 'Added from email', createdAtMs: now,
        tracking: { ...t, fetchedAt: now }, trackingError: '',
      }) }),
    })
    if (r.ok) added.push(n)
    else if (r.status === 409) existing.push(n)
    else throw new Error(`Could not save to the database (${r.status})`)
  }))
  return { added, existing, skipped: numbers.filter(n => !added.includes(n) && !existing.includes(n)) }
}

export default async function handler(req: Request) {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405)

  let body: Obj
  try { body = await req.json() } catch { return json({ error: 'bad request body' }, 400) }

  const inboxSecret = req.headers.get('x-inbox-secret')
  const idToken = String(body?.idToken ?? '')
  if (inboxSecret !== null) {
    const expected = process.env.FEDEX_INBOX_SECRET
    if (!expected) return json({ error: 'FEDEX_INBOX_SECRET is not set on the server' }, 501)
    if (inboxSecret !== expected) return json({ error: 'wrong secret' }, 403)
  } else if (!idToken) return json({ error: 'not signed in' }, 401)

  const numbers: string[] = Array.isArray(body?.trackingNumbers) ? body.trackingNumbers.map(String) : []
  if (numbers.length === 0 || numbers.length > 30 || !numbers.every(n => /^\d{10,34}$/.test(n))) {
    return json({ error: 'Send 1 to 30 tracking numbers (digits only).' }, 400)
  }

  try {
    if (inboxSecret === null && !(await canUseShipments(idToken))) return json({ error: 'You do not have access to shipments.' }, 403)

    const key = process.env.FEDEX_API_KEY
    const secret = process.env.FEDEX_SECRET_KEY
    if (!key || !secret) return json({ error: 'fedex-not-configured' }, 501)

    if (inboxSecret !== null) return json(await importFromMailbox([...new Set(numbers)], key, secret))
    return json({ results: await askFedex(numbers, key, secret) })
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : 'FedEx request failed' }, 502)
  }
}
