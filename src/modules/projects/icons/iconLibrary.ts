/**
 * Icon artwork from the Galaxy sheets: "Elysia" (aluminium panel) and "Skin" (skin finish) are kept
 * as two separate sets. Files live in public/icons/{elysia,skin}; names follow the number on the sheet.
 * "My Icons" is for the user's own uploads and starts empty.
 */
export interface PanelIcon {
  id: string
  name: string
  /** image path under /icons (white line art on transparent) */
  src: string
}

const ELYSIA = ["1", "2", "3", "4", "5", "6", "7", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23", "25", "26", "27", "28", "29", "30", "32", "32b", "33", "34", "35", "36", "38", "39", "40", "41", "42", "43", "44", "45", "46", "47", "48", "50", "52", "54", "55", "56", "57", "58", "59", "60", "61", "62", "63", "64", "65", "66", "67", "68", "69", "70", "71", "72", "73", "74", "75", "76", "77", "78", "79", "80", "81", "82", "83", "84", "85", "86", "87", "88", "89", "90", "91", "92", "93", "94", "95", "96", "97", "98", "99", "100", "101", "102", "103", "104", "105", "106", "107", "108", "109", "110", "111"]
const SKIN = ["1", "2", "02(2)", "2b", "3", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "18b", "19", "20", "21", "22", "23", "24", "25", "26", "27", "28", "29", "30", "31", "32", "33", "34", "34.2", "35", "36", "37", "38", "39", "40", "41", "41b", "42", "43", "44", "45", "46", "47", "48", "49", "50"]

const elysiaIcon = (n: string): PanelIcon => ({ id: 'elysia-' + n, name: 'Elysia ' + n, src: '/icons/elysia/e' + n.padStart(3, '0') + '.png' })
// file names replace "(" and ")" so "02(2)" is stored as s02_2.png
const skinIcon = (n: string): PanelIcon => ({ id: 'skin-' + n, name: 'Skin ' + n, src: '/icons/skin/s' + n.replace('(', '_').replace(')', '') + '.png' })

export const ICON_CATEGORIES: Array<{ name: string; icons: PanelIcon[] }> = [
  { name: 'Elysia', icons: ELYSIA.map(elysiaIcon) },
  { name: 'Skin', icons: SKIN.map(skinIcon) },
  { name: 'My Icons', icons: [] },
]

export const ALL_ICONS: PanelIcon[] = ICON_CATEGORIES.flatMap(c => c.icons)
export const iconById = (id: string) => ALL_ICONS.find(i => i.id === id)

/** CSV for "Download Icons List". */
export function iconsCsv(): string {
  const rows = ICON_CATEGORIES.flatMap(c => c.icons.map(i => c.name + ',' + i.name.replace(/^\w+ /, '') + ',' + i.name))
  return ['Set,Number,Name', ...rows].join('\n')
}

/** Icon sets that may be used for a panel: Elysia Aluminum -> Elysia icons, Elysia Skin -> Skin icons, otherwise all sets. */
export function iconSetsFor(panel: string, material: string): string[] {
  if (panel === 'Elysia' && material === 'Aluminum') return ['Elysia']
  if (panel === 'Elysia' && material === 'Skin') return ['Skin']
  return ICON_CATEGORIES.map(c => c.name)
}
