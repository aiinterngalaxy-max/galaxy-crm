/**
 * One-off seed: adds the Switch and Light suppliers from the user's spreadsheet.
 *
 * USAGE
 *   set GALAXY_BACKUP_EMAIL=you@example.com
 *   set GALAXY_BACKUP_PASSWORD=yourpassword
 *   node scripts/seed-suppliers.mjs
 *
 * Reuses the same env vars as backup-firestore.mjs — sign-in is required because
 * security rules deny writes to anonymous callers. Safe to re-run: it always
 * creates new docs (no dedup), so only run it once.
 */
import { initializeApp } from 'firebase/app'
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth'
import { getFirestore, collection, addDoc, serverTimestamp } from 'firebase/firestore'

const firebaseConfig = {
  apiKey:            'AIzaSyDkf5CBWbAtISfbo5bWIRJvi9qX88DyogU',
  authDomain:        'galaxy-crm-7d4dc.firebaseapp.com',
  projectId:         'galaxy-crm-7d4dc',
  storageBucket:     'galaxy-crm-7d4dc.firebasestorage.app',
  messagingSenderId: '934034711347',
  appId:             '1:934034711347:web:9a43f300fcd86ebab8d446',
}

const switchSuppliers = [
  { name: 'Yijia Intelligence', code: 'YI01', type: 'Switch' },
  { name: 'Lezu Smart Technology Co., Ltd.', code: 'AB02', type: 'Switch' },
  { name: 'Shenzhen Keeper Cloud Power Co.,Ltd', code: 'KE03', type: 'Switch' },
  { name: 'Ningbo wukong intel tech co ltd', code: 'NG04', type: 'Switch' },
]

const lightSuppliers = [
  ['Aman Enterprises', 'Cob light'],
  ['Bhavesh', 'Cob light'],
  ['Digitech', 'Cob light'],
  ['LED Craft', 'Cob light'],
  ['Star Eagle', 'Cob light'],
  ['Aman Enterprises', 'LED Light'],
  ['Bhavesh', 'LED Light'],
  ['Digitech', 'LED Light'],
  ['LED Craft', 'LED Light'],
  ['Star Eagle', 'LED Light'],
  ['SV Light (Sumit)', 'LED Light'],
  ['Avant (Regency)', 'LED Light'],
  ['Amentis', 'LED Light'],
  ['AMFive', 'Profile Patti'],
  ['Aman Enterprises', 'Profile Patti'],
  ['Digitech', 'Profile Patti'],
  ['Aman Enterprises', 'Magnetic Track'],
  ['Bhavesh', 'Magnetic Track'],
  ['Digitech', 'Magnetic Track'],
  ['LED Craft', 'Magnetic Track'],
  ['Fides Lighting', 'Magnetic Track'],
  ['Amentis', 'Magnetic Track'],
  ['Aman Enterprises', 'Lazer Light'],
  ['Digitech', 'Lazer Light'],
  ['LED Craft', 'Lazer Light'],
  ['Amentis', 'Lazer Light'],
  ['Satish Market', 'CCTV Camera'],
  ['Data Force', 'Router'],
  ['Azaad', 'Hardware Material'],
]

async function run() {
  const email = process.env.GALAXY_BACKUP_EMAIL
  const password = process.env.GALAXY_BACKUP_PASSWORD

  if (!email || !password) {
    console.error(
      '\nMissing credentials.\n\n' +
        'Set them first:\n' +
        '  set GALAXY_BACKUP_EMAIL=you@example.com\n' +
        '  set GALAXY_BACKUP_PASSWORD=yourpassword\n' +
        '  node scripts/seed-suppliers.mjs\n',
    )
    process.exit(1)
  }

  const app = initializeApp(firebaseConfig)
  const db = getFirestore(app)

  console.log('Signing in…')
  const cred = await signInWithEmailAndPassword(getAuth(app), email, password)
  const createdBy = cred.user.uid
  const createdByName = email

  let created = 0

  console.log('\nAdding Switch suppliers…')
  for (const s of switchSuppliers) {
    await addDoc(collection(db, 'suppliers'), {
      category: 'switches',
      name: s.name,
      code: s.code,
      type: s.type,
      contact: '',
      address: '',
      notes: '',
      createdBy, createdByName,
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    })
    created++
    console.log(`  + ${s.code} (${s.name})`)
  }

  console.log('\nAdding Light suppliers…')
  for (const [name, type] of lightSuppliers) {
    await addDoc(collection(db, 'suppliers'), {
      category: 'light',
      name,
      type,
      contact: '',
      address: '',
      notes: '',
      createdBy, createdByName,
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    })
    created++
    console.log(`  + ${name} — ${type}`)
  }

  console.log(`\nDone. Created ${created} supplier documents.`)
  process.exit(0)
}

run().catch(err => {
  console.error('\nSeed failed:', err?.code || err?.message || err)
  if (err?.code === 'auth/invalid-credential' || err?.code === 'auth/wrong-password') {
    console.error('Check GALAXY_BACKUP_EMAIL and GALAXY_BACKUP_PASSWORD.\n')
  }
  process.exit(1)
})
