# Accounts > Shipments: where every value comes from

## The rule
Every value on the page comes from FedEx. If FedEx did not give it, the page shows `-`.
Nothing is hardcoded, typed in, estimated or guessed by AI. The two exceptions are picked or confirmed by a
person: the Customer column, and the lines of the supplier invoice (see "Supplier invoice" below).

## Sources
| Source | How it arrives | How fresh |
|---|---|---|
| FedEx Track API | Automatically, with the keys in Vercel | Undelivered shipments update when the page is opened and every 15 minutes while it stays open: label created after 15 minutes, others after 3 hours. Refresh updates all undelivered ones now |
| FedEx Import Tool (FiT) download | A person downloads `shipments.csv` and clicks Upload FedEx file | As fresh as the last upload |
| FedEx mail in the company mailbox | `scripts/fedex-gmail/Code.gs`, every 15 minutes | Tracking numbers (`importFedexNumbers`) and, from FedEx's duty mails, shipper company, product and duties (`importFedexDuties`, see below) |

Where both have a value (status, from, service, packages, handling) live tracking wins. For shipper company, duties charges and status the Import Tool file wins over the duty mails, so an upload is never overwritten.

Label created (the supplier printed the label, FedEx has not scanned the package yet) are listed first.
FedEx has almost no detail for them until the first scan; the tracking part then fills in by itself.

## Only in the FiT file
Actions, assigned to, invoice value, duties and taxes charges and status, shipper company and name,
recipient name and company, broker option, account number. The file names no currency for duties;
they are charged in India, so the number is shown in rupees (₹). Product appears only if FedEx tracking
sends package contents, and only in the details panel and the download, not as a table column.

## Duty mails (filled by the mailbox script)
FedEx emails two notices before delivery: "ROD Duty Notification: AWB# n" (shipper company, product
description, total payable, rounded) and "Import charge payment due ... n" (the exact amount due).
`importFedexDuties` reads only those fields, with no mail text, address or pay link, and sends them to
`api/fedex-duties`, which saves them on the shipment as `emailDuties`. The page shows them in **Shipper company**,
**Duties and taxes charges**, **Duties and taxes status** and **Product** wherever the Import Tool file has no
value. The exact amount replaces the rounded one; the status is "Payment pending" until it is marked
Complete. Nothing in these mails says the duties were paid, so "Complete" only comes from the Import Tool
file. A mail for a shipment that is not in the CRM yet is tried again on the next run. Run `setupDuties()` once in
the script to start the 15 minute timer. No `firestore.rules` change.

Still only from the Import Tool file: invoice value, shipper name (the contact), broker option and the
other columns listed above.

## The one column picked in the CRM: Customer
Who the shipment is for. Pick Stock (our warehouse), one customer, several customers (a clubbed
shipment), or Stock and customers together. Each tick saves at once; "Add new customer" creates the
customer in the Customers list. The table shows a short summary ("Stock + 2 customers"); the details
panel, the download and search use the full names. Stored on the shipment as `allocations`; shipments
saved before clubbing keep their single `customerId`/`customerName`, which is read as a one-item list.

## Supplier invoice (CI)
In the details panel, "Supplier invoice (CI)" takes the supplier's commercial invoice as an Excel (.xlsx, .xls),
CSV or PDF file. Only the invoice is read; packing lists are ignored (an Excel file with several sheets uses the
sheet named like an invoice, a PDF skips pages headed "Packing list", and a file with only a packing list is refused).
- A PDF with selectable text (one exported from Excel or Word) is read directly. Its table is rebuilt from where each piece of
  text sits on the page: the Qty heading and the product name / model / colour headings give the columns, and each
  row is anchored on its quantity. The PDF is shown beside the review table. A scanned PDF has no text, so it is read by OCR in
  the browser (first 6 pages, slower, and it downloads the OCR files from the internet the first time). OCR can
  misread digits and names, so the table says "Read by OCR" and every line must be checked against the PDF. When
  the headings can't be read, lines are picked out by quantity followed by PCS/PC/SET; names are rough and a row
  can appear twice. Nothing is saved until a person confirms.
- Confirm saves only the product lines (the supplier's text, English hint, our name and quantity) and the file's name
  on the shipment. The invoice file itself is not stored; the original stays in the FedEx dashboard. Invoices saved
  earlier with a file keep their link.
- An invoice file can be dropped onto the Supplier invoice box as well as picked with the button (one at a time).
- **Chinese lines:** only when a line's text contains Chinese, the AI translates it to English (one request for all such
  lines). Only the product text is sent, never quantities, prices or addresses. The English shows under the supplier's
  text in grey ("AI translation") and is saved with the line; the supplier's text is never replaced. A translation is
  dropped if a model code from the original is missing from it. Invoices already in English never call the AI. The
  English also shows as a hint in the "From invoice line" picker.
- The review shows where the lines came from (Excel, CSV, PDF text, or OCR from a scanned PDF) and, when the invoice has a
  TOTAL row, whether the lines add up to it.
- The header row is found by its column names (Qty / Quantity; Description / Name / Model / Model No.), so
  suppliers' different layouts all work. If no heading is found, you pick the product and quantity columns.
- The saved invoice shows only its file name, line count and total pieces; its lines are listed once, under "On the invoice" in Products in this shipment (with how many are given out). "Edit lines" reopens them.
- The lines read (the supplier's own text, with model and colour, and the quantity) appear in an editable table.
  Fix quantities, delete or add lines. There is no "Our name" column to fill in: when an order line is linked to an
  invoice line, the invoice line's name is filled from it. Nothing is saved until "Confirm and save" (or the one Save
  under the products when a customer or Stock is picked).
- Stored on the shipment as `invoices: [{ id, fileName, fileUrl, uploadedAt, uploadedBy, lines: [{ id,
  supplierText, ourName, qty }] }]`. "Edit lines" reopens the saved lines. Removing an invoice does not delete the file.
- Nothing is matched automatically; a person links lines (next section).

### Giving the invoice's lines to customers and Stock
One Save for both: while a freshly read invoice is still under review, its valid lines already appear in "Products in
this shipment" and can be linked right away. "Save invoice and products" there stores the invoice lines and the products
in one write. The review's own button is only shown when no customer or Stock is picked yet. Nothing is saved before a
Save is pressed, "On the invoice" is hidden while the invoice is under review (the pickers show how many are left), and a review row that is not valid yet (no quantity) must be fixed before the combined Save. When a product from
a customer's order line is linked to an invoice line whose "Our name" is still blank, that name is filled in from the
order line (a typed name is never changed).

Once an invoice is saved or under review, "Products in this shipment" starts with "On the invoice": every invoice line with how many
are given out and how many are left. On each ticked order line (and each typed product, and each Stock row) a
"From invoice line" box lists the invoice lines with how many are free; picking one also sets the quantity to what
the row wants or what is free, whichever is smaller (it can still be changed). "Rest to Stock" gives what is left of
a line to Stock (shown when Stock is picked). One invoice line can be split across several customers and Stock.
- Giving out more of a line than the invoice has is blocked on Save and shown in red.
- Giving a customer more than their order still needs only shows a warning (suppliers do over-ship).
- Saved on each product as `ciLineId` (`<invoice id>:<line id>`). The counts are worked out on the page from the
  invoice lines and the products; nothing extra is read. If an invoice line is later removed, rows that pointed at it
  say "line no longer on the invoice".

## Products in this shipment (linked to the customer's project orders)
Neither FedEx's tracking API nor the FiT file says which of our customers' products are in a box, so this
comes from the CRM's own orders instead of the supplier's commercial invoice. In the details panel, under
each pick from the Customer box:
- a customer lists the product lines still to come on their open projects (Materials tab; completed and
  cancelled projects are left out), each with its project and "X of Y still to come". Tick what is in the
  box and set how many (it starts at the number still to come). "Add product not on an order" types one in.
- Stock has typed rows only.
Save stores them on the shipment as `products: [{ forId, name, qty, projectId?, projectTitle?, orderItemId? }]`
(`forId` is the customer id, or `stock`). Unticking a customer in the Customer box drops their products.
Shown in the download ("Products in shipment") and found by search; not a table column.

Reads: a customer's projects (one query on `customerId`) and each open project's `orderItems`, only when a
shipment for that customer is opened, kept for 5 minutes. Nothing here changes the project yet: delivered
quantities in Materials are not updated from Shipments.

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
No FedEx API or scheduled export for FiT was found (checked 5 Dec 2026). FedEx's Track API does not
carry invoice value, duties or shipper details either. Ask FedEx India whether they can send the FiT export
on a schedule.

## FedEx billing (Accounts > FedEx > Billing)

The Billing tab shows the account balance, what is past due, and the invoices, in rupees.

- **Where invoices come from:** a Billing Online download (Invoices > Download, as Excel or CSV)
  dropped on the page. Columns are found by name (Invoice number, Invoice date, Due date, Status,
  Type, Original amount, Current balance, Payment status), so their order does not matter. No AI.
- **Checked before saving:** the invoices read are shown first and nothing is saved until you click
  Save. Saving a newer download updates the same invoices; it never adds them twice, because each
  invoice is stored under its number without dashes (`2-737-54920` and `273754920` are one invoice).
- **Dates** are read month first (11/16/2026), as Billing Online shows them.
- **Paid, past due, open:** FedEx's own wording wins when it is clear; otherwise a zero balance is
  paid and a due date already gone is past due. A credit note counts as negative and is never past due.
- **Stored in** the Firestore collection `fedexInvoices` (same roles as `fedexShipments`). This needs
  `firestore.rules` deployed (see CLAUDE.md) before the tab can read or save anything.
- **Charges per tracking number:** the second kind of download (tick invoices, Download, the detailed
  Excel with one row per air waybill) is recognised automatically when dropped on the page. It is
  read by column names too: Air Waybill Number, FedEx Invoice Number, Invoice Date, Due Date,
  Original Amount Due, Air Waybill Total Amount and the repeated Charge Label / Charge Amount pairs
  (transport, discount, fuel, taxes). No AI.
- **Checked before saving:** each invoice's tracking numbers are added up and compared with the
  invoice amount FedEx printed on the rows. A mismatch usually means rows are missing from the
  download, and is shown before anything is saved.
- **Only money and size are kept:** sender and recipient names and addresses in the download are
  never read or stored. A shipment with several packages has one row per package, with the money on
  the first row only; the other rows are merged into it.
- **Invoice first:** the Billing tab lists invoices, newest first, and each invoice opens to show its
  tracking numbers; a tracking number opens to FedEx's charge lines. The search box takes an invoice
  number (dashes optional) or a tracking number. A tracking-number search opens the invoice that holds
  it. An invoice whose saved tracking numbers do not add up to its amount says so.
- **Stored in** the Firestore collection `fedexCharges`, one record per tracking number (same roles).
  Saving a newer download updates the same tracking numbers. This also needs `firestore.rules`
  deployed before the table can read or save anything.
- **This file has no balance or payment status,** so it never changes the Account balance or Past
  due cards. Those need the invoice list download or FedEx's own figures.
- **By email:** the mailbox script (`scripts/fedex-gmail/Code.gs`) has a second function,
  `importFedexBilling`, that passes FedEx's billing PDFs from `einvoice_india@fedex.com` on to
  `api/fedex-billing.ts`, with the same secret as the tracking import. The tracking functions are
  unchanged. The endpoint reads the PDFs by rule, with no AI, and never reads names or addresses.
  - **"Your FedEx Invoice <no>"** gives the invoice (number, date, due date, amount due) and every
    tracking number's charge lines. They are saved only if the lines add up to each shipment total,
    the shipments to the invoice, and the shipment count to the one printed.
  - **"Your FedEx account"** is either the monthly Statement of Account or a "payment outstanding"
    reminder. Both give the Amount Due of each invoice, saved only if they add up to the Account
    balance (a payment not yet applied to an invoice counts). An invoice dated on or before the
    statement that it does not list is taken as paid, whichever email is read first. An older
    statement never overwrites newer figures.
  - **Between statements,** a new invoice raises the balance at once. A payment lowers it when the
    next statement or reminder arrives. The cards say which date the balances are as of.
  - **Due date:** taken from the invoice. If only a statement is known, invoice date + 15 days.
  - **Invoices known only from the charge Excel** (no email or statement has named them) have no
    stored balance. The Billing tab works one out from the newest statement: dated on or before it and
    not listed means paid, dated after it means open for its full amount. These are marked with `*`
    and counted in the cards, and FedEx's own figure replaces them when the invoice email or the next
    statement arrives. Nothing is written to the database for this; it is worked out on screen.
  - A PDF that does not add up is not saved. The script leaves it and tries again next run, so a
    later fix to the reader picks it up. The Apps Script log shows why.
  - **Setup (once, by whoever owns the script's Google account):** paste the new `Code.gs`, keep the
    existing `SECRET`, run `setupBilling()`. It adds a 15 minute timer and leaves the tracking timer
    alone. It looks back 45 days, 8 PDFs per run.
- **Not here yet:** the charges per shipment are not shown on the tracking page.
