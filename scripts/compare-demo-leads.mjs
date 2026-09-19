/**
 * READ-ONLY comparison: checks the 59 clients from "Demo update - 2025
 * demo.csv" against the leads already in Firestore, matched by phone number
 * (last 10 digits, since formatting can differ). Prints which CSV names have
 * no matching lead — those are the ones that would need to be added or
 * updated; everything else already exists and should NOT be re-created.
 *
 * This script contains no addDoc/updateDoc/deleteDoc calls anywhere — it
 * cannot change your data no matter how many times you run it.
 *
 * USAGE
 *   set GALAXY_BACKUP_EMAIL=you@example.com
 *   set GALAXY_BACKUP_PASSWORD=yourpassword
 *   node scripts/compare-demo-leads.mjs
 */
import { initializeApp } from 'firebase/app'
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth'
import { getFirestore, collection, getDocs } from 'firebase/firestore'

const firebaseConfig = {
  apiKey:            'AIzaSyDkf5CBWbAtISfbo5bWIRJvi9qX88DyogU',
  authDomain:        'galaxy-crm-7d4dc.firebaseapp.com',
  projectId:         'galaxy-crm-7d4dc',
  storageBucket:     'galaxy-crm-7d4dc.firebasestorage.app',
  messagingSenderId: '934034711347',
  appId:             '1:934034711347:web:9a43f300fcd86ebab8d446',
}

const csvLeads = [
  { name: 'Kala', phone: '8080647900' },
  { name: 'Vinayak kharkar', phone: '9773368535' },
  { name: 'Avinash kad', phone: '9920297676' },
  { name: 'Nadeem khatri', phone: '8692844786' },
  { name: 'praveen', phone: '9372143908' },
  { name: 'surdrna', phone: '8291750092' },
  { name: 'ashish thakkar', phone: '9892266336' },
  { name: 'Atul mirani', phone: '9819001988' },
  { name: 'Mujahid', phone: '9769410210' },
  { name: 'Ragunath aparaj', phone: '9769108106' },
  { name: 'Vikas', phone: '7428021825' },
  { name: 'deepak', phone: '9766524755' },
  { name: 'vikrant', phone: '7021533943' },
  { name: 'aman pant', phone: '9619716835' },
  { name: 'Vikram', phone: '9930905134' },
  { name: 'Ariha signature', phone: '9820422118' },
  { name: "vernath d'souza", phone: '9820304420' },
  { name: 'Amitesh sinha', phone: '9223529530' },
  { name: 'Sachine', phone: '9920112380' },
  { name: 'Phillip baby', phone: '9833662135' },
  { name: 'Mamta', phone: '9619069662' },
  { name: 'Zoha', phone: '8879214178' },
  { name: 'Raju', phone: '9819064944' },
  { name: 'Rajiv', phone: '9821121471' },
  { name: 'Surendra', phone: '8976318487' },
  { name: 'Dattata prasad', phone: '9892905288' },
  { name: 'Manish odeka', phone: '9987500053' },
  { name: 'Tarun', phone: '9820843988' },
  { name: 'Viral patel', phone: '9773308553' },
  { name: 'Jay vora', phone: '7738471172' },
  { name: 'Kamlesh shah', phone: '9820074106' },
  { name: 'Nilesh panchal', phone: '9004966665' },
  { name: 'M DK', phone: '9769967398' },
  { name: 'Ravi', phone: '9425054277' },
  { name: 'Chinmay', phone: '9870787822' },
  { name: 'Altaf hussain', phone: '9136058451' },
  { name: 'Rohit', phone: '9324620021' },
  { name: 'Rachana harlalka', phone: '9920590765' },
  { name: 'Rahul', phone: '7666350435' },
  { name: 'shreyance (ketan sir)', phone: '9820974209' },
  { name: 'Abhay panchal', phone: '7219469400' },
  { name: 'Rohit ', phone: '9324620021' },
  { name: 'Rohit  ', phone: '9820516615' },
  { name: 'Arvinad ambokar', phone: '8108343439' },
  { name: 'Mohit (meta )', phone: '9953781158' },
  { name: 'Madhu chopra', phone: '9820601408' },
  { name: 'Waseem mamdani', phone: '8291006434' },
  { name: 'Dr.vin', phone: '8779696566' },
  { name: 'Abhishek singh', phone: '9768124363' },
  { name: 'vikrant mahatre', phone: '9373317683' },
  { name: 'Harshini iyer', phone: '9653469224' },
  { name: 'Akhil dokania', phone: '9967607225' },
  { name: 'Sarthak', phone: '8779635274' },
  { name: 'Arjun', phone: '8199919997' },
  { name: 'Rohan jinwala', phone: '9106533735' },
  { name: 'jayanti gala', phone: '9867606258' },
  { name: 'Ritesh sharma', phone: '9693411573' },
  { name: 'Vijay menon', phone: '9987616029' },
  { name: 'Santosh shirke', phone: '9867524017' },
]

function last10(phone) {
  return (phone || '').replace(/\D/g, '').slice(-10)
}

async function run() {
  const email = process.env.GALAXY_BACKUP_EMAIL
  const password = process.env.GALAXY_BACKUP_PASSWORD
  if (!email || !password) {
    console.error('\nMissing credentials. Set GALAXY_BACKUP_EMAIL and GALAXY_BACKUP_PASSWORD first.\n')
    process.exit(1)
  }

  const app = initializeApp(firebaseConfig)
  const db = getFirestore(app)

  console.log('Signing in…')
  await signInWithEmailAndPassword(getAuth(app), email, password)

  console.log('Reading leads…')
  const snap = await getDocs(collection(db, 'leads'))
  const existingPhones = new Set()
  snap.forEach(d => {
    const p = last10(d.data().phone)
    if (p) existingPhones.add(p)
  })
  console.log(`Found ${snap.size} leads already in the CRM (${existingPhones.size} with a usable phone number).\n`)

  const missing = csvLeads.filter(c => !existingPhones.has(last10(c.phone)))
  const found = csvLeads.filter(c => existingPhones.has(last10(c.phone)))

  console.log(`MATCHED (already in Leads) — ${found.length}:`)
  found.forEach(c => console.log(`  ✓ ${c.name} (${c.phone})`))

  console.log(`\nNOT FOUND in Leads — ${missing.length}:`)
  missing.forEach(c => console.log(`  ✗ ${c.name} (${c.phone})`))

  process.exit(0)
}

run().catch(err => {
  console.error('\nFailed:', err?.code || err?.message || err)
  if (err?.code === 'auth/invalid-credential' || err?.code === 'auth/wrong-password') {
    console.error('Check GALAXY_BACKUP_EMAIL and GALAXY_BACKUP_PASSWORD.\n')
  }
  process.exit(1)
})
