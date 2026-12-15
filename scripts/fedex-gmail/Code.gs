/**
 * Galaxy CRM: FedEx tracking numbers from this mailbox into Accounts > Shipments.
 * Runs inside the mailbox's own Google account (script.google.com). It reads
 * FedEx mails and sends ONLY the tracking numbers to the CRM. No mail text leaves.
 * Setup: paste this file, put the secret below, run setup() once.
 */
var CRM_URL = 'https://galaxy-home-automation-crm.vercel.app/api/fedex-track'
var SECRET = 'PASTE_SECRET_HERE'
var SEARCH = 'fedex newer_than:30d'

function extractNumbers(text) {
  var found = {}
  function keep(raw) {
    var n = raw.replace(/[^0-9]/g, '')
    if (n.length === 12 || n.length === 15) found[n] = true
  }
  var m
  var link = /(?:trknbr|tracknumbers?|trackingnumber|tracknumber_list)=((?:\d|%2C|,)+)/gi
  while ((m = link.exec(text))) m[1].split(/%2C|,/i).forEach(keep)
  var label = /(?:tracking(?:\s*(?:number|no\.?|id))?|trk|awb(?:\s*(?:number|no\.?))?|air\s*way\s*bill(?:\s*(?:number|no\.?))?|shipment(?:\s*(?:number|no\.?))?)(?:\s+is)?[\s:#.\-]*(\d(?:[ \-]?\d){11,14})(?!\d)/gi
  while ((m = label.exec(text))) keep(m[1])
  return Object.keys(found)
}

function importFedexNumbers() {
  var store = PropertiesService.getScriptProperties()
  var done = JSON.parse(store.getProperty('done') || '[]')
  var found = {}
  GmailApp.search(SEARCH, 0, 100).forEach(function (thread) {
    thread.getMessages().forEach(function (msg) {
      extractNumbers(msg.getSubject() + '\n' + msg.getPlainBody() + '\n' + msg.getBody()).forEach(function (n) { found[n] = true })
    })
  })
  var fresh = Object.keys(found).filter(function (n) { return done.indexOf(n) < 0 })
  console.log('New numbers found in mail: ' + fresh.length)
  for (var i = 0; i < fresh.length; i += 30) {
    var res = UrlFetchApp.fetch(CRM_URL, {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'x-inbox-secret': SECRET },
      payload: JSON.stringify({ trackingNumbers: fresh.slice(i, i + 30) }),
    })
    if (res.getResponseCode() !== 200) throw new Error('CRM said ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200))
    var out = JSON.parse(res.getContentText())
    console.log('Added ' + out.added.length + ', already there ' + out.existing.length + ', not recognised ' + out.skipped.length)
    done = done.concat(out.added, out.existing).slice(-400)
    store.setProperty('done', JSON.stringify(done))
  }
}

/** Run once: starts the 15 minute timer and does the first import. */
function setup() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t) })
  ScriptApp.newTrigger('importFedexNumbers').timeBased().everyMinutes(15).create()
  importFedexNumbers()
}

/**
 * FedEx billing PDFs: the invoice ("Your FedEx Invoice <no>") and the account statement or payment
 * reminder ("Your FedEx account") from einvoice_india@fedex.com. The PDF is passed on as it is; the CRM
 * reads it (api/fedex-billing) and keeps only invoice numbers, dates, amounts and charge lines.
 * Nothing above this line is changed by this addition. Run setupBilling() once to start it.
 */
var BILLING_URL = 'https://galaxy-home-automation-crm.vercel.app/api/fedex-billing'
var BILLING_SEARCH = 'from:einvoice_india@fedex.com has:attachment newer_than:45d'
var BILLING_PER_RUN = 8

function importFedexBilling() {
  var store = PropertiesService.getScriptProperties()
  var done = JSON.parse(store.getProperty('billingDone') || '[]')
  var jobs = []
  GmailApp.search(BILLING_SEARCH, 0, 50).forEach(function (thread) {
    thread.getMessages().forEach(function (msg) {
      var id = msg.getId()
      if (done.indexOf(id) >= 0) return
      var statement = /^your fedex account/i.test(msg.getSubject())
      msg.getAttachments().forEach(function (att) {
        if (!/\.pdf$/i.test(att.getName())) return
        // Statements first, oldest first, then invoices oldest first: the CRM settles older invoices from a statement.
        jobs.push({ id: id, rank: statement ? 0 : 1, time: msg.getDate().getTime(), att: att })
      })
    })
  })
  jobs.sort(function (a, b) { return a.rank - b.rank || a.time - b.time })
  console.log('Billing PDFs waiting: ' + jobs.length)
  jobs.slice(0, BILLING_PER_RUN).forEach(function (job) {
    var res = UrlFetchApp.fetch(BILLING_URL, {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'x-inbox-secret': SECRET },
      payload: JSON.stringify({ pdfBase64: Utilities.base64Encode(job.att.getBytes()) }),
    })
    // Stop here on a server error: nothing is marked done, so the next run tries again.
    if (res.getResponseCode() !== 200) throw new Error('CRM said ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200))
    var out = JSON.parse(res.getContentText())
    if (out.kind === 'other' || out.saved) {
      done.push(job.id)
      store.setProperty('billingDone', JSON.stringify(done.slice(-300)))
      console.log('Billing PDF ' + out.kind + ': ' + (out.saved ? 'saved' : 'ignored'))
    } else {
      // The numbers did not add up, so the CRM saved nothing. Left for the next run, in case the CRM reader is fixed.
      console.log('Billing PDF ' + out.kind + ' not saved: ' + JSON.stringify(out.problems || []).slice(0, 300))
    }
  })
}

/** Run once: adds a 15 minute timer for billing. The tracking timer is left alone. */
function setupBilling() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'importFedexBilling') ScriptApp.deleteTrigger(t)
  })
  ScriptApp.newTrigger('importFedexBilling').timeBased().everyMinutes(15).create()
  importFedexBilling()
}
