/**
 * Vercel supports marking an environment variable "Sensitive". A sensitive
 * variable is decrypted only at *runtime*, for serverless functions — the
 * build never sees its value, it sees the literal string `[SENSITIVE]`.
 *
 * That is fine for anything `api/*` reads out of `process.env`, and it is
 * fatal for anything named `VITE_*`: Vite inlines `import.meta.env.VITE_x`
 * as a string literal at build time, so a sensitive `VITE_*` var ships to
 * the browser as the eleven characters `[SENSITIVE]` and nothing else.
 *
 * This is worth guarding rather than documenting, because the failure is
 * silent and misleading: the value is a non-empty string, so every
 * `if (!import.meta.env.VITE_x)` check passes, and the breakage only shows
 * up much later as whatever the consuming library says about the garbage it
 * was handed. Content Studio hit this as libsql's
 * `URL_INVALID: The URL '[SENSITIVE]' is not in a valid format`, rendered
 * under a "your tables aren't set up yet" screen that had nothing to do with
 * the actual problem.
 *
 * Note there is no security value in marking a `VITE_*` var sensitive in the
 * first place — it is compiled into a JS bundle every visitor downloads.
 */
export const SENSITIVE_PLACEHOLDER = '[SENSITIVE]'

/** True if `value` is Vercel's build-time stand-in for a Sensitive variable. */
export function isSensitivePlaceholder(value: string | undefined): boolean {
  return value?.trim() === SENSITIVE_PLACEHOLDER
}

/**
 * Read a `VITE_*` build-time variable, returning undefined for the three
 * ways it can fail to carry a real value: unset, blank, or Vercel's
 * `[SENSITIVE]` placeholder.
 */
export function viteEnv(name: string): string | undefined {
  const raw = (import.meta.env as Record<string, string | undefined>)[name]
  const value = raw?.trim()
  if (!value || isSensitivePlaceholder(value)) return undefined
  return value
}

/**
 * The message to show when a required `VITE_*` var is missing. Deliberately
 * names the Sensitive case separately: "you never set this" and "you set
 * this but marked it Sensitive" need different fixes, and the second one
 * looks like the first from inside the browser.
 */
export function missingEnvMessage(...names: string[]): string {
  const list = names.join(' / ')
  const sensitive = names.filter((n) =>
    isSensitivePlaceholder((import.meta.env as Record<string, string | undefined>)[n]),
  )

  if (sensitive.length) {
    return (
      `${sensitive.join(' / ')} is marked "Sensitive" in Vercel, so this build received the ` +
      `placeholder "${SENSITIVE_PLACEHOLDER}" instead of the real value. VITE_* variables are ` +
      `inlined at build time, so a Sensitive one can never reach the browser. Re-add it as a ` +
      `normal (non-Sensitive) environment variable and redeploy.`
    )
  }
  return `${list} is not set. Add it to .env.local (local) or the Vercel project settings (deployed) and rebuild.`
}
