/**
 * Icon artwork from the Galaxy sheets: "Aluminum" (Elysia aluminium panel) and "Skin" (skin finish) are
 * kept as two separate sets. Files live in public/icons/{elysia,skin}, cut from the sheets by
 * scripts/extract-elysia-icons.py; names follow the number on the sheet.
 * "My Icons" is for the user's own uploads and starts empty.
 */
import { ICON_DATA } from './iconData'

export interface PanelIcon {
  id: string
  name: string
  /** the picture itself as a data URL (white line art on transparent), from public/icons */
  src: string
}

const ELYSIA = ["1", "2", "3", "4", "5", "6", "7", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23", "25", "26", "27", "28", "29", "30", "32", "32b", "33", "34", "35", "36", "38", "39", "40", "41", "42", "43", "44", "45", "46", "47", "48", "50", "52", "54", "55", "56", "57", "58", "59", "60", "61", "62", "63", "64", "65", "66", "67", "68", "69", "70", "71", "72", "73", "74", "75", "76", "77", "78", "79", "80", "81", "82", "83", "84", "85", "86", "87", "88", "89", "90", "91", "92", "93", "94", "95", "96", "97", "98", "99", "100", "101", "102", "103", "104", "105", "106", "107", "108", "109", "110", "111"]
const SKIN = ["1", "2", "02(2)", "2b", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "18b", "19", "20", "21", "22", "23", "24", "25", "26", "27", "28", "29", "30", "31", "32", "33", "34", "34.2", "35", "36", "37", "38", "39", "40", "41", "41b", "42", "43", "44", "45", "46", "47", "48", "49", "50",
  // sheet part 2 (special CDRs) and part 3 (new designs, Aug 25)
  "101", "118", "104", "127", "135", "136", "137", "159", "171", "180", "183",
  "202", "203", "204", "205", "206", "208", "209", "210", "211", "212", "214", "215", "216", "218", "219", "220"]

// Touch Panel Glass set: numbers 1-190 from "Galaxy Panel Vitrum Glass_A series" (scripts/extract-glass-icons.py)
const GLASS = Array.from({ length: 190 }, (_, i) => String(i + 1))

const elysiaIcon = (n: string): PanelIcon => ({ id: 'elysia-' + n, name: 'Aluminum ' + n, src: ICON_DATA['/icons/elysia/e' + n.padStart(3, '0') + '.png'] })
// file names replace "(" and ")" so "02(2)" is stored as s02_2.png
const skinIcon = (n: string): PanelIcon => ({ id: 'skin-' + n, name: 'Skin ' + n, src: ICON_DATA['/icons/skin/s' + n.replace('(', '_').replace(')', '') + '.png'] })

const glassIcon = (n: string): PanelIcon => ({ id: 'glass-' + n, name: 'Glass ' + n, src: ICON_DATA['/icons/glass/g' + n.padStart(3, '0') + '.png'] })

export const ICON_CATEGORIES: Array<{ name: string; icons: PanelIcon[] }> = [
  { name: 'Aluminum', icons: ELYSIA.map(elysiaIcon) },
  { name: 'Skin', icons: SKIN.map(skinIcon) },
  { name: 'Glass', icons: GLASS.map(glassIcon) },
  { name: 'My Icons', icons: [] },
]

export const ALL_ICONS: PanelIcon[] = ICON_CATEGORIES.flatMap(c => c.icons)
export const iconById = (id: string) => ALL_ICONS.find(i => i.id === id)

/** CSV for "Download Icons List". */
export function iconsCsv(): string {
  const rows = ICON_CATEGORIES.flatMap(c => c.icons.map(i => c.name + ',' + i.name.replace(/^\w+ /, '') + ',' + i.name))
  return ['Set,Number,Name', ...rows].join('\n')
}

/** Icon sets that may be used for a panel: Elysia Aluminum -> Aluminum only, Elysia Skin -> Aluminum and Skin, Touch Panel Glass -> Glass only, otherwise every other set. */
export function iconSetsFor(panel: string, material: string): string[] {
  if (panel === 'Elysia' && material === 'Aluminum') return ['Aluminum']
  if (panel === 'Elysia' && material === 'Skin') return ['Aluminum', 'Skin']
  // Touch Panel Glass shows only the Glass icons; Acrylic keeps the other sets
  if (material === 'Glass') return ['Glass']
  return ICON_CATEGORIES.map(c => c.name).filter(n => n !== 'Glass')
}

export const BOTH_SETS = 'Aluminum + Skin'

/** Tabs on the Icons step. Skin opens on both sets together, with each also on its own tab. */
export function iconTabsFor(panel: string, material: string): string[] {
  const sets = iconSetsFor(panel, material)
  return panel === 'Elysia' && material === 'Skin' ? [BOTH_SETS, ...sets] : sets
}

/** The groups of icons a tab shows. */
export function iconGroups(panel: string, material: string, tab: string): Array<{ name: string; icons: PanelIcon[] }> {
  const allowed = iconSetsFor(panel, material)
  return ICON_CATEGORIES.filter(c => allowed.includes(c.name) && (tab === BOTH_SETS || c.name === tab))
}

/** What the well-known icons switch. Other icons have no entry, so their wire-load name is typed by hand. */
const LOAD_NAMES: Record<string, string> = {
  // Elysia
  'elysia-1': 'Power', 'elysia-3': 'Light', 'elysia-4': 'Garden', 'elysia-6': 'Fan', 'elysia-7': 'AC', 'elysia-14': 'Wall Light',
  'elysia-17': 'Coffee', 'elysia-19': 'Sleep', 'elysia-20': 'Sunrise', 'elysia-22': 'Night', 'elysia-28': 'Light', 'elysia-29': 'Cove Light',
  'elysia-32': 'Spot Light', 'elysia-32b': 'Spot Light', 'elysia-35': 'Night', 'elysia-39': 'Light', 'elysia-40': 'Light', 'elysia-41': 'Study',
  'elysia-43': 'Movie', 'elysia-44': 'Chandelier', 'elysia-46': 'Dining', 'elysia-48': 'Night', 'elysia-54': 'AC', 'elysia-56': 'Curtain',
  'elysia-57': 'Curtain', 'elysia-59': 'Gaming', 'elysia-61': 'Music', 'elysia-62': 'Hanging Light', 'elysia-63': 'Cove Light',
  'elysia-64': 'Ceiling Light', 'elysia-65': 'Chandelier', 'elysia-66': 'Movie', 'elysia-68': 'Table Lamp', 'elysia-71': 'AC',
  'elysia-72': 'Curtain', 'elysia-73': 'Curtain', 'elysia-74': 'Night', 'elysia-75': 'Coffee', 'elysia-76': 'Blinds', 'elysia-79': 'Stairs',
  'elysia-81': 'Blind', 'elysia-87': 'Living', 'elysia-88': 'Wall Light', 'elysia-89': 'Fan', 'elysia-90': 'Fan', 'elysia-91': 'Sleep',
  'elysia-96': 'Home', 'elysia-97': 'TV', 'elysia-98': 'Stairs', 'elysia-104': 'Socket', 'elysia-105': 'Spot Light', 'elysia-106': 'Bell',
  'elysia-107': 'Chandelier', 'elysia-109': 'Socket', 'elysia-111': 'Spot Light',
  // Skin
  'skin-02(2)': 'Cove Light', 'skin-1': 'Hanging Light', 'skin-10': 'AC', 'skin-11': 'Curtain', 'skin-12': 'Curtain', 'skin-13': 'Garden',
  'skin-14': 'Coffee', 'skin-15': 'Blinds', 'skin-16': 'Light', 'skin-22': 'Power', 'skin-26': 'Living', 'skin-27': 'Wall Light',
  'skin-28': 'Alarm', 'skin-29': 'Dining', 'skin-2b': 'Cove Light', 'skin-3': 'Ceiling Light', 'skin-30': 'Sleep', 'skin-33': 'Study',
  'skin-34': 'Fan', 'skin-34.2': 'Fan', 'skin-35': 'TV', 'skin-36': 'Stairs', 'skin-45': 'Spot Light', 'skin-46': 'Socket', 'skin-47': 'Bell',
  'skin-48': 'Socket', 'skin-5': 'Movie', 'skin-7': 'Table Lamp', 'skin-9': 'Sunrise',
  'skin-4': 'Chandelier', 'skin-101': 'Light', 'skin-104': 'Chandelier', 'skin-118': 'Fan', 'skin-127': 'Tube Light', 'skin-180': 'Dining',
  'skin-203': 'Spot Light', 'skin-206': 'LED Strip', 'skin-209': 'Chandelier', 'skin-210': 'Dimmer', 'skin-211': 'Temple',
  'skin-215': 'Fireplace', 'skin-216': 'Night', 'skin-218': 'Coffee', 'skin-219': 'Balcony',
  // Glass: only icons whose meaning is clear; the rest stay blank so the name is typed by hand
  'glass-1': 'Light', 'glass-3': 'Floor Lamp', 'glass-4': 'Light', 'glass-5': 'Light', 'glass-6': 'Alarm', 'glass-7': 'Table Lamp', 'glass-8': 'Light', 'glass-9': 'Light', 'glass-10': 'Table Lamp', 'glass-11': 'Tube Light', 'glass-12': 'Candle', 'glass-13': 'Hanging Light', 'glass-14': 'Light', 'glass-15': 'Light', 'glass-16': 'Light', 'glass-17': 'Fan', 'glass-18': 'Fan', 'glass-19': 'Fan', 'glass-20': 'Fan', 'glass-21': 'Wall Light', 'glass-23': 'Light', 'glass-24': 'Exhaust Fan', 'glass-25': 'Exhaust Fan', 'glass-26': 'Exhaust Fan', 'glass-27': 'Exhaust Fan', 'glass-28': 'Wall Light', 'glass-29': 'Chandelier', 'glass-30': 'Wall Light', 'glass-31': 'Light', 'glass-32': 'Light', 'glass-33': 'Light', 'glass-34': 'Socket', 'glass-35': 'Socket', 'glass-36': 'Fridge', 'glass-37': 'Fridge', 'glass-38': 'AC', 'glass-39': 'Socket', 'glass-40': 'Hanging Light', 'glass-41': 'Hanging Light', 'glass-42': 'Ceiling Light', 'glass-43': 'Vacuum', 'glass-45': 'Hanging Light', 'glass-47': 'Table Lamp', 'glass-49': 'Table Lamp', 'glass-50': 'Microwave', 'glass-52': 'Washing Machine', 'glass-53': 'Oven', 'glass-54': 'Dishwasher', 'glass-55': 'Iron', 'glass-59': 'Hair Dryer', 'glass-60': 'TV', 'glass-69': 'AC', 'glass-70': 'Blinds', 'glass-71': 'Aquarium', 'glass-72': 'TV', 'glass-73': 'Door', 'glass-74': 'Washing Machine', 'glass-75': 'Microwave', 'glass-76': 'Curtain', 'glass-77': 'WiFi', 'glass-78': 'Geyser', 'glass-79': 'Toaster', 'glass-80': 'TV', 'glass-81': 'Exhaust Fan', 'glass-82': 'Speaker', 'glass-83': 'Fridge', 'glass-84': 'Radio', 'glass-92': 'Coffee', 'glass-94': 'Fan', 'glass-100': 'Projector', 'glass-101': 'Light', 'glass-102': 'Camera', 'glass-104': 'Chandelier', 'glass-106': 'Blinds', 'glass-107': 'Blinds', 'glass-108': 'Alarm', 'glass-109': 'Alarm', 'glass-120': 'Stairs', 'glass-125': 'Light', 'glass-126': 'Oven', 'glass-127': 'Tube Light', 'glass-130': 'Garden Light', 'glass-133': 'Dimmer', 'glass-134': 'Sunrise', 'glass-136': 'Night', 'glass-137': 'Home', 'glass-140': 'Lock', 'glass-146': 'Door', 'glass-154': 'Gaming', 'glass-155': 'Speaker', 'glass-165': 'Blinds', 'glass-167': 'Gym', 'glass-168': 'Pool', 'glass-189': 'Fireplace',
}
export const loadNameFor = (iconId?: string) => (iconId ? LOAD_NAMES[iconId] ?? '' : '')
