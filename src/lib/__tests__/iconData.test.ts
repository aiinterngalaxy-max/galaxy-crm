import { describe, it, expect } from 'vitest'
import { ALL_ICONS } from '../../modules/projects/icons/iconLibrary'

describe('icon artwork', () => {
  it('is built into the page for every icon, so none is downloaded separately', () => {
    expect(ALL_ICONS.filter(i => !i.src.startsWith('data:image/png;base64,')).map(i => i.id)).toEqual([])
  })
})
