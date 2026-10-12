import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { parseAllocationMatrix, packLayoutFacts, parseDevice, type AllocationMatrix, type LayoutFacts } from '../wiringPlan'
import { wallRectsFromPixels } from '../wiringGeometry'
import { quotedExtras } from '../planImport'
import { runCase, type WiringCase } from './wiring/harness'
import { layoutRoomBoxes } from '../wiringMarkup'
import { page } from './wiring/vishalMatrix'
import vishal from './wiring/vishalLayout.json'

/**
 * Every quotation + layout case runs through the CRM's placement and must keep Galaxy's rules (see wiring/harness.ts).
 * Built-in cases come from the hand-marked Vishal Shah layout, also with its room names taken away (a layout that is not
 * marked room-wise) and as a plain image (no text, walls read from pixels). Real cases: drop the JSON the CRM's
 * "Save as training case" downloads into wiring/cases/.
 */
const CASES_DIR = path.join(__dirname, 'wiring', 'cases')
const facts = vishal as unknown as LayoutFacts
const frame = { w: 1500, h: 1060 }
const matrix = parseAllocationMatrix(page)!
const withPresence: AllocationMatrix = {
  ...matrix,
  rows: [...matrix.rows, { sr: 52, name: 'PRESENCE SENSOR', total: 3, counts: [0, 1, 1, 1] }],
}
// a separate "Toilet" column with 2 presence sensors, on a layout with 2 bathrooms: one sensor in each
const toiletColumn: AllocationMatrix = {
  ...matrix,
  columns: [...matrix.columns, 'Toilet'],
  rows: [...matrix.rows.map(r => ({ ...r, counts: [...r.counts, 0] })), { sr: 13, name: 'Presence Sensor', total: 2, counts: [0, 0, 0, 0, 2] }],
}
const wiring = (m: AllocationMatrix) => ({ fileName: 'q.pdf', matrix: m, curtain: 1, lock: 1, tv: {}, map: {} })
const unlabelled: LayoutFacts = { rooms: [], tvPoints: [], mainEntry: null, walls: facts.walls, frame }

/** the layout drawn as a picture: black walls on white, no text at all */
function asImage(f: LayoutFacts): LayoutFacts {
  const { w, h } = frame
  const px = new Uint8ClampedArray(w * h * 4).fill(255)
  for (const [x0, y0, x1, y1] of f.walls || []) {
    for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(h - 1, Math.ceil(y1)); y++) {
      for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(w - 1, Math.ceil(x1)); x++) { const i = 4 * (y * w + x); px[i] = px[i + 1] = px[i + 2] = 0 }
    }
  }
  return { rooms: [], tvPoints: [], mainEntry: null, walls: wallRectsFromPixels(px, w, h), frame }
}

const builtIn: WiringCase[] = [
  { name: 'vishal: labelled layout', wiring: wiring(matrix), facts: packLayoutFacts(facts), frame },
  { name: 'vishal: no room names', wiring: wiring(matrix), facts: packLayoutFacts(unlabelled), frame },
  { name: 'vishal: image upload (walls from pixels)', wiring: wiring(matrix), facts: packLayoutFacts(asImage(facts)), frame },
  { name: 'vishal + presence sensors: labelled', wiring: wiring(withPresence), facts: packLayoutFacts(facts), frame },
  { name: 'vishal + presence sensors: no room names', wiring: wiring(withPresence), facts: packLayoutFacts(unlabelled), frame },
  { name: 'toilet column with 2 sensors, 2 bathrooms: one in each', wiring: wiring(toiletColumn), facts: packLayoutFacts(facts), frame },
  { name: 'no layout data at all', wiring: wiring(withPresence), facts: { rooms: [], tvPoints: [], mainEntry: null }, frame },
]
const fromDisk: WiringCase[] = fs.existsSync(CASES_DIR)
  ? fs.readdirSync(CASES_DIR).filter(f => f.endsWith('.json')).map(f => ({ ...JSON.parse(fs.readFileSync(path.join(CASES_DIR, f), 'utf8')), name: f }))
  : []

describe('placement cases', () => {
  for (const c of [...builtIn, ...fromDisk]) {
    it(c.name, () => {
      const r = runCase(c)
      // WIRING_REPORT=1 prints what each case placed where, for tuning
      if (process.env.WIRING_REPORT) {
        console.log(`\n== ${c.name}: ${r.markers.length} badges, rooms ${r.facts.rooms.map(x => `${x.name}[${x.type}]`).join(', ')}`)
        for (const room of r.plan.rooms) console.log(`  ${room.column} -> ${room.name}: ${room.devices.map(d => `${d.qty}x${d.device}@${d.slot}`).join('; ')}`)
        if (r.plan.warnings.length) console.log('  warnings:', r.plan.warnings)
        if (r.score) console.log(`  vs truth: mean ${r.score.mean.toFixed(1)} max ${r.score.max}`)
      }
      // a case the engine cannot fully read yet is held at today's rule breaks (maxProblems), never allowed to get worse
      if (c.maxProblems) expect(r.problems.length).toBeLessThanOrEqual(c.maxProblems)
      else expect(r.problems).toEqual([])
      if (r.score) expect(r.score.mean).toBeLessThan(c.maxMean ?? 60)
    })
  }

  it('rooms are found from the walls when the layout names none', () => {
    const r = runCase(builtIn[1])
    expect(r.plan.rooms.every(room => room.layoutRoomId)).toBe(true)
    expect(r.plan.rooms.filter(room => room.type === 'bedroom').map(room => room.layoutRoomId)).toHaveLength(3)
  })

  it('2 sensors and 2 bathrooms: one sensor in each bathroom', () => {
    const r = runCase(builtIn.find(c => c.name.startsWith('toilet column'))!)
    const baths = r.facts.rooms.filter(x => x.type === 'bathroom')
    const sensors = r.markers.filter(m => m.badge === '13')
    expect(sensors).toHaveLength(2)
    const boxes = layoutRoomBoxes(r.facts)!
    const home = sensors.map(m => baths.find(b => { const bb = boxes.get(b.id)!; return m.x + 15 >= bb.x0 && m.x + 15 <= bb.x1 && m.y + 9 >= bb.y0 && m.y + 9 <= bb.y1 })?.id)
    expect(home.every(Boolean)).toBe(true)
    expect(new Set(home).size).toBe(2)
  })

  it('a presence sensor goes into the bathroom of its own bedroom', () => {
    const r = runCase(builtIn[3])
    const bed1 = r.plan.rooms.find(x => x.column === 'Bed 1')!
    expect(bed1.devices.find(d => /presence/i.test(d.device))!.slot).toBe('bath')
    expect(r.plan.rooms.find(x => x.column === 'Living')!.devices.some(d => /presence/i.test(d.device))).toBe(false)
  })
})

describe('lights are never placed (user rule, 2026-10-12)', () => {
  it('a COB driver, fibre-optic light or engine is a light; a switch that controls lights is not', () => {
    for (const n of ['Cob Driver', 'COB LIGHT 3in1', 'Fiber Optic Lights', 'fiber optic engine', 'LED Driver 12W', 'Profile Light']) expect(parseDevice(n).kind, n).toBe('light')
    for (const n of ['2M - 4 TOUCH', '6M 2 LIGHT 1 FAN', 'Light Dimmer', 'Single Socket - USB', 'IR', 'HUB', 'Presence Sensors', 'T1E-TPP01-Z (Built-in Gateway & Alexa) - 4"LCD']) expect(parseDevice(n).kind, n).not.toBe('light')
  })

  it('Rupesh Bende 2BHK: the 12 COB drivers and the fibre-optic light stay out of the layout, only quoted products are placed', () => {
    const c = fromDisk.find(x => x.name === 'rupesh_bende.json')!
    const r = runCase(c)
    expect(r.problems).toEqual([])
    const placed = r.plan.rooms.flatMap(room => room.devices.map(d => d.device)).concat(r.plan.entrance.map(d => d.device))
    expect(placed.some(n => /cob|driver|fib/i.test(n))).toBe(false)
    expect(placed.some(n => /curtain|lock/i.test(n))).toBe(false)
    // only the products with a room cell: 6 panels + 3 IR + 2 hubs + 1 socket = 12 badges (the 2 presence sensors need a bathroom on the layout, this case has none).
    // The T1E LCD panel, Cob Driver and Fiber Optic have no room cell: they stay in the quotation, not on the layout.
    expect(r.markers).toHaveLength(12)
    expect(placed.some(n => /t1e|lcd/i.test(n))).toBe(false)
    expect(r.plan.totals.find(t => /cob driver/i.test(t.name))?.qty).toBe(12)
  })

  it('the Terms & Conditions page never adds a curtain motor or lock to the layout', () => {
    const body = [{ str: 'Galaxy Elysia Automation' }, { str: '2M - 4 TOUCH' }]
    const terms = [{ str: 'Terms & Conditions' }, { str: 'Installation and configuration of Curtain Motors will be carried out by Galaxy Home Automation, if incl. in the quotation.' }]
    expect(quotedExtras([body, terms])).toEqual({ curtain: 0, lock: 0 })
    expect(quotedExtras([[...body, { str: 'Curtain Motor' }, { str: 'Main Door Lock' }], terms])).toEqual({ curtain: 1, lock: 1 })
  })
})

describe('Aaradhya Parkwood 2BHK picture layout (Rupesh Bende)', () => {
  it('Bed 1 and Master bed each get their own bedroom and their own washroom', () => {
    const r = runCase(fromDisk.find(x => x.name === 'rupesh_parkwood_full.json')!)
    const bed1 = r.plan.rooms.find(x => x.column === 'Bed 1')!, master = r.plan.rooms.find(x => x.column === 'Master bed')!
    expect(bed1.layoutRoomId).toBeTruthy()
    expect(master.layoutRoomId).toBeTruthy()
    expect(bed1.layoutRoomId).not.toBe(master.layoutRoomId)
    expect(r.facts.rooms.find(x => x.id === master.layoutRoomId)!.name).toMatch(/master/i)
    const sensors = r.markers.filter(m => m.badge === '12')
    expect(sensors).toHaveLength(2)
    expect(Math.hypot(sensors[0].x - sensors[1].x, sensors[0].y - sensors[1].y)).toBeGreaterThan(100)
  })
})
