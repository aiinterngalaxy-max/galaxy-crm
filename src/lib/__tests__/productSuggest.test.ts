import { describe, it, expect } from 'vitest'
import { filterProducts, mergeProducts, type ProductOption } from '../../modules/accounts/productSuggest'

const stock = (name: string, code?: string): ProductOption => ({ name, code, source: 'stock' })
const catalog = (name: string, code?: string): ProductOption => ({ name, code, source: 'catalog' })

const list = [
  stock('4M Touch Vitrum', 'V4T'), stock('8 TOUCH GREY', 'EL8'), stock('Single Socket USB + C', 'SW1'),
  stock('SMART DOOR LOCK', 'LK1'), stock('LCD 4"', 'LCD4'), stock('Socket Plate 8M'),
]

describe('product suggestions', () => {
  it('finds items from a few letters of any word, in any order', () => {
    expect(filterProducts(list, 'sock usb').map(p => p.name)).toEqual(['Single Socket USB + C'])
    expect(filterProducts(list, 'touch 4m').map(p => p.name)).toEqual(['4M Touch Vitrum'])
    expect(filterProducts(list, 'LOC').map(p => p.name)).toEqual(['SMART DOOR LOCK'])
  })
  it('matches the item code too, and ranks the code or name that starts with the text first', () => {
    expect(filterProducts(list, 'sw1')[0].name).toBe('Single Socket USB + C')
    expect(filterProducts(list, 'soc').map(p => p.name)).toEqual(['Socket Plate 8M', 'Single Socket USB + C'])
  })
  it('ignores punctuation and case, and shows nothing for an empty or unmatched box', () => {
    expect(filterProducts(list, 'lcd 4').map(p => p.name)).toEqual(['LCD 4"'])
    expect(filterProducts(list, '   ')).toEqual([])
    expect(filterProducts(list, 'zzz')).toEqual([])
  })
  it('cuts the list at the limit', () => {
    expect(filterProducts(list, 'o', 2)).toHaveLength(2)
  })
  it('merges the lists, showing an item in both only once, as the stock item', () => {
    const merged = mergeProducts([stock('Smart Door Lock', 'LK1')], [catalog('SMART DOOR LOCK'), catalog('Door lock', 'LK1'), catalog('Presence Sensor', 'GHA-SN-1')])
    expect(merged.map(p => `${p.source}:${p.name}`)).toEqual(['stock:Smart Door Lock', 'catalog:Presence Sensor'])
  })
})
