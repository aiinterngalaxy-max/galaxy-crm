import { describe, it, expect, vi, afterEach } from 'vitest'
import handler, { parseTrackReply } from '../../../api/fedex-track'
import {
  EMPTY_DETAILS, dutyAmount, dutyMismatch, parseTrackingNumbers, readExtraction, trackDate,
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

describe('shipment helpers', () => {
  it('reads pasted tracking numbers', () => {
    expect(parseTrackingNumbers('7712 3456 7890, 771234567890\nhello')).toEqual({ valid: ['771234567890'], invalid: ['hello'] })
  })

  it('never turns unknown duty into zero, and flags totals that do not add up', () => {
    expect(dutyAmount(EMPTY_DETAILS)).toBeNull()
    expect(dutyAmount({ ...EMPTY_DETAILS, bcd: 100, sws: 10 })).toBe(110)
    expect(dutyMismatch({ ...EMPTY_DETAILS, bcd: 100, sws: 10, igst: 200, dutyTotal: 500 })).toBe(true)
  })

  it('drops an amount that is not in the document', () => {
    const { fields, rejected } = readExtraction('duty',
      '{"boeNumber":"B1","bcd":1250.5,"igst":999,"dutyTotal":null}', 'BOE B1 BCD 1,250.50 total')
    expect(fields).toEqual({ boeNumber: 'B1', bcd: 1250.5 })
    expect(rejected).toEqual(['igst'])
  })
})
