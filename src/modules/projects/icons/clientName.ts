/** The icon chart is printed for the client, so a project number (GHA-P-2026-041) is never accepted as a name. */

const CODE = /^GHA-[A-Z]+-\d{4}-\d+$/i

/** first candidate that is a real name, or '' */
export function pickClientName(...candidates: Array<string | null | undefined>): string {
  for (const c of candidates) {
    const t = c?.trim()
    if (t && !CODE.test(t)) return t
  }
  return ''
}
