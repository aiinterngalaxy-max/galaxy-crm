import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { approvalBlockers, deliveryPhase, extraBase, istDateKey, quoteLines, reconcileWithQuote, type ProjectDelivery } from '../deliveryTimeline'

// 2026-12-07 is a Monday.
const monday: ProjectDelivery = {
  id: 'd1', date: '2026-12-07', note: '', status: 'scheduled',
  items: [{ id: 'a', label: 'Door Lock', qty: 1, checked: true }],
  challanUrl: 'https://example.com/c.jpg',
}

describe('delivery timeline rules', () => {
  it('uses the India calendar day', () => {
    expect(istDateKey(new Date('2026-12-06T19:00:00Z'))).toBe('2026-12-07')
  })

  it('flags Saturday and Sunday before a Monday delivery', () => {
    expect(deliveryPhase(monday, '2026-12-04')).toBe('upcoming')
    expect(deliveryPhase(monday, '2026-12-05')).toBe('send_soon')
    expect(deliveryPhase(monday, '2026-12-06')).toBe('send_soon')
    expect(deliveryPhase(monday, '2026-12-07')).toBe('today')
    expect(deliveryPhase(monday, '2026-12-08')).toBe('overdue')
  })

  it('approves only on or after the day, with every product ticked and a challan', () => {
    expect(approvalBlockers(monday, '2026-12-07')).toEqual([])
    expect(approvalBlockers(monday, '2026-12-06')).toHaveLength(1)
    expect(approvalBlockers({ ...monday, challanUrl: undefined }, '2026-12-07')).toEqual(['Challan photo not uploaded'])
    expect(approvalBlockers({ ...monday, items: [{ ...monday.items[0], checked: false }] }, '2026-12-07')).toEqual(['1 product not ticked'])
  })
})

describe('timeline against the quotation', () => {
  const lines = (...rows: [string, number][]) => quoteLines(rows.map(([label, quantity]) => ({ label, quantity })))
  const withExtra = (label: string, qty: number, quoteBase: number): ProjectDelivery[] =>
    [{ ...monday, items: [{ id: 'x', label, qty, checked: true, source: 'extra', quoteBase }] }]

  it('adds up one product listed in several rooms', () => {
    expect(lines(['Door Lock', 1], ['door locks', 2])).toMatchObject([{ label: 'Door Lock', qty: 3 }])
  })

  it('leaves out tax and payment rows and tidies line breaks', () => {
    expect(lines(['Add: GST @18%', 0.18], ['Received in Galaxy llp 13-07-2026', 9900], ['GF-4M-4S\n-socket', 1]))
      .toMatchObject([{ label: 'GF-4M-4S -socket', qty: 1 }])
  })

  it('keeps an extra flagged until the quotation has it, then keeps the tick', () => {
    const list = withExtra('Video Door Phone', 1, 0)
    expect(reconcileWithQuote(list, lines(['Door Lock', 1])).list).toBe(list)
    const after = reconcileWithQuote(list, lines(['video door-phone', 1]))
    expect(after.added).toEqual(['Video Door Phone'])
    expect(after.list[0].items).toEqual([{ id: 'x', label: 'Video Door Phone', qty: 1, checked: true, source: 'quotation' }])
  })

  it('needs the quantity to go up when more of a quoted product is asked for', () => {
    const base = extraBase([], lines(['Door Lock', 2]), 'Door Lock')
    expect(base).toBe(2)
    expect(reconcileWithQuote(withExtra('Door Lock', 1, base), lines(['Door Lock', 2])).added).toEqual([])
    expect(reconcileWithQuote(withExtra('Door Lock', 1, base), lines(['Door Lock', 3])).added).toEqual(['Door Lock'])
  })

  it('counts extras already waiting, so one new unit does not clear two requests', () => {
    expect(extraBase(withExtra('Door Lock', 1, 0), [], 'Door Lock')).toBe(1)
  })

  it('classifies products saved before this change', () => {
    const old: ProjectDelivery[] = [{ ...monday, items: [
      { id: '1', label: 'Door Lock', qty: 1, checked: false },
      { id: '2', label: 'Curtains', qty: 1, checked: false },
    ] }]
    expect(reconcileWithQuote(old, lines(['Door Lock', 1])).list[0].items.map(i => i.source)).toEqual(['quotation', 'extra'])
  })
})

// The reminder job, run against an in-memory stand-in for Firestore.
const store = vi.hoisted(() => ({ notes: new Map<string, any>(), pushes: [] as { endpoint: string; payload: any }[] }))

vi.mock('firebase-admin/app', () => ({ initializeApp: () => ({}), getApps: () => [], cert: () => ({}) }))
vi.mock('web-push', () => ({
  default: {
    setVapidDetails: () => {},
    sendNotification: async (s: { endpoint: string }, p: string) => { store.pushes.push({ endpoint: s.endpoint, payload: JSON.parse(p) }) },
  },
}))
vi.mock('firebase-admin/firestore', () => {
  const snap = (rows: [string, any][]) => ({ docs: rows.map(([id, d]) => ({ id, data: () => d, ref: { delete: async () => {} } })) })
  const data: Record<string, [string, any][]> = {
    projects: [['p1', { title: 'Sharma Residence', assignedPM: 'pm1', deliveries: [
      { id: 'd1', date: '2026-12-07', status: 'scheduled', items: [{ label: 'Door Lock', qty: 2 }] },
      { id: 'far', date: '2026-12-20', status: 'scheduled', items: [] },
      { id: 'done', date: '2026-12-05', status: 'approved', items: [] },
    ] }]],
    users: [['boss', {}]],
    pushSubscriptions: [['s1', { uid: 'boss', endpoint: 'boss-phone' }], ['s2', { uid: 'stranger', endpoint: 'other-phone' }]],
  }
  const collection = (name: string) => ({
    where() { return this },
    get: async () => snap(data[name] || []),
    doc: (id: string) => ({ create: async (v: any) => {
      if (store.notes.has(id)) throw Object.assign(new Error('exists'), { code: 6 })
      store.notes.set(id, v)
    } }),
  })
  return { getFirestore: () => ({ collection }), FieldValue: { serverTimestamp: () => 'now' }, Timestamp: {} }
})

describe('delivery reminder job', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    store.notes.clear()
    store.pushes.length = 0
    vi.stubEnv('CRON_SECRET', 's')
    vi.stubEnv('FIREBASE_SERVICE_ACCOUNT_JSON', '{}')
    vi.stubEnv('VAPID_PUBLIC_KEY', 'a')
    vi.stubEnv('VAPID_PRIVATE_KEY', 'b')
    vi.stubEnv('VAPID_SUBJECT', 'mailto:x@example.com')
  })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

  async function run(at: string, auth = 'Bearer s') {
    vi.setSystemTime(new Date(at))
    const path = '../../../api/vapi/[action]'
    const { default: handler } = await import(/* @vite-ignore */ path)
    const out: { code: number; body: any } = { code: 0, body: null }
    const res = { status(c: number) { out.code = c; return this }, json(b: any) { out.body = b; return this } }
    await handler({ query: { action: 'delivery-reminders' }, headers: { authorization: auth } }, res)
    return out
  }

  it('reminds managers and the PM on Saturday and Sunday, once per day', async () => {
    const saturday = await run('2026-12-05T03:30:00Z')
    expect(saturday.body).toMatchObject({ due: 1, notified: 2, sent: 1 })
    expect([...store.notes.values()].map(n => n.recipientId).sort()).toEqual(['boss', 'pm1'])
    expect(store.pushes[0]).toMatchObject({ endpoint: 'boss-phone', payload: { url: '/projects/p1' } })
    expect(store.pushes[0].payload.title).toContain('Monday')

    expect((await run('2026-12-05T10:00:00Z')).body).toMatchObject({ notified: 0, sent: 0 })
    expect((await run('2026-12-06T03:30:00Z')).body).toMatchObject({ notified: 2 })
  })

  it('stays quiet three days out and rejects a wrong secret', async () => {
    expect((await run('2026-12-04T03:30:00Z')).body).toMatchObject({ due: 0 })
    expect((await run('2026-12-05T03:30:00Z', 'Bearer wrong')).code).toBe(401)
  })
})
