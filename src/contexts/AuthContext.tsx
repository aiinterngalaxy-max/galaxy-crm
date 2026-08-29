import React, { createContext, useContext, useEffect, useState } from 'react'
import { onAuthStateChanged, signOut, type User as FirebaseUser } from 'firebase/auth'
import { doc, getDoc, setDoc, serverTimestamp, collection, addDoc } from 'firebase/firestore'
import { auth, db, isFirebaseConfigured } from '../lib/firebase'
import type { User, UserRole } from '../types'
import type { RolePermissionsMap } from '../modules/settings/RolePermissionsTab'
import { loadRolePermissions } from '../modules/settings/RolePermissionsTab'

interface AuthContextValue {
  firebaseUser: FirebaseUser | null
  user: User | null
  role: UserRole | null
  loading: boolean
  isManagement: boolean
  isAdmin: boolean
  rolePermissions: RolePermissionsMap | null
}

const AuthContext = createContext<AuthContextValue>({
  firebaseUser: null,
  user: null,
  role: null,
  loading: true,
  isManagement: false,
  isAdmin: false,
  rolePermissions: null,
})

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null)
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(true)
  const [rolePermissions, setRolePermissions] = useState<RolePermissionsMap | null>(null)

  useEffect(() => {
    loadRolePermissions().then(setRolePermissions).catch(() => {})
  }, [])

  useEffect(() => {
    if (!isFirebaseConfigured) {
      setLoading(false)
      return
    }

    // Watchdog: onAuthStateChanged's first callback can be delayed indefinitely
    // by a hung network call inside the Auth SDK itself (confirmed live 2026-08-29
    // — a broken Auth endpoint left the whole app stuck on a blank loading screen
    // for every visitor, with no error anywhere, because the SDK never got the
    // chance to fire its callback at all). Nothing inside that callback can
    // protect against never being called, so force loading off from outside it
    // after a timeout — worst case the user briefly sees the login page and can
    // retry, instead of the app being permanently stuck for everyone.
    const watchdog = setTimeout(() => {
      console.error('Auth state check did not resolve within 8s — showing login page instead of hanging forever.')
      setLoading(false)
    }, 8000)

    const unsub = onAuthStateChanged(auth, async (fbUser) => {
      clearTimeout(watchdog)
      setFirebaseUser(fbUser)

      if (!fbUser) {
        setUser(null)
        setLoading(false)
        return
      }

      try {
        const userDocRef = doc(db, 'users', fbUser.uid)
        const userSnap = await getDoc(userDocRef)

        if (userSnap.exists()) {
          const data = userSnap.data() as Omit<User, 'id'>
          if (data.isActive === false) {
            await signOut(auth)
            setUser(null)
            setLoading(false)
            return
          }
          setUser({ id: fbUser.uid, ...data })
          await setDoc(userDocRef, { lastLoginAt: serverTimestamp() }, { merge: true })
        } else {
          // First login — set to pending, admin must approve
          const newUser: Omit<User, 'id'> = {
            name: fbUser.displayName || 'New User',
            email: fbUser.email || '',
            role: 'pending',
            department: 'business_development',
            isActive: false,
            avatarUrl: fbUser.photoURL || undefined,
            createdAt: serverTimestamp() as ReturnType<typeof serverTimestamp> as User['createdAt'],
            lastLoginAt: serverTimestamp() as ReturnType<typeof serverTimestamp> as User['lastLoginAt'],
          }
          await setDoc(userDocRef, newUser)
          setUser({ id: fbUser.uid, ...newUser } as User)

          // Create access request so admin can approve
          await addDoc(collection(db, 'accessRequests'), {
            userId: fbUser.uid,
            userName: fbUser.displayName || 'New User',
            userEmail: fbUser.email || '',
            userAvatar: fbUser.photoURL || '',
            status: 'pending',
            createdAt: serverTimestamp(),
          })
        }
      } catch (err) {
        console.error('Error fetching user profile:', err)
      } finally {
        setLoading(false)
      }
    })

    return () => {
      clearTimeout(watchdog)
      unsub()
    }
  }, [])

  const role = user?.role ?? null
  const isManagement = role === 'management' || role === 'super_admin'
  const isAdmin = role === 'super_admin'

  return (
    <AuthContext.Provider value={{ firebaseUser, user, role, loading, isManagement, isAdmin, rolePermissions }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  return useContext(AuthContext)
}
