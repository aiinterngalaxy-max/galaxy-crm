# Tally → CRM sync agent

Copies **sales invoices**, **outstanding bills** and **ledger balances** (Sundry Debtors/Creditors, Bank, Cash) from
Tally Prime into the CRM (Accounts → Tally) every ~15 minutes. Read-only: it only sends Tally "Export" requests, and the CRM page
cannot write anything back.

Only these fields leave Tally — invoices: client, date, invoice no., "Dispatched through" (how it was sent) and dispatch
doc no., and each stock line (product, its description line such as "Rose Gold", quantity, unit) — no amounts,
addresses or tax lines; bills: party, bill no., bill date, due date, pending amount, receivable/payable;
ledgers: name, group, balance, Dr/Cr. Nothing else is read or stored.

## One-time setup

**1. Vercel** → Settings → Environment Variables: add `TALLY_SYNC_SECRET` (any long random string). Redeploy.
(`FIREBASE_SERVICE_ACCOUNT_JSON` is already there for FedEx.)

**2. Firestore rules** — new collections need the rules deployed (Vercel does not do this):
```
cd ~/galaxy-crm && git pull && firebase deploy --only firestore:rules
```

**3. Tally PC** (the one where Tally Prime runs; must be on and Tally open with the company loaded):
- In Tally: `F1 (Help) → Settings → Connectivity → Client/Server configuration` → set *TallyPrime acts as* **Server/Both**,
  port **9000**. (Tally F12 → Advanced Configuration on older versions.)
- Install Node 18+ from nodejs.org, copy this `scripts/tally-sync` folder to the PC.
- `copy config.example.json config.json` and fill in `crmUrl` and `secret` (= `TALLY_SYNC_SECRET`).
  Leave `company` empty to use the company currently open in Tally, or put its exact name.

**4. Check it before trusting it:**
```
node sync.mjs --dry-run      # reads Tally, prints what would be sent, sends nothing
node sync.mjs --raw          # shows Tally's raw XML if something looks wrong
```
Compare the totals with Tally's *Bills Receivable / Payable* and *Group Summary* reports. The XML formats are read
from Tally's documented output; if a field comes out empty on your version, send me the `--raw` output.

**4b. Check the invoice side on your Tally (once):**
```
node sync.mjs --probe
```
It reads the last 14 days of sales invoices (read-only, sends nothing) and prints what it parsed, the raw XML of one
invoice (to confirm Tally's tag names on your version) and whether Tally honours the date range and the AlterID filter.
Send me that output if anything is empty or looks off.

**4c. Load past invoices:** `node sync.mjs --once --backfill-from=2026-04-01` loads from that date month by month
(then normal runs keep a rolling `invoiceWindowDays`, default 45, current). The free Firestore tier allows 20,000
writes a day, so for very large histories load in slices (e.g. one quarter per day).

**5. Run it for real, and keep it running:** `node sync.mjs --once` once to load everything, then in Windows
Task Scheduler create a task *At log on* (and *Run whether user is logged on or not* if Tally is a service) that runs
`node sync.mjs` in this folder; it loops every `intervalMinutes`. Logs go to the console; to keep a file, run
`node sync.mjs >> sync.log 2>&1`.

## Behaviour

- Sends only what changed since the last run (state kept in `state.json`), so Firestore usage stays tiny.
- Once a day (or `--full`) it reconciles: bills paid/removed in Tally disappear from the CRM.
- Invoices are re-read for a rolling window (default last 45 days) and only changed ones are sent, so an edit to a
  recent invoice is picked up and a deleted/cancelled one is removed. Invoices older than the window are left alone;
  to refresh them run `--backfill-from=<date>` again. Invoices are matched by Tally's internal ID, not invoice number.
- If Tally is closed or unreachable it tells the CRM, which shows "Tally is closed on the office PC".
- If Tally suddenly returns zero rows after having data (usually: company not loaded) it skips instead of wiping the CRM.
- The CRM shows an amber badge after 45 min without a report and a red warning after 3 h.
