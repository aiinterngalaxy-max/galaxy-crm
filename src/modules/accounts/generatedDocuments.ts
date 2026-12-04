import type { AccountDocument } from '../../types'

export function savedDate(d: AccountDocument): Date | null {
  return d.savedAt?.toDate?.() ?? null
}

export function documentTotal(d: AccountDocument): number {
  return (d.extractedData?.items ?? []).reduce((sum, it) => sum + it.quantity * it.unitPrice, 0)
}

/**
 * Search by buyer or invoice number, limit to a saved-date range (both ends
 * inclusive, as yyyy-MM-dd from a date input), newest saved first.
 * `dayKey` turns a date into the same yyyy-MM-dd form in local time.
 */
export function filterGeneratedDocuments(
  docs: AccountDocument[],
  filters: { search: string; from: string; to: string },
  dayKey: (d: Date) => string,
): AccountDocument[] {
  const needle = filters.search.trim().toLowerCase()
  return docs
    .filter(d => {
      if (needle) {
        const haystack = `${d.invoiceNumber ?? ''} ${d.extractedData?.buyerName ?? ''}`.toLowerCase()
        if (!haystack.includes(needle)) return false
      }
      if (filters.from || filters.to) {
        const saved = savedDate(d)
        if (!saved) return false
        const day = dayKey(saved)
        if (filters.from && day < filters.from) return false
        if (filters.to && day > filters.to) return false
      }
      return true
    })
    .sort((a, b) => (savedDate(b)?.getTime() ?? 0) - (savedDate(a)?.getTime() ?? 0))
}
