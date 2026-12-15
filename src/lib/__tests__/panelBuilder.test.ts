import { describe, it, expect } from 'vitest'
import {
  autoTouches,
  SIZES,
  EMPTY_WIZARD, placeAccessory, removeAccessory, tabsFor, keysFor, isStepValid, clearStep, moduleCount, usedModules, accessorySummary,
} from '../../modules/projects/icons/iconsData'

const sized = { ...EMPTY_WIZARD, size: '6 Module', sizeVariant: '6 Module' }

describe('panel builder', () => {
  it('reads module counts and which accessory tabs fit', () => {
    expect(moduleCount('12 Module')).toBe(12)
    expect(tabsFor('2 Module')).toEqual([2])
    expect(tabsFor('4 Module')).toEqual([2, 4])
    expect(tabsFor('8 Module')).toEqual([2, 4, 6])
  })

  it('counts keys from the accessory name', () => {
    expect(keysFor('2 Switch')).toBe(2)
    expect(keysFor('4 Scene Controller')).toBe(4)
    expect(keysFor('Bell')).toBe(1)
  })

  it('places accessories until the panel is full, and removes them with their icons', () => {
    let w = placeAccessory(sized, 2, '2 Switch').next
    w = placeAccessory(w, 4, '4 Switch').next
    expect(usedModules(w.accessories)).toBe(6)
    const full = placeAccessory(w, 2, 'Bell')
    expect(full.ok).toBe(false)
    const id = w.accessories[0].id
    const withIcon = { ...w, icons: { [`${id}:0`]: 'num-1', 'other:0': 'num-2' } }
    const after = removeAccessory(withIcon, id)
    expect(after.accessories).toHaveLength(1)
    expect(after.icons).toEqual({ 'other:0': 'num-2' })
  })

  it('validates steps and clears a step with what depends on it', () => {
    expect(isStepValid(0, EMPTY_WIZARD)).toBe(false)
    expect(isStepValid(3, sized)).toBe(false)
    expect(isStepValid(4, EMPTY_WIZARD)).toBe(true)
    const w = placeAccessory(sized, 2, '2 Switch').next
    expect(isStepValid(3, w)).toBe(true)
    const cleared = clearStep(2, w)
    expect(cleared.size).toBe('')
    expect(cleared.accessories).toEqual([])
  })

  it('groups the order summary by modular size', () => {
    let w = placeAccessory(sized, 2, '2 Switch').next
    w = placeAccessory(w, 2, 'Bell').next
    expect(accessorySummary(w.accessories)).toEqual([{ group: '2 Modular', items: '2 Switch, Bell' }])
  })
})

describe('built-in sockets', () => {
  it('reads sockets from the size variant and reserves 2 modules each', async () => {
    const { socketsOf } = await import('../../modules/projects/icons/iconsData')
    expect(socketsOf('4 Module')).toEqual([])
    expect(socketsOf('4 Module 1 Socket (6A)')).toEqual(['6A'])
    expect(socketsOf('6 Module 2 Socket (16A+6A)')).toEqual(['16A', '6A'])
    const w = { ...EMPTY_WIZARD, size: '4 Module', sizeVariant: '4 Module 1 Socket (6A)' }
    const a = placeAccessory(w, 2, '2 Switch')
    expect(a.ok).toBe(true)
    expect(placeAccessory(a.next, 2, 'Bell').ok).toBe(false)
  })
})

describe('Elysia panel', () => {
  it('has its own materials and touch sizes', async () => {
    const m = await import('../../modules/projects/icons/iconsData')
    expect(m.PANELS).toEqual(['Touch Panel', 'Elysia'])
    expect(m.materialsFor('Elysia')).toEqual(['Aluminum', 'Skin', 'PC'])
    expect(m.materialsFor('Touch Panel')).toEqual(['Glass', 'Acrylic'])
    expect(m.sizesFor('Elysia').map(s => s.value)).toEqual(['1 Touch', '2 Touch', '3 Touch', '4 Touch', '6 Touch', '8 Touch'])
    expect(m.moduleCount('6 Touch')).toBe(6)
  })

  it('asks colour and technology after material, and socket after size', async () => {
    const m = await import('../../modules/projects/icons/iconsData')
    const flow = (panel: string) => m.stepOrder(panel).map(i => m.stepLabel(i, panel))
    expect(flow('Elysia')).toEqual(['Panel', 'Material', 'Color', 'Technology', 'Size', 'Socket', 'Icons', 'Cart'])
    expect(flow('Touch Panel')).toEqual(['Panel', 'Material', 'Size', 'Icons', 'Color', 'Technology', 'Cart'])
    expect(m.stepAfter(1, 'Elysia')).toBe(5)
    expect(m.stepBefore(2, 'Elysia')).toBe(6)
  })

  it('fills a Touch Panel with touches from its size (two per free module, 12 at most, 10 with a socket)', async () => {
    const m = await import('../../modules/projects/icons/iconsData')
    expect(m.autoTouches('2 Module', '')[0].keys).toBe(4)
    expect(m.autoTouches('6 Module', '6 Module')[0].keys).toBe(12)
    expect(m.autoTouches('4 Module', '4 Module 1 Socket (6A)')[0].keys).toBe(4)
    expect(m.autoTouches('8 Module', '8 Module 1 Socket (6A)')[0].keys).toBe(10)
    expect(m.autoTouches('12 Module', '12 Module 2 Socket H (6A+6A)')[0].keys).toBe(10)
  })

  it('needs a socket answer, and a socket picked when "with"', async () => {
    const m = await import('../../modules/projects/icons/iconsData')
    const w = { ...EMPTY_WIZARD, panel: 'Elysia', size: '4 Touch', accessories: m.elysiaTouches('4 Touch') }
    expect(m.isStepValid(3, w)).toBe(false)
    expect(m.isStepValid(3, { ...w, socket: 'without' })).toBe(true)
    expect(m.isStepValid(3, { ...w, socket: 'with' })).toBe(false)
    const one = m.setSocketQty({ ...w, socket: 'with' }, 'Apple Wire Socket', 2)
    expect(m.isStepValid(3, one)).toBe(true)
    expect(m.socketSummary(one)).toBe('With socket: Apple Wire Socket × 2')
    expect(m.socketSummary({ ...one, panel: 'Touch Panel' })).toBe('')
    expect(m.clearStep(3, one).accessories).toHaveLength(1)
  })
})

describe('Elysia without accessories', () => {
  it('builds its touch keys from the size and drops Wooden from Aluminum', async () => {
    const m = await import('../../modules/projects/icons/iconsData')
    expect(m.elysiaTouches('4 Touch')).toEqual([{ id: 'touch', tab: 4, name: '4 Touch', span: 4, keys: 4 }])
    expect(m.colorsFor('Elysia', 'Aluminum').some(c => c.name === 'Wooden')).toBe(false)
    expect(m.colorsFor('Elysia', 'Skin').some(c => c.name === 'Wooden')).toBe(true)
    expect(m.colorsFor('Touch Panel', 'Glass').map(c => c.name)).toEqual(['Black', 'White', 'Gold', 'Silver', 'Black + White', 'Black + Silver', 'White + Silver'])
  })
})

describe('technology by material', () => {
  it('Elysia Aluminum is Zigbee only', async () => {
    const m = await import('../../modules/projects/icons/iconsData')
    expect(m.technologiesFor('Elysia', 'Aluminum')).toEqual(['Zigbee'])
    expect(m.technologiesFor('Elysia', 'Skin')).toEqual(['Remote Based', 'WiFi', 'Zigbee'])
    expect(m.technologiesFor('Touch Panel', 'Glass')).toEqual(['WiFi', 'Zigbee'])
    expect(m.technologiesFor('Touch Panel', 'Acrylic')).toEqual(['Remote Based', 'Tuya', 'Zigbee'])
  })
})

describe('Elysia touch grid', () => {
  it('lays touches out as 1, 2, 3 in a row, 4 as 2x2, 6 as 3x2, 8 as 4x2', async () => {
    const { elysiaGrid } = await import('../../modules/projects/icons/iconsData')
    expect([1, 2, 3, 4, 6, 8].map(n => elysiaGrid(n))).toEqual([[1, 1], [2, 1], [3, 1], [2, 2], [3, 2], [4, 2]])
  })
})

describe('Elysia slabs', () => {
  it('4 Touch is one slab and 8 Touch is two', async () => {
    const { elysiaSlabs, ELYSIA_SIZES } = await import('../../modules/projects/icons/iconsData')
    expect([1, 2, 3, 4, 6, 8].map(elysiaSlabs)).toEqual([0, 0, 0, 1, 0, 2])
    expect(ELYSIA_SIZES.find(s => s.value === '8 Touch')?.layout).toEqual([1, 2])
  })
})

describe('Elysia 1-3 Touch', () => {
  it('is its own plate shape', async () => {
    const { elysiaTri } = await import('../../modules/projects/icons/iconsData')
    expect([1, 2, 3, 4, 6, 8].map(elysiaTri)).toEqual([true, true, true, false, false, false])
  })
})

describe('icon set by material', () => {
  it('Aluminum shows only aluminum icons; Skin shows aluminum and skin', async () => {
    const { iconTabsFor, iconGroups, BOTH_SETS } = await import('../../modules/projects/icons/iconLibrary')
    const shown = (material: string, tab: string) => iconGroups('Elysia', material, tab).flatMap(g => g.icons.map(i => i.id.split('-')[0]))
    expect(iconTabsFor('Elysia', 'Aluminum')).toEqual(['Aluminum'])
    expect(shown('Aluminum', 'Aluminum')).toHaveLength(105)
    expect(shown('Aluminum', 'Skin')).toEqual([])
    expect(shown('Aluminum', BOTH_SETS)).not.toContain('skin')
    expect(iconTabsFor('Elysia', 'Skin')).toEqual([BOTH_SETS, 'Aluminum', 'Skin'])
    expect(shown('Skin', BOTH_SETS)).toHaveLength(105 + 82)
    expect(iconTabsFor('Touch Panel', 'Glass')).toEqual(['Glass'])
    expect(iconTabsFor('Touch Panel', 'Acrylic')).not.toContain('Glass')
    expect(iconTabsFor('Touch Panel', 'Acrylic')).toContain('Skin')
    expect(iconTabsFor('Elysia', 'Skin')).not.toContain('Glass')
  })
})

describe('cart by room', () => {
  it('keeps a room together whatever order panels were added, blank rooms last', async () => {
    const { groupBy } = await import('../../modules/projects/icons/iconChartPdf')
    const added = ['Bedroom', '', 'Master Bedroom', 'bedroom ', 'Living', 'Master  Bedroom', 'Bedroom']
    expect(groupBy(added.map((room, i) => ({ room, i })), x => x.room).map(g => [g.area, g.items.map(x => x.i)]))
      .toEqual([['Bedroom', [0, 3, 6]], ['Master Bedroom', [2, 5]], ['Living', [4]], ['Unassigned', [1]]])
  })
})

describe('icon chart', () => {
  it('groups panels by room, blank rooms under Unassigned', async () => {
    const { groupByArea, chartCols, panelLabel } = await import('../../modules/projects/icons/iconChartPdf')
    const a = { ...EMPTY_WIZARD, area: 'Ground Pooja' }, b = { ...EMPTY_WIZARD, area: ' ground pooja ' }, c = { ...EMPTY_WIZARD }
    expect(groupByArea([a, b, c]).map(g => [g.area, g.items.length])).toEqual([['Ground Pooja', 2], ['Unassigned', 1]])
    expect([1, 2, 3, 4, 6, 8].map(chartCols)).toEqual([1, 2, 2, 2, 3, 4])
    expect(panelLabel({ ...EMPTY_WIZARD, panel: 'Elysia', size: '4 Touch' })).toBe('4T')
  })
})

describe('icon chart from the SO', () => {
  it('reads panels and wire loads from a room\'s products', async () => {
    const { parsePanel, loadOf, derivePanels, panelToWizard } = await import('../../modules/projects/icons/iconChartFromSo')
    expect(parsePanel('4T-GREY-ALUMINIUM')).toEqual({ touches: 4, material: 'Aluminum', color: 'Grey' })
    expect(parsePanel('6T - WHITE - SKIN')).toEqual({ touches: 6, material: 'Skin', color: 'White' })
    expect(parsePanel('32A - 1 KEY SWITCH FOR AC')).toBeNull()
    expect(loadOf('COB 12W Spot')).toBe('COB')
    expect(loadOf('Chandelier Gold')).toBe('CHANDELIER')
    const rooms = [
      { room: 'Gr. Pooja', lines: [
        { name: '4T-WHITE-SKIN', qty: 1, imageUrl: '' }, { name: 'Wall Light', qty: 2, imageUrl: '' },
        { name: 'Cove Strip', qty: 5, imageUrl: '' }, { name: 'Chandelier', qty: 1, imageUrl: '' }, { name: 'COB Light', qty: 4, imageUrl: '' },
      ] },
      { room: 'Kitchen', lines: [{ name: 'Wall Light', qty: 1, imageUrl: '' }] },
    ]
    const panels = derivePanels(rooms)
    expect(panels).toHaveLength(1)
    expect(panels[0].loads).toEqual(['WALL', 'COVE', 'CHANDELIER', 'COB'])
    const w = panelToWizard(panels[0])
    expect(w.area).toBe('Gr. Pooja')
    expect(w.icons['touch:0']).toBe('skin-27')
    expect(w.icons['touch:2']).toBeUndefined() // Skin set has no chandelier icon; the label still prints
    expect(w.loads?.['touch:2']).toBe('CHANDELIER')
  })

  it('2 Module offers the plain 2 Module first, then the eight products, each with its own key count', () => {
    expect(SIZES.find(s => s.value === '2 Module')).toBeTruthy()
    expect(SIZES.find(s => s.value === '2 Module')?.variants).toHaveLength(9)
    expect(SIZES.find(s => s.value === '2 Module')?.variants[0]).toBe('2 Module')
    expect(autoTouches('2 Module', '2M 3 GANG')[0].keys).toBe(3)
    expect(autoTouches('2 Module', '2M 2 GANG + 1 FAN')[0].keys).toBe(2)
    expect(autoTouches('2 Module', '2M SOCKET')[0].keys).toBe(1)
  })

  it('4 Module offers the five products with their own key counts and no auto socket', () => {
    const v = SIZES.find(s => s.value === '4 Module')!.variants
    expect(v).toEqual(expect.arrayContaining(['4M 2 GANG + 1 FAN + SOCKET', '4M 2 GANG + 1 FAN + USB + C TYPE', '4M 4 GANG + SOCKET', '4M 4 GANG + USB + C TYPE', '4M 4 GANG + 2 FAN']))
    expect(autoTouches('4 Module', '4M 2 GANG + 1 FAN + SOCKET')[0].keys).toBe(2)
    expect(autoTouches('4 Module', '4M 4 GANG + 2 FAN')[0].keys).toBe(4)
    expect(autoTouches('4 Module', '4M 4 GANG + SOCKET')[0].keys).toBe(4)
    expect(autoTouches('4 Module', '4M 6 GANG + 1 FAN')[0].keys).toBe(6)
    expect(autoTouches('4 Module', '4M 8 GANG')[0].keys).toBe(8)
  })

  it('Glass icons fill in a wire-load name only when the meaning is clear', async () => {
    const { loadNameFor } = await import('../../modules/projects/icons/iconLibrary')
    expect(loadNameFor('glass-17')).toBe('Fan')
    expect(loadNameFor('glass-38')).toBe('AC')
    expect(loadNameFor('glass-61')).toBe('') // unclear icon: left blank to type by hand
    expect(loadNameFor('glass-85')).toBe('')
  })

  it('6 Module and 8 Module list the sheet products; "6M / 8M" ones are in both', () => {
    const v = (n: string) => SIZES.find(s => s.value === n)!.variants
    expect(v('6 Module')).toEqual(expect.arrayContaining(['6M 12 GANG', '6M 1HP + 11 GANG', '6M 9 GANG + 1 FAN', '6M 1HP + 9 GANG + 1 FAN', '6M 9 GANG + 1 DIMM', '6M 6 GANG + 1 DIMM + 1 FAN', '6M 8 GANG + 1 DIMM + 1 FAN', '6M 10 GANG']))
    expect(v('8 Module')).toEqual(expect.arrayContaining(['8M 1HP + 11 GANG', '8M 1HP + 9 GANG + 1 FAN', '8M 8 GANG + 1 DIMM + 1 FAN']))
    expect(v('8 Module')).not.toContain('8M 12 GANG')
    const keys = (size: string, variant: string) => autoTouches(size, variant)[0].keys
    expect([keys('6 Module', '6M 12 GANG'), keys('6 Module', '6M 1HP + 11 GANG'), keys('6 Module', '6M 9 GANG + 1 FAN'), keys('6 Module', '6M 1HP + 9 GANG + 1 FAN'),
      keys('6 Module', '6M 9 GANG + 1 DIMM'), keys('6 Module', '6M 6 GANG + 1 DIMM + 1 FAN'), keys('6 Module', '6M 8 GANG + 1 DIMM + 1 FAN'), keys('6 Module', '6M 10 GANG')])
      .toEqual([12, 12, 9, 10, 9, 6, 8, 10])
    expect([keys('8 Module', '8M 1HP + 11 GANG'), keys('8 Module', '8M 1HP + 9 GANG + 1 FAN'), keys('8 Module', '8M 8 GANG + 1 DIMM + 1 FAN')]).toEqual([12, 10, 8])
  })

  it('8 Module lists the three socket products with their own key counts', async () => {
    const { socketsOf } = await import('../../modules/projects/icons/iconsData')
    const v = SIZES.find(s => s.value === '8 Module')!.variants
    expect(v).toEqual(expect.arrayContaining(['8M 10 GANG + SOCKET', '8M 6 GANG + 1 DIMM + 1 FAN + SOCKET', '8M 7 GANG + 1 FAN + SOCKET']))
    expect(autoTouches('8 Module', '8M 10 GANG + SOCKET')[0].keys).toBe(10)
    expect(autoTouches('8 Module', '8M 6 GANG + 1 DIMM + 1 FAN + SOCKET')[0].keys).toBe(6)
    expect(autoTouches('8 Module', '8M 7 GANG + 1 FAN + SOCKET')[0].keys).toBe(7)
    expect(socketsOf('8M 10 GANG + SOCKET')).toEqual([]) // the socket is part of the plate, not a separate one
  })

  it('12 Module lists the seven socket products with their own key counts', () => {
    const v = SIZES.find(s => s.value === '12 Module')!.variants
    const want: Record<string, number> = {
      '12M 10 GANG + 2 SOCKET': 10, '12M 11 GANG + 1 FAN + 2 SOCKET': 11, '12M 14 GANG + 2 SOCKET': 14, '12M 7 GANG + 1 FAN + 2 SOCKET': 7,
      '12M 8 GANG + 1 CURTAIN + 2 SOCKET': 8, '12M 12 GANG + 1 CURTAIN + 2 SOCKET': 12, '12M 4 GANG + 2 FAN + 2 SOCKET': 4,
    }
    for (const [name, keys] of Object.entries(want)) {
      expect(v).toContain(name)
      expect(autoTouches('12 Module', name)[0].keys).toBe(keys)
    }
    expect(v).toContain('12 Module 2 Socket H (6A+6A)') // the old options stay
  })
})

describe('Touch Panel socket type', () => {
  it('says Apple socket in the summary only for an Apple socket on a socket panel', async () => {
    const m = await import('../../modules/projects/icons/iconsData')
    const base = { ...m.EMPTY_WIZARD, panel: 'Touch Panel', sizeVariant: '8 Module 1 Socket (16A)' }
    expect(m.socketSummary({ ...base, socketType: 'apple' })).toBe('Apple socket')
    expect(m.socketSummary({ ...base, socketType: 'universal' })).toBe('')
    expect(m.socketSummary({ ...base, sizeVariant: '8 Module', socketType: 'apple' })).toBe('Apple socket')
    expect(m.socketSummary({ ...base, sizeVariant: '8 Module', socketType: 'universal' })).toBe('Universal socket')
    expect(m.socketSummary({ ...base, sizeVariant: '8 Module', socketType: 'none' })).toBe('')
  })
})

describe('2 GANG / 8 GANG + SOCKET products', () => {
  it('adds 2M 2 GANG, 4M 2 GANG + SOCKET and 6M 8 GANG + SOCKET with the right touches', async () => {
    const m = await import('../../modules/projects/icons/iconsData')
    const v = (s: string) => m.SIZES.find(x => x.value === s)!.variants
    expect(v('2 Module')).toContain('2M 2 GANG')
    expect(v('4 Module')).toContain('4M 2 GANG + SOCKET')
    expect(v('6 Module')).toContain('6M 8 GANG + SOCKET')
    expect(m.autoTouches('2 Module', '2M 2 GANG')[0].keys).toBe(2)
    expect(m.autoTouches('4 Module', '4M 2 GANG + SOCKET')[0].keys).toBe(2)
    expect(m.autoTouches('6 Module', '6M 8 GANG + SOCKET')[0].keys).toBe(8)
    expect(m.rightOf4M('4M 2 GANG + SOCKET')).toBe('socket')
  })
})
