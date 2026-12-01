import { describe, it, expect } from 'vitest'
import { groupByRoom, totals, findProduct, NO_ROOM } from '../roomWiseSheet'

const catalog = [
  { id: '1', partCode: 'EL-2M4G', name: '2M 4 Gang Switch', imageUrl: 'a.png' },
  { id: '2', name: '2M Plate', imageUrl: 'b.png' },
  { id: '3', partCode: 'VT-IR', name: 'IR Blaster', image: 'c.png' },
]

describe('room-wise sheet', () => {
  it('matches by part code, exact name, then longest contained name', () => {
    expect(findProduct('Switch panel', 'EL-2M4G', catalog)?.id).toBe('1')
    expect(findProduct('IR Blaster', '', catalog)?.id).toBe('3')
    expect(findProduct('Elysia 2M 4 Gang Switch Aluminium', '', catalog)?.id).toBe('1')
    expect(findProduct('Smart Lock', '', catalog)).toBeNull()
  })

  it('groups by room in order, merges repeats, skips zero qty, keeps unmatched items', () => {
    const groups = groupByRoom([
      { room: 'Living', label: '2M 4 Gang Switch', quantity: 2 },
      { room: 'Bedroom 1', label: 'IR Blaster', quantity: 1 },
      { room: 'Living', label: 'EL-2M4G', quantity: 1 },
      { room: 'Living', label: 'Smart Lock', quantity: 1 },
      { room: '', label: 'IR Blaster', quantity: 1 },
      { room: 'Living', label: 'IR Blaster', quantity: 0 },
    ], catalog)
    expect(groups.map(g => g.room)).toEqual(['Living', 'Bedroom 1', NO_ROOM])
    expect(groups[0].lines).toEqual([
      { name: '2M 4 Gang Switch', qty: 3, imageUrl: 'a.png' },
      { name: 'Smart Lock', qty: 1, imageUrl: '' },
    ])
    expect(groups[1].lines[0].imageUrl).toBe('c.png')
    expect(totals(groups)).toEqual({ rooms: 3, products: 3, qty: 6 })
  })
})
