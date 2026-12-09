# Accounts > Shipments: where every value comes from

## The rule
Every value on the page comes from FedEx. If FedEx did not give it, the page shows `-`.
Nothing is hardcoded, typed in, estimated, read from supplier documents or guessed by AI.

## Sources
| Source | How it arrives | How fresh |
|---|---|---|
| FedEx Track API | Automatically, with the keys in Vercel | Undelivered shipments update when the page is opened and every 15 minutes while it stays open: label created after 15 minutes, others after 3 hours. Refresh updates all undelivered ones now |
| FedEx Import Tool (FiT) download | A person downloads `shipments.csv` and clicks Upload FedEx file | As fresh as the last upload |
| FedEx mail in the company mailbox | `scripts/fedex-gmail/Code.gs`, every 15 minutes | Supplies tracking numbers only |

Where both have a value (status, from, service, packages, handling) live tracking wins.

Label created (the supplier printed the label, FedEx has not scanned the package yet) are listed first.
FedEx has almost no detail for them until the first scan; the tracking part then fills in by itself.

## Only in the FiT file
Actions, assigned to, invoice value, duties and taxes charges and status, shipper company and name,
recipient name and company, broker option, account number. The file names no currency for duties;
they are charged in India, so the number is shown in rupees (₹). Product appears only if FedEx tracking
sends package contents, and only in the details panel and the download, not as a table column.

## The one column picked in the CRM: Customer
Who the shipment is for. Pick Stock (our warehouse), one customer, several customers (a clubbed
shipment), or Stock and customers together. Each tick saves at once; "Add new customer" creates the
customer in the Customers list. The table shows a short summary ("Stock + 2 customers"); the details
panel, the download and search use the full names. Stored on the shipment as `allocations`; shipments
saved before clubbing keep their single `customerId`/`customerName`, which is read as a one-item list.

## Typed in by hand: Commercial invoice (CI) items
FedEx's tracking API and the FiT file don't carry the supplier's commercial invoice, so its products are
typed in from the CI, in the shipment's details panel: one row per product, with its name and quantity.
"Add product" adds a row, × removes one, Save stores them (Enter saves too); a named product needs a
quantity above 0. Stored on the shipment as `ciItems: [{ name, qty }]`. Shown in the details panel, the
download ("Commercial invoice items") and search, not as a table column. No PDF is stored.

## Finding shipments
Search looks in every column; the × in the search box (or Esc) clears it. Click the Shipper company
column header to show one company's shipments: each company is listed once (names that differ only in
capitals or spacing count as one) with how many shipments it has. The × on the "Showing only" chip
shows all companies again.

## Routine
1. Daily: nothing. Mail numbers are added and tracking updates by itself.
2. Weekly (and whenever invoice or duty details are needed): in FiT click All shipments, Download,
   then in the CRM click Upload FedEx file. Re-uploading updates rows, never duplicates them.
   FiT shows shipments for a limited period (about 90 days after pickup), so do not skip months.
3. Documents marked missing are uploaded on the FedEx site; the CRM does not send anything to FedEx.

## Not automatic, and why
No FedEx API or scheduled export for FiT was found (checked 5 Dec 2026). Ask FedEx India whether
they can send the FiT export on a schedule.
