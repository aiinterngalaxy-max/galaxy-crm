import type { Wizard } from './iconsData'

/** The icon builder cart is kept per project, so one client's panels never show up for another. */

export type CartItem = { id: string; w: Wizard }

/** storage key; without a project (builder opened directly) the old shared key is used */
export const cartKey = (projectId: string) => (projectId ? `icons-cart:${projectId}` : 'icons-cart')
export const clientKey = (projectId: string) => (projectId ? `icons-client:${projectId}` : 'icons-client')

export function loadCart(projectId: string): CartItem[] {
  try { return JSON.parse(localStorage.getItem(cartKey(projectId)) || '[]') } catch { return [] }
}

export function storeCart(projectId: string, items: CartItem[]): void {
  try { localStorage.setItem(cartKey(projectId), JSON.stringify(items)) } catch { /* storage unavailable */ }
}
