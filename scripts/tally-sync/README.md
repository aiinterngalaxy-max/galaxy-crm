# Tally → CRM sync agent

Copies **sales invoices** and **ledger balances** (Sundry Debtors/Creditors, Bank, Cash) from
Tally Prime into the CRM (outstanding bills are off by default: add `"send": ["invoices", "ledgers", "outstandings"]` to `config.json` to copy them too) (Accounts → Tally) every ~15 minutes. Read-only: it only sends Tally "Export" requests, and the CRM page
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

**4c. Past invoices:** nothing to do. The first real run reads every Sales invoice in the company's current period (Tally
ignores date filters for this request, so no date range is needed), then later runs ask Tally only for invoices whose
AlterID is higher than the last one seen. The free Firestore tier allows 20,000 writes a day; if you have more than that
in one period, tell me and I'll add a slicing option.

**5. Run it for real:** `node sync.mjs --once` once to load everything. Check Accounts → Tally in the CRM.

**6. Keep it running permanently (Windows):**
1. Put this folder somewhere stable, e.g. `C:\tally-sync` (not Downloads), with your `config.json` in it.
2. Close any open `node sync.mjs` window.
3. Double-click `install-service.bat`. It registers a scheduled task "Tally CRM sync" that starts at every log-in, runs
   hidden, writes to `sync.log`, restarts itself if it stops, and is re-checked every 30 minutes (never run twice).
4. Check the CRM badge says "Last synced just now". To remove it, double-click `uninstall-service.bat`.

The PC must be on and logged in, with Tally open on the company, during working hours. In Tally, set the company to load
automatically at start-up (Tally's Settings → Startup; the wording varies by version) and put Tally in the Windows
Startup folder so it comes back after a reboot. Turn off sleep for this PC in Windows power settings.

## Which company is copied

Tally answers for the company that is **selected** in it (a name in `config.json` that doesn't match is silently ignored by
Tally). So before every run the agent asks Tally which company it will answer for, and:
- with `"company"` set in `config.json`, it only syncs while that exact company is the open one, otherwise it pauses and the
  CRM's Tally page shows "Sync paused: … Select "<name>" in Tally";
- with `"company"` empty, it remembers the company it last synced and pauses if a different one is opened. To switch on
  purpose, run `node sync.mjs --once --accept-company` (it does a full re-sync and drops the old company's rows).

The exact company name appears in the CRM subtitle ("Read-only copy of …") and in the pause message.

## Behaviour

- Sends only what changed since the last run (state kept in `state.json`), so Firestore usage stays tiny.
- Once a day (or `--full`) it reconciles: bills paid/removed in Tally disappear from the CRM.
- Invoices: every 15 minutes only new or edited invoices are requested (Tally's AlterID counter goes up on every
  edit, verified on this installation). Deleted or cancelled invoices can't be seen that way, so the daily full run
  (or `--full`) re-reads all and removes any the CRM has but Tally no longer does. Invoices are matched by Tally's
  internal ID, not invoice number.
- If Tally is closed or unreachable it tells the CRM, which shows "Tally is closed on the office PC".
- If Tally suddenly returns zero rows after having data (usually: company not loaded) it skips instead of wiping the CRM.
- The CRM's "Last synced" badge turns amber after 45 min without a report.
