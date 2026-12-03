import { describe, it, expect, beforeEach, vi } from 'vitest'
import { loadCart, storeCart } from '../../modules/projects/icons/iconCart'
import { EMPTY_WIZARD } from '../../modules/projects/icons/iconsData'

describe('icon cart per project', () => {
  beforeEach(() => {
    const m = new Map<string, string>()
    vi.stubGlobal('localStorage', { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v) } })
  })

  it('keeps one project\'s panels away from another', () => {
    storeCart('p1', [{ id: 'a', w: EMPTY_WIZARD }])
    expect(loadCart('p1')).toHaveLength(1)
    expect(loadCart('p2')).toEqual([])
  })

  it('does not show the old shared cart inside a project', () => {
    storeCart('', [{ id: 'old', w: EMPTY_WIZARD }])
    expect(loadCart('p1')).toEqual([])
  })
})
