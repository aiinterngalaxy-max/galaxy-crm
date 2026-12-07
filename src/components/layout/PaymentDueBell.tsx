import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { IndianRupee } from 'lucide-react'
import { formatCurrency } from '../../lib/utils'
import type { PaymentDueItem } from '../../hooks/usePaymentDue'

// The red banner shows only on the Projects pages, once an hour for 10 seconds - never in
// between. The hour is counted across page changes and reloads (saved in localStorage).
const SHOW_DURATION_MS = 10_000
const BANNER_INTERVAL_MS = 60 * 60_000
const LAST_SHOWN_KEY = 'paymentBannerLastShown'
// Browser pop-up (when notifications are allowed) repeats hourly while still unpaid.
const POPUP_INTERVAL_MS = 60 * 60_000
const LAST_POPUP_KEY = 'paymentPopupLastShown'

const lastAt = (k: string) => Number(localStorage.getItem(k) || 0)

export function PaymentDueBell({ due }: { due: PaymentDueItem[] }) {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const onProjects = pathname === '/projects' || pathname.startsWith('/projects/')
  const [visible, setVisible] = useState(false)
  const anyBanner = due.length > 0 && onProjects

  useEffect(() => {
    if (!anyBanner) { setVisible(false); return }
    let hide: ReturnType<typeof setTimeout> | undefined
    const check = () => {
      if (Date.now() - lastAt(LAST_SHOWN_KEY) < BANNER_INTERVAL_MS) return
      localStorage.setItem(LAST_SHOWN_KEY, String(Date.now()))
      setVisible(true)
      hide = setTimeout(() => setVisible(false), SHOW_DURATION_MS)
    }
    check()
    const t = setInterval(check, 30_000)
    return () => { clearInterval(t); if (hide) clearTimeout(hide) }
  }, [anyBanner])

  // Browser pop-up, like the lead follow-up one: now, then hourly while still unpaid.
  const anyDue = due.length > 0
  useEffect(() => {
    if (!anyDue || !('Notification' in window)) return
    const fire = () => {
      if (Notification.permission !== 'granted') return
      if (Date.now() - lastAt(LAST_POPUP_KEY) < POPUP_INTERVAL_MS) return
      localStorage.setItem(LAST_POPUP_KEY, String(Date.now()))
      const first = due[0]
      const name = first.project.title || first.project.projectCode || 'Project'
      new Notification('Galaxy CRM - Payment Pending', {
        body: due.length > 1
          ? `${due.length} clients still owe payment - ${name}: ${formatCurrency(first.balance)} due`
          : `${name}: ${formatCurrency(first.balance)} still to be received (site ${first.workPercent}% done, paid ${first.paidPercent}%)`,
        icon: '/galaxy-logo.png',
        tag: 'payment-due',
      })
    }
    if (Notification.permission === 'default') Notification.requestPermission().then(fire).catch(() => {})
    else fire()
    const t = setInterval(fire, 60_000)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anyDue])

  if (!anyBanner || !visible) return null

  return (
    <div
      onClick={() => navigate(due.length === 1 ? `/projects/${due[0].project.id}` : '/projects')}
      className="shrink-0 cursor-pointer"
      style={{
        background: 'linear-gradient(135deg, #dc2626, #7f1d1d)',
        color: '#fff',
        borderBottom: '2px solid #f87171',
        boxShadow: '0 2px 16px rgba(220,38,38,0.4)',
        padding: '10px 20px',
        display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 800, fontSize: 15, whiteSpace: 'nowrap' }}>
        <IndianRupee className="w-5 h-5 animate-pulse" style={{ color: '#fff' }} />
        {due.length > 1 ? `${due.length} clients - payment pending` : '1 client - payment pending'}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', fontSize: 13 }}>
        {due.slice(0, 5).map(d => (
          <div key={d.project.id} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontWeight: 600 }}>{d.project.customerName || d.project.title}</span>
            <span style={{ color: '#fecaca', fontWeight: 700 }}>{formatCurrency(d.balance)} due</span>
            <span style={{ background: 'rgba(0,0,0,0.25)', fontWeight: 700, fontSize: 11, padding: '1px 7px', borderRadius: 999, whiteSpace: 'nowrap' }}>
              site {d.workPercent}% - paid {d.paidPercent}%
            </span>
          </div>
        ))}
        {due.length > 5 && <span style={{ color: '#fecaca' }}>+{due.length - 5} more</span>}
      </div>
    </div>
  )
}
