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
