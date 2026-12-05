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

    return {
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

export default async function handler(req: Request) {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405)

  let body: Obj
  try { body = await req.json() } catch { return json({ error: 'bad request body' }, 400) }

  const idToken = String(body?.idToken ?? '')
  if (!idToken) return json({ error: 'not signed in' }, 401)

  const numbers: string[] = Array.isArray(body?.trackingNumbers) ? body.trackingNumbers.map(String) : []
  if (numbers.length === 0 || numbers.length > 30 || !numbers.every(n => /^\d{10,34}$/.test(n))) {
    return json({ error: 'Send 1 to 30 tracking numbers (digits only).' }, 400)
  }

  try {
    if (!(await canUseShipments(idToken))) return json({ error: 'You do not have access to shipments.' }, 403)

    const key = process.env.FEDEX_API_KEY
    const secret = process.env.FEDEX_SECRET_KEY
    if (!key || !secret) return json({ error: 'fedex-not-configured' }, 501)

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
    if (!r.ok) {
      return json({ error: data?.errors?.[0]?.message || `FedEx tracking failed (${r.status})` }, 502)
    }
    return json({ results: parseTrackReply(data) })
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : 'FedEx request failed' }, 502)
  }
}
