/**
 * One-off seed: adds employee names to the roster (Projects > Employees).
 *
 * USAGE
 *   set GALAXY_BACKUP_EMAIL=you@example.com
 *   set GALAXY_BACKUP_PASSWORD=yourpassword
 *   node scripts/seed-employees.mjs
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

const names = ['Dheeraj', 'Sufiyan', 'Somesh', 'Amit', 'Shahid', 'Majid', 'Darshan']

async function run() {
  const email = process.env.GALAXY_BACKUP_EMAIL
  const password = process.env.GALAXY_BACKUP_PASSWORD

  if (!email || !password) {
    console.error(
      '\nMissing credentials.\n\n' +
        'Set them first:\n' +
        '  set GALAXY_BACKUP_EMAIL=you@example.com\n' +
        '  set GALAXY_BACKUP_PASSWORD=yourpassword\n' +
        '  node scripts/seed-employees.mjs\n',
    )
    process.exit(1)
  }

  const app = initializeApp(firebaseConfig)
  const db = getFirestore(app)

  console.log('Signing in…')
  const cred = await signInWithEmailAndPassword(getAuth(app), email, password)
  const createdBy = cred.user.uid
  const createdByName = email

  console.log('\nAdding employees…')
  for (const name of names) {
    await addDoc(collection(db, 'employees'), {
      name,
      contact: '',
      notes: '',
      createdBy, createdByName,
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    })
    console.log(`  + ${name}`)
  }

  console.log(`\nDone. Created ${names.length} employee documents.`)
  process.exit(0)
}

run().catch(err => {
  console.error('\nSeed failed:', err?.code || err?.message || err)
  if (err?.code === 'auth/invalid-credential' || err?.code === 'auth/wrong-password') {
    console.error('Check GALAXY_BACKUP_EMAIL and GALAXY_BACKUP_PASSWORD.\n')
  }
  process.exit(1)
})
