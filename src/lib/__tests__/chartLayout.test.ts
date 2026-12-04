import { describe, it, expect } from 'vitest'
import { chartLayout } from '../../modules/projects/icons/iconChartPdf'
import { EMPTY_WIZARD, elysiaTouches } from '../../modules/projects/icons/iconsData'

const panel = (n: number) => ({ ...EMPTY_WIZARD, panel: 'Elysia', size: `${n} Touch`, accessories: elysiaTouches(`${n} Touch`) })

describe('chart layout follows the plate', () => {
  it('3 Touch: two stacked on the left, one tall on the right', () => {
    const [a, b, c] = chartLayout(panel(3))
    expect([a.x, b.x]).toEqual([0, 0])
    expect(c.x).toBeGreaterThan(0)
    expect(c.h).toBe(a.h + b.h)
  })
  it('6 Touch is 3 across and 8 Touch is 2 across, 4 down', () => {
    expect(new Set(chartLayout(panel(6)).map(b => b.x)).size).toBe(3)
    expect(new Set(chartLayout(panel(8)).map(b => b.x)).size).toBe(2)
    expect(new Set(chartLayout(panel(8)).map(b => b.y)).size).toBe(4)
  })
})
