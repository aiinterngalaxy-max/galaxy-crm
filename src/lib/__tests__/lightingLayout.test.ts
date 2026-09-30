import { describe, it, expect } from 'vitest'
import {
  classifyRoom, parseSizeFt, roomsFromLabels, layoutFromQuotation, suggestRoom, newRoom, regenerate, planTotals, emptyPlan, STYLE_OPTIONS,
} from '../lightingLayout'
import { mergeRuns } from '../planImport'

describe('classifyRoom', () => {
  it('finds common room names', () => {
    expect(classifyRoom('MASTER BEDROOM')).toBe('bedroom')
    expect(classifyRoom("Kid's Bed Room")).toBe('bedroom')
    expect(classifyRoom('KITCHEN')).toBe('kitchen')
    expect(classifyRoom('LIVING /DINNING AREA')).toBe('living')
    expect(classifyRoom('Walk-in Wardrobe')).toBe('wardrobe')
    expect(classifyRoom('POWDER TOILET')).toBe('bathroom')
    expect(classifyRoom('MANDIR ROOM')).toBe('mandir')
  })
  it('a bathroom attached to a bedroom is a bathroom, not a bedroom', () => {
    expect(classifyRoom('MASTER BEDROOM BATHROOM')).toBe('bathroom')
    expect(classifyRoom('Parents Bathroom')).toBe('bathroom')
  })
  it('ignores text that is not a room', () => {
    expect(classifyRoom('ELECTRICAL LAYOUT')).toBeNull()
    expect(classifyRoom('CILL HT - 3"')).toBeNull()
    expect(classifyRoom('')).toBeNull()
    expect(classifyRoom('x'.repeat(80) + ' bedroom')).toBeNull()
  })
})

describe('parseSizeFt', () => {
  it('reads feet-inches sizes as printed on plans', () => {
    const a = parseSizeFt('13\'-1" X 12\'-7"')!
    expect(a.w).toBeCloseTo(13 + 1 / 12, 2)
    expect(a.h).toBeCloseTo(12 + 7 / 12, 2)
    const b = parseSizeFt('14\'-3"x10\'-6"')!
    expect(Math.round(b.w * b.h)).toBe(150)
    expect(parseSizeFt("11' x 12'")).toEqual({ w: 11, h: 12 })
  })
  it('rejects things that are not room sizes', () => {
    expect(parseSizeFt('ELECTRICAL LAYOUT')).toBeNull()
    expect(parseSizeFt('CILL HT - 3"')).toBeNull()
    expect(parseSizeFt("99' x 99'")).toBeNull() // outside 2..45 ft
  })
})

describe('suggestRoom', () => {
  const base = (type: 'bedroom' | 'bathroom' | 'kitchen' | 'living' | 'balcony', sqft: number) =>
    ({ id: 'x', name: 'r', type, sqft, sizeSource: 'plan' as const })
  it('every style gives a bedroom at least one main light and one fan', () => {
    for (const s of STYLE_OPTIONS) {
      const r = suggestRoom(base('bedroom', 130), s.id)
      expect(r.main).toBeGreaterThanOrEqual(1)
      expect(r.fan).toBeGreaterThanOrEqual(1)
    }
  })
  it('wet rooms always get an exhaust fan whatever the style', () => {
    for (const s of STYLE_OPTIONS) {
      expect(suggestRoom(base('bathroom', 40), s.id).exhaust).toBe(1)
      expect(suggestRoom(base('kitchen', 80), s.id).exhaust).toBe(1)
    }
  })
  it('style changes the count: down-light style is denser than panel style for the same bedroom', () => {
    const dense = suggestRoom(base('bedroom', 150), 'pratish').main
    const lean = suggestRoom(base('bedroom', 150), 'hemant').main
    expect(dense).toBeGreaterThan(lean)
  })
  it('accent lights only exist in styles that use them', () => {
    expect(suggestRoom(base('bedroom', 150), 'pratish').accent).toBe(0)
    expect(suggestRoom(base('bedroom', 150), 'vishal').accent).toBeGreaterThan(0)
  })
  it('a larger living room gets more fans and lights', () => {
    const small = suggestRoom(base('living', 150), 'pratish')
    const big = suggestRoom(base('living', 400), 'pratish')
    expect(big.main).toBeGreaterThan(small.main)
    expect(big.fan).toBeGreaterThanOrEqual(small.fan)
  })
  it('falls back to the default style for an unknown style id', () => {
    expect(() => suggestRoom(base('bedroom', 120), 'nope')).not.toThrow()
  })
})

describe('roomsFromLabels', () => {
  const R = 60
  it('attaches the nearest printed size to a room and marks it as from the plan', () => {
    const rooms = roomsFromLabels([
      { text: 'MASTER BEDROOM', x: 100, y: 100 },
      { text: '14\'-3" x 10\'-6"', x: 100, y: 115 },
      { text: 'KITCHEN', x: 500, y: 400 },
      { text: '11\'-6" X 7\'-6"', x: 505, y: 415 },
    ], R, 'pratish')
    expect(rooms).toHaveLength(2)
    expect(rooms[0].sqft).toBe(150)
    expect(rooms[0].sizeSource).toBe('plan')
    expect(rooms[1].sqft).toBe(86)
  })
  it('does not borrow a size printed far away, and flags the typical size for the user to check', () => {
    const rooms = roomsFromLabels([
      { text: 'BEDROOM', x: 100, y: 100 },
      { text: '20\'-0" x 20\'-0"', x: 900, y: 900 },
    ], R, 'pratish')
    expect(rooms[0].sizeSource).toBe('default')
    expect(rooms[0].sqft).not.toBe(400)
  })
  it('merges a room name split over two text runs at the same place', () => {
    const rooms = roomsFromLabels([
      { text: 'PARENTS', x: 100, y: 100 },
      { text: 'BEDROOM', x: 100, y: 100 },
      { text: 'BEDROOM', x: 105, y: 110 },
    ], R, 'pratish')
    expect(rooms).toHaveLength(1)
  })
  it('two genuinely different bedrooms are both kept', () => {
    const rooms = roomsFromLabels([
      { text: 'BEDROOM 1', x: 100, y: 100 },
      { text: 'BEDROOM 2', x: 600, y: 100 },
    ], R, 'pratish')
    expect(rooms).toHaveLength(2)
  })
  it('returns nothing for a plan with no room text', () => {
    expect(roomsFromLabels([{ text: 'SCALE 1:50', x: 0, y: 0 }], R, 'pratish')).toEqual([])
  })
})

describe('plan editing rules', () => {
  it('regenerate recalculates untouched rooms but never overwrites a room the user edited', () => {
    const a = newRoom('Bed A', 'bedroom', 'pratish', 150)
    const b = { ...newRoom('Bed B', 'bedroom', 'pratish', 150), main: 2, edited: true }
    const plan = { ...emptyPlan('pratish'), rooms: [a, b] }
    const next = regenerate(plan, 'hemant')
    expect(next.style).toBe('hemant')
    expect(next.rooms[0].main).toBe(suggestRoom(a, 'hemant').main)
    expect(next.rooms[1].main).toBe(2)
  })
  it('totals add up across rooms', () => {
    const plan = { ...emptyPlan('pratish'), rooms: [newRoom('A', 'bedroom', 'pratish', 130), newRoom('B', 'bathroom', 'pratish', 40)] }
    const t = planTotals(plan)
    expect(t.main).toBe(plan.rooms[0].main + plan.rooms[1].main)
    expect(t.exhaust).toBe(1)
  })
})

describe('mergeRuns', () => {
  it('joins fragments of one line into one string and keeps other lines apart', () => {
    const runs = mergeRuns([
      { str: '13\'-1"', x: 100, y: 50, w: 30, h: 8, vertical: false },
      { str: ' X ', x: 131, y: 50, w: 8, h: 8, vertical: false },
      { str: '12\'-7"', x: 140, y: 50, w: 30, h: 8, vertical: false },
      { str: 'BEDROOM', x: 100, y: 80, w: 50, h: 8, vertical: false },
    ])
    expect(runs.map(r => r.text)).toEqual(['13\'-1" X 12\'-7"', 'BEDROOM'])
  })
  it('keeps rotated labels as their own runs', () => {
    const runs = mergeRuns([{ str: 'KITCHEN', x: 300, y: 200, w: 60, h: 8, vertical: true }])
    expect(runs).toHaveLength(1)
    expect(runs[0].text).toBe('KITCHEN')
  })
})

describe('false rooms found on real plans', () => {
  it('fixture, furniture and title text is not a room', () => {
    for (const t of ['STORAGE LIGHT', 'MANDIR LIGHT', 'DINING TABLE', 'DRAWING', 'OVERHEAD STORAGE', 'MAIN ENTRY', 'DRESSING MIRROR', 'SPLIT AC', 'TV UNIT', 'KITCHEN COUNTER']) {
      expect(classifyRoom(t), t).toBeNull()
    }
  })
  it('real names that share a word with the exclusions still count', () => {
    expect(classifyRoom('DRAWING ROOM')).toBe('living')
    expect(classifyRoom("Kid's Bed Room")).toBe('bedroom')
    expect(classifyRoom('DINING AREA')).toBe('dining')
    expect(classifyRoom('DRESSING ROOM')).toBe('wardrobe')
  })
  it('a toilet fixture tag "W.C" next to a BATHROOM label does not create a second bathroom', () => {
    const rooms = roomsFromLabels([
      { text: 'BATHROOM', x: 100, y: 100 }, { text: 'W.C', x: 130, y: 120 }, { text: '11"W.C', x: 90, y: 90 },
    ], 60, 'pratish')
    expect(rooms).toHaveLength(1)
  })
  it('a lone W.C with no bathroom label is still kept as a bathroom', () => {
    expect(roomsFromLabels([{ text: 'W.C', x: 100, y: 100 }], 60, 'pratish')).toHaveLength(1)
  })
  it('a bare BEDROOM takes the word printed above it as its name', () => {
    const rooms = roomsFromLabels([{ text: 'PARENTS', x: 100, y: 80 }, { text: 'BEDROOM', x: 102, y: 100 }], 60, 'pratish')
    expect(rooms).toHaveLength(1)
    expect(rooms[0].name).toBe('Parents Bedroom')
  })
  it('the name never carries the printed size', () => {
    const rooms = roomsFromLabels([{ text: 'MASTER BEDROOM 14\'-11" X 10\'-5"', x: 100, y: 100 }], 60, 'pratish')
    expect(rooms[0].name).toBe('Master Bedroom')
    expect(rooms[0].sqft).toBe(Math.round((14 + 11 / 12) * (10 + 5 / 12)))
  })
})

describe('layoutFromQuotation', () => {
  const lines = [
    { room: 'Master Bedroom', category: 'Elysia', label: 'Elysia 6M', quantity: 3 },
    { room: 'Master Bedroom', category: 'Curtain', label: 'Curtain motor', quantity: 2 },
    { room: 'Kitchen', category: 'Elysia', label: 'Elysia 4M', quantity: 1 },
    { room: '', category: 'Other', label: 'no room', quantity: 9 },
  ]
  it('builds rooms from the quotation, borrows plan sizes, uses panel counts as switchboards', () => {
    const floor = [suggestRoom({ id: 'f1', name: 'Master Bedroom', type: 'bedroom', sqft: 200, sizeSource: 'plan' }, 'pratish')]
    const plan = layoutFromQuotation(lines, floor, 'pratish')
    const bed = plan.rooms.find(r => r.name === 'Master Bedroom')!
    expect(bed.sqft).toBe(200)
    expect(bed.sizeSource).toBe('plan')
    expect(bed.switchboards).toBe(3)
    expect(plan.rooms.find(r => r.type === 'kitchen')!.switchboards).toBe(1)
    expect(plan.rooms).toHaveLength(2)
    expect(plan.extras.map(e => [e.label, e.qty])).toEqual([['Curtain (from quotation)', 2]])
  })
  it('keeps floor-plan rooms the quotation does not mention', () => {
    const floor = [suggestRoom({ id: 'f2', name: 'Balcony', type: 'balcony', sqft: 40, sizeSource: 'plan' }, 'pratish')]
    expect(layoutFromQuotation(lines, floor, 'pratish').rooms.some(r => r.name === 'Balcony')).toBe(true)
  })
})
