/**
 * Fires the daily automatic AI follow-up calls. Triggered by Vercel Cron —
 * see the `crons` entry in vercel.json (currently a single 6:00 PM IST run).
 *
 * Vercel's Hobby plan allows only one cron run per day, so same-day
 * automatic retries for a missed call aren't possible here without
 * upgrading to a paid Vercel plan (which would let this fire a few more
 * times spaced out, skipping anyone already answered — the
 * dailyCallAttempts/dailyCallAnswered bookkeeping below is already built
 * for that). Until then, someone who misses today's call is covered by:
 *  - calling back the Vapi number themselves (it accepts inbound calls), or
 *  - a manual "Call Now" retry from the Employees page.
 *
 * Vercel signs cron requests with a bearer token matching CRON_SECRET (set
 * that env var and Vercel adds the header automatically — no extra setup
 * needed beyond setting the value once).
 */
import type { VercelRequest, VercelResponse } from '@vercel/node'
import { getAdminDb } from '../lib/firebaseAdmin'
import { isVapiConfigured, startVapiCall } from '../lib/vapi'

function todayKey(): string {
  return new Date().toISOString().slice(0, 10) // YYYY-MM-DD
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'unauthorized' })
  }

  if (!isVapiConfigured()) {
    return res.status(200).json({ skipped: true, reason: 'Vapi not configured yet' })
  }

  const db = getAdminDb()
  const today = todayKey()
  const snap = await db.collection('employees').get()

  const results: { employeeId: string; name: string; result: string }[] = []

  for (const doc of snap.docs) {
    const emp = doc.data() as { name?: string; contact?: string; dailyCallDate?: string; dailyCallAttempts?: number; dailyCallAnswered?: boolean }
    const name = emp.name || 'Unknown'
    const phone = (emp.contact || '').trim()

    if (!phone) {
      results.push({ employeeId: doc.id, name, result: 'skipped-no-phone' })
      continue
    }

    // Reset the day's counters the first time we see this employee on a new
    // date, so yesterday's answered/attempt state never leaks into today.
    const isNewDay = emp.dailyCallDate !== today
    const attemptsSoFar = isNewDay ? 0 : (emp.dailyCallAttempts ?? 0)
    const alreadyAnswered = isNewDay ? false : Boolean(emp.dailyCallAnswered)

    if (alreadyAnswered) {
      results.push({ employeeId: doc.id, name, result: 'skipped-already-answered' })
      continue
    }
    if (attemptsSoFar >= 3) {
      results.push({ employeeId: doc.id, name, result: 'skipped-max-attempts' })
      continue
    }

    try {
      await startVapiCall({ employeeId: doc.id, employeeName: name, phoneNumber: phone })
      await doc.ref.set(
        { dailyCallDate: today, dailyCallAttempts: attemptsSoFar + 1 },
        { merge: true },
      )
      results.push({ employeeId: doc.id, name, result: 'call-triggered' })
    } catch (err: any) {
      results.push({ employeeId: doc.id, name, result: `error: ${err?.message || 'unknown'}` })
    }
  }

  return res.status(200).json({ date: today, results })
}
