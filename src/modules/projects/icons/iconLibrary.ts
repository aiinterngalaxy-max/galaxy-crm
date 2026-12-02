import {
  Plug, Usb, Zap, BatteryCharging, Lightbulb, Lamp, Fan, Tv, Wind, Power, Moon, Sun, Bell, Home,
  Music, Lock, Camera, Wifi, Thermometer, Droplets, Flame, Coffee, Clapperboard, type LucideIcon,
} from 'lucide-react'

export interface PanelIcon {
  id: string
  name: string
  /** a line icon, or plain text for the Numbers tab */
  glyph: LucideIcon | string
}

/**
 * Placeholder library: the live site's real icon artwork was not captured, so each category uses
 * generic line icons. "My Icons" is for the user's own uploads and starts empty.
 */
export const ICON_CATEGORIES: Array<{ name: string; icons: PanelIcon[] }> = [
  { name: 'Accessories', icons: [
    { id: 'acc-socket', name: 'Socket', glyph: Plug }, { id: 'acc-usb', name: 'USB', glyph: Usb },
    { id: 'acc-charger', name: 'EV Charger', glyph: BatteryCharging }, { id: 'acc-power', name: 'Power', glyph: Power },
    { id: 'acc-bell', name: 'Bell', glyph: Bell }, { id: 'acc-lock', name: 'Lock', glyph: Lock },
  ] },
  { name: 'Lamp', icons: [
    { id: 'lamp-table', name: 'Table Lamp', glyph: Lamp }, { id: 'lamp-bulb', name: 'Bulb', glyph: Lightbulb },
    { id: 'lamp-night', name: 'Night Lamp', glyph: Moon },
  ] },
  { name: 'Lighting', icons: [
    { id: 'light-bulb', name: 'Light', glyph: Lightbulb }, { id: 'light-day', name: 'Day Light', glyph: Sun },
    { id: 'light-night', name: 'Night Light', glyph: Moon }, { id: 'light-zap', name: 'Switch', glyph: Zap },
  ] },
  { name: 'Fan', icons: [
    { id: 'fan-main', name: 'Fan', glyph: Fan }, { id: 'fan-wind', name: 'Fan Speed', glyph: Wind },
  ] },
  { name: 'Scene', icons: [
    { id: 'scene-home', name: 'Home', glyph: Home }, { id: 'scene-movie', name: 'Movie', glyph: Clapperboard },
    { id: 'scene-music', name: 'Music', glyph: Music }, { id: 'scene-night', name: 'Good Night', glyph: Moon },
  ] },
  { name: 'Appliances', icons: [
    { id: 'app-tv', name: 'TV', glyph: Tv }, { id: 'app-ac', name: 'AC', glyph: Thermometer },
    { id: 'app-geyser', name: 'Geyser', glyph: Droplets }, { id: 'app-heater', name: 'Heater', glyph: Flame },
    { id: 'app-coffee', name: 'Coffee Maker', glyph: Coffee }, { id: 'app-camera', name: 'Camera', glyph: Camera },
    { id: 'app-wifi', name: 'Wi-Fi', glyph: Wifi },
  ] },
  { name: 'Numbers', icons: Array.from({ length: 10 }, (_, i) => ({ id: `num-${i + 1}`, name: String(i + 1), glyph: String(i + 1) })) },
  { name: 'COB Lights', icons: [
    { id: 'cob-1', name: 'COB Light', glyph: Lightbulb }, { id: 'cob-2', name: 'COB Strip', glyph: Zap },
  ] },
  { name: 'BLDC Fan', icons: [
    { id: 'bldc-1', name: 'BLDC Fan', glyph: Fan }, { id: 'bldc-2', name: 'BLDC Speed', glyph: Wind },
  ] },
  { name: 'My Icons', icons: [] },
]

export const ALL_ICONS: PanelIcon[] = ICON_CATEGORIES.flatMap(c => c.icons)
export const iconById = (id: string) => ALL_ICONS.find(i => i.id === id)

/** CSV for "Download Icons List". */
export function iconsCsv(): string {
  const rows = ICON_CATEGORIES.flatMap(c => c.icons.map((i, n) => `${c.name},${n + 1},${i.name}`))
  return ['Category,Number,Name', ...rows].join('\n')
}
