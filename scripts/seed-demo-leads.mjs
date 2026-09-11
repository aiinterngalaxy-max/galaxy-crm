/**
 * One-off import: the 59 clients from "Demo update - 2025 demo.csv" (Aug-Dec
 * 2025), as Leads with demoGiven:true so they show up on the new "Demo List"
 * tab of Follow-ups.
 *
 * The CSV had no real color data (colors live in the original Google Sheet,
 * lost on CSV export) — status here is inferred from each row's own notes
 * text: literally "done" -> done/won, "not req(uired)"/"no requirement" ->
 * rejected/lost, everything else -> still-open follow-up/demo. Verify a few
 * against your own memory of these leads if anything looks off; this is a
 * best-effort read of free text, not a re-transcription of a color you set
 * by hand.
 *
 * USAGE
 *   set GALAXY_BACKUP_EMAIL=you@example.com
 *   set GALAXY_BACKUP_PASSWORD=yourpassword
 *   node scripts/seed-demo-leads.mjs
 *
 * Safe to re-run only if you first clear the leads it created (it always
 * creates new docs, no dedup) — same pattern as seed-suppliers.mjs.
 */
import { initializeApp } from 'firebase/app'
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth'
import {
  getFirestore, collection, addDoc, doc, runTransaction, serverTimestamp,
} from 'firebase/firestore'

const firebaseConfig = {
  apiKey:            'AIzaSyDkf5CBWbAtISfbo5bWIRJvi9qX88DyogU',
  authDomain:        'galaxy-crm-7d4dc.firebaseapp.com',
  projectId:         'galaxy-crm-7d4dc',
  storageBucket:     'galaxy-crm-7d4dc.firebasestorage.app',
  messagingSenderId: '934034711347',
  appId:             '1:934034711347:web:9a43f300fcd86ebab8d446',
}

// category -> { LeadStatus, dot color shown on the Demo List tab }
const CATEGORY_MAP = {
  done:     { status: 'won',  dot: 'green' },
  rejected: { status: 'lost', dot: 'red' },
  followup: { status: 'demo', dot: 'yellow' },
}

const leads = [
  { month: 'Aug-2025', name: 'Kala', phone: '8080647900', location: 'River casa rio lodha pallava kalyan shilphata road dombivali east', visitor: 'Aniket', notes: '', category: 'followup' },
  { month: 'Aug-2025', name: 'Vinayak kharkar', phone: '9773368535', location: 'ulwe', visitor: 'sai / karan', notes: '', category: 'followup' },
  { month: 'Aug-2025', name: 'Avinash kad', phone: '9920297676', location: 'kharghar navi mumbai', visitor: 'sai / karan', notes: '', category: 'followup' },
  { month: 'Aug-2025', name: 'Nadeem khatri', phone: '8692844786', location: 'mira road east', visitor: 'Dheeraj', notes: '', category: 'followup' },
  { month: 'Aug-2025', name: 'praveen', phone: '9372143908', location: 'Kurla madhar deri road', visitor: '', notes: '', category: 'followup' },
  { month: 'Aug-2025', name: 'surdrna', phone: '8291750092', location: 'bhayendar west', visitor: 'dheeraj/aniket', notes: 'not sended quote,Quotation has not been created yet', category: 'followup' },
  { month: 'Aug-2025', name: 'ashish thakkar', phone: '9892266336', location: 'Ghatkopar east', visitor: 'aniket / ashish', notes: '', category: 'followup' },
  { month: 'Aug-2025', name: 'Atul mirani', phone: '9819001988', location: 'Andheri', visitor: '', notes: 'no requirement', category: 'rejected' },
  { month: 'Aug-2025', name: 'Mujahid', phone: '9769410210', location: 'Oshiwara', visitor: 'sai / karan', notes: 'not sended quote and ,Quotation has not been created yet | no chats', category: 'followup' },
  { month: 'Aug-2025', name: 'Ragunath aparaj', phone: '9769108106', location: 'powai', visitor: 'krish / sakshi', notes: 'done', category: 'done' },
  { month: 'Sep-2025', name: 'Vikas', phone: '7428021825', location: 'Sakinaka', visitor: 'office', notes: 'no chats', category: 'followup' },
  { month: 'Sep-2025', name: 'deepak', phone: '9766524755', location: 'pune', visitor: 'google meet', notes: 'no quote create', category: 'followup' },
  { month: 'Sep-2025', name: 'vikrant', phone: '7021533943', location: 'thane west', visitor: 'sai / karan', notes: 'Need to call not sended quote | will Give update', category: 'followup' },
  { month: 'Sep-2025', name: 'aman pant', phone: '9619716835', location: 'Andheri west', visitor: '', notes: '', category: 'followup' },
  { month: 'Sep-2025', name: 'Vikram', phone: '9930905134', location: 'thane west', visitor: 'sai / karan', notes: 'mam coordinating', category: 'followup' },
  { month: 'Sep-2025', name: 'Ariha signature', phone: '9820422118', location: 'goregaon west', visitor: 'karan', notes: 'not sended quote and ,Quotation has not been created yet', category: 'followup' },
  { month: 'Sep-2025', name: "vernath d'souza", phone: '9820304420', location: 'navi mumbai', visitor: '', notes: 'make quote but not sended', category: 'followup' },
  { month: 'Sep-2025', name: 'Amitesh sinha', phone: '9223529530', location: 'Thane', visitor: '', notes: 'not sended quote and ,Quotation has not been created yet', category: 'followup' },
  { month: 'Sep-2025', name: 'Sachine', phone: '9920112380', location: 'Powai', visitor: '', notes: 'not sended quote and,Quotation has not been created yet', category: 'followup' },
  { month: 'Sep-2025', name: 'Phillip baby', phone: '9833662135', location: '', visitor: '', notes: 'not sended quote and,Quotation has not been created yet', category: 'followup' },
  { month: 'Sep-2025', name: 'Mamta', phone: '9619069662', location: 'Hajiali', visitor: 'office', notes: 'not sended quote and,Quotation has not been created yet', category: 'followup' },
  { month: 'Sep-2025', name: 'Zoha', phone: '8879214178', location: 'Andheri west', visitor: '', notes: '', category: 'followup' },
  { month: 'Sep-2025', name: 'Raju', phone: '9819064944', location: '-', visitor: 'Office', notes: 'not sended quote and,Quotation has not been created yet', category: 'followup' },
  { month: 'Sep-2025', name: 'Rajiv', phone: '9821121471', location: 'Lodha worli', visitor: 'Office', notes: 'conversation ongoing', category: 'followup' },
  { month: 'Sep-2025', name: 'Surendra', phone: '8976318487', location: 'Powai', visitor: 'sai / yash', notes: 'not sended quote , created quote but in quotation writen CLOSED', category: 'followup' },
  { month: 'Sep-2025', name: 'Dattata prasad', phone: '9892905288', location: 'Mulund', visitor: 'sai / yash', notes: 'not sended quote , created quote', category: 'followup' },
  { month: 'Sep-2025', name: 'Manish odeka', phone: '9987500053', location: 'Powai sillicon', visitor: '', notes: 'sended quote', category: 'followup' },
  { month: 'Sep-2025', name: 'Tarun', phone: '9820843988', location: 'santacruz west', visitor: '', notes: 'quote create not sended to client', category: 'followup' },
  { month: 'Sep-2025', name: 'Viral patel', phone: '9773308553', location: 'Mulund', visitor: 'office', notes: 'quote create not sended to client', category: 'followup' },
  { month: 'Sep-2025', name: 'Jay vora', phone: '7738471172', location: 'thane west', visitor: 'karan+aniket', notes: 'quote create not sended to client', category: 'followup' },
  { month: 'Sep-2025', name: 'Kamlesh shah', phone: '9820074106', location: 'Malad west', visitor: 'office', notes: 'he is in meeting', category: 'followup' },
  { month: 'Sep-2025', name: 'Nilesh panchal', phone: '9004966665', location: 'Mira road', visitor: '', notes: '', category: 'followup' },
  { month: 'Sep-2025', name: 'M DK', phone: '9769967398', location: 'Oberoi sky city E tower', visitor: 'Aniket / sai', notes: '', category: 'followup' },
  { month: 'Oct-2025', name: 'Ravi', phone: '9425054277', location: 'Andheri west', visitor: 'karan / sai', notes: '', category: 'followup' },
  { month: 'Oct-2025', name: 'Chinmay', phone: '9870787822', location: 'wadala east', visitor: '', notes: 'quote share no response', category: 'followup' },
  { month: 'Oct-2025', name: 'Altaf hussain', phone: '9136058451', location: 'Mira road east', visitor: 'Dheeraj', notes: 'meeting done yesterday 11.06.2025', category: 'followup' },
  { month: 'Oct-2025', name: 'Rohit', phone: '9324620021', location: 'Vileparle east', visitor: '', notes: 'msg sent', category: 'followup' },
  { month: 'Oct-2025', name: 'Rachana harlalka', phone: '9920590765', location: 'Malad east', visitor: '', notes: 'msg sent', category: 'followup' },
  { month: 'Oct-2025', name: 'Rahul', phone: '7666350435', location: 'Koparkhairane', visitor: 'sai / karan', notes: 'msg sent', category: 'followup' },
  { month: 'Oct-2025', name: 'shreyance (ketan sir)', phone: '9820974209', location: 'chembur', visitor: 'sai / karan', notes: 'msg sent', category: 'followup' },
  { month: 'Oct-2025', name: 'Abhay panchal', phone: '7219469400', location: '', visitor: '', notes: '', category: 'followup' },
  { month: 'Oct-2025', name: 'Rohit', phone: '9324620021', location: 'Borivali east', visitor: 'krish', notes: '', category: 'followup' },
  { month: 'Oct-2025', name: 'Rohit', phone: '9820516615', location: 'Thane west', visitor: '', notes: 'not required', category: 'rejected' },
  { month: 'Oct-2025', name: 'Arvinad ambokar', phone: '8108343439', location: 'Malad east', visitor: 'sai / karan', notes: 'not required', category: 'rejected' },
  { month: 'Oct-2025', name: 'Mohit (meta )', phone: '9953781158', location: 'Ghansoli', visitor: 'sai / karan', notes: 'not required', category: 'rejected' },
  { month: 'Nov-2025', name: 'Madhu chopra', phone: '9820601408', location: 'Powai', visitor: 'Karan', notes: 'not req', category: 'rejected' },
  { month: 'Nov-2025', name: 'Waseem mamdani', phone: '8291006434', location: 'jogeshwari west', visitor: 'Dheeraj', notes: 'not req', category: 'rejected' },
  { month: 'Nov-2025', name: 'Dr.vin', phone: '8779696566', location: '', visitor: 'office visit', notes: 'not req', category: 'rejected' },
  { month: 'Nov-2025', name: 'Abhishek singh', phone: '9768124363', location: 'Vikhroli east', visitor: 'karan / vinayak mali', notes: 'He is a (interior)', category: 'followup' },
  { month: 'Nov-2025', name: 'vikrant mahatre', phone: '9373317683', location: 'Vikhroli east', visitor: 'karan / vinayak mali', notes: 'msg senr', category: 'followup' },
  { month: 'Nov-2025', name: 'Harshini iyer', phone: '9653469224', location: 'Bandra (east)', visitor: 'krish / anushka', notes: 'She is a interior', category: 'followup' },
  { month: 'Nov-2025', name: 'Akhil dokania', phone: '9967607225', location: 'Wadala east', visitor: '', notes: 'msg senr', category: 'followup' },
  { month: 'Nov-2025', name: 'Sarthak', phone: '8779635274', location: 'Thane west', visitor: '', notes: 'Not req', category: 'rejected' },
  { month: 'Nov-2025', name: 'Arjun', phone: '8199919997', location: 'Bhayendar', visitor: '', notes: 'ring', category: 'followup' },
  { month: 'Dec-2025', name: 'Rohan jinwala', phone: '9106533735', location: 'Surat', visitor: 'karan', notes: 'not req', category: 'rejected' },
  { month: 'Dec-2025', name: 'jayanti gala', phone: '9867606258', location: 'Ghatkopar (E)', visitor: 'Karan', notes: '', category: 'followup' },
  { month: 'Dec-2025', name: 'Ritesh sharma', phone: '9693411573', location: 'Malad west', visitor: 'karan', notes: '', category: 'followup' },
  { month: 'Dec-2025', name: 'Vijay menon', phone: '9987616029', location: '', visitor: '', notes: '', category: 'followup' },
  { month: 'Dec-2025', name: 'Santosh shirke', phone: '9867524017', location: 'Borivali', visitor: 'sai / karan', notes: '', category: 'followup' },
]

async function nextLeadCode(db) {
  return runTransaction(db, async tx => {
    const ref = doc(db, 'meta', 'counters')
    const snap = await tx.get(ref)
    const current = snap.exists() ? (snap.data().leads ?? 0) : 0
    const next = current + 1
    if (snap.exists()) tx.update(ref, { leads: next })
    else tx.set(ref, { leads: next })
    return `GHA-L-${new Date().getFullYear()}-${String(next).padStart(3, '0')}`
  })
}

async function run() {
  const email = process.env.GALAXY_BACKUP_EMAIL
  const password = process.env.GALAXY_BACKUP_PASSWORD

  if (!email || !password) {
    console.error(
      '\nMissing credentials.\n\n' +
        'Set them first:\n' +
        '  set GALAXY_BACKUP_EMAIL=you@example.com\n' +
        '  set GALAXY_BACKUP_PASSWORD=yourpassword\n' +
        '  node scripts/seed-demo-leads.mjs\n',
    )
    process.exit(1)
  }

  const app = initializeApp(firebaseConfig)
  const db = getFirestore(app)

  console.log('Signing in…')
  const cred = await signInWithEmailAndPassword(getAuth(app), email, password)
  const createdBy = cred.user.uid

  let created = 0
  const counts = { done: 0, rejected: 0, followup: 0 }

  for (const l of leads) {
    const { status } = CATEGORY_MAP[l.category]
    const leadCode = await nextLeadCode(db)
    await addDoc(collection(db, 'leads'), {
      leadCode,
      status,
      source: 'other',
      businessType: 'b2c',
      name: l.name,
      phone: l.phone.replace(/\D/g, ''),
      address: l.location,
      assignedTo: '',
      assignedToName: l.visitor,
      aiScore: 0,
      demoGiven: true,
      notes: [l.month, l.notes].filter(Boolean).join(' — '),
      createdBy,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
    created++
    counts[l.category]++
    console.log(`  + ${leadCode} ${l.name} (${l.category})`)
  }

  console.log(`\nDone. Created ${created} leads — ${counts.done} done, ${counts.rejected} rejected, ${counts.followup} still-open follow-up.`)
  process.exit(0)
}

run().catch(err => {
  console.error('\nSeed failed:', err?.code || err?.message || err)
  if (err?.code === 'auth/invalid-credential' || err?.code === 'auth/wrong-password') {
    console.error('Check GALAXY_BACKUP_EMAIL and GALAXY_BACKUP_PASSWORD.\n')
  }
  process.exit(1)
})
