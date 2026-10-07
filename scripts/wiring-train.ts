/**
 * Record a client in the harness: the RAW upload (what the CRM reads from the two PDFs, nothing hand-fed) plus `truth`,
 * the badge positions a person verified on the layout. `npm test` then scores the CRM's own placement against that truth
 * (mean px error, held to maxMean = the error today + 10%, so it can only get better), and keeps Galaxy's rules.
 *
 *   npx tsx scripts/wiring-train.ts <name> <quotation.pdf> <layout.pdf>
 *
 * The verified positions come from src/lib/__tests__/wiring/handmarked/<name>.json: the hand-marked version of the case
 * (room outlines, dragged badge positions). The same file draws the client's PDF (scripts/wiring-pdf.ts).
 */
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { runCase, type WiringCase } from '../src/lib/__tests__/wiring/harness'
import { applyOverrides } from '../src/lib/wiringMarkup'

const [name, quote, layout] = process.argv.slice(2)
if (!name || !quote || !layout) { console.error('usage: npx tsx scripts/wiring-train.ts <name> <quotation.pdf> <layout.pdf>'); process.exit(1) }
const dir = 'src/lib/__tests__/wiring'
const hand: WiringCase = JSON.parse(fs.readFileSync(`${dir}/handmarked/${name}.json`, 'utf8'))
const h = runCase(hand)
const truth = applyOverrides(h.markers, hand.wiring.pos, hand.frame.w, hand.frame.h)
  .map(m => [m.key.split('|')[0], m.badge, Math.round(m.x), Math.round(m.y)] as [string, string, number, number])

execFileSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/wiring-case.ts', quote, layout, '--name', name, '--out', 'wiring-out'], { stdio: 'ignore' })
const raw: WiringCase = JSON.parse(fs.readFileSync(`${dir}/cases/${name}.json`, 'utf8'))
raw.truth = truth
const r = runCase(raw)
raw.maxMean = Math.ceil((r.score?.mean ?? 0) * 1.1)
if (r.problems.length) raw.maxProblems = r.problems.length; else delete raw.maxProblems
fs.writeFileSync(`${dir}/cases/${name}.json`, JSON.stringify(raw))
console.log(`${name}: ${truth.length} verified badges; the CRM's own placement is ${Math.round(r.score!.mean)} px off on average (max ${r.score!.max}); held to ${raw.maxMean}`)
console.log(r.problems.length ? `RULE BREAKS: ${r.problems.join('; ')}` : 'all placement rules hold')
