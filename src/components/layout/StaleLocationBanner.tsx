import { useNavigate } from 'react-router-dom'
import { MapPinOff } from 'lucide-react'
import { useStaleEmployees } from '../../hooks/useStaleEmployees'

function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true })
}

// In-app counterpart to the OS-level push notification (check-stale-locations
// + sw.js) — this one needs no notification permission or push subscription
// at all, just Firestore access, so it always works as a fallback/primary
// way to see who's disconnected. Unlike FollowUpBell, this stays visible
// the whole time an employee is stale rather than cycling on/off — that's
// the actual ask: visible for as long as the outage lasts, gone the moment
// they reconnect, no dismiss button because there's nothing to dismiss.
export function StaleLocationBanner() {
  const { enabled, stale } = useStaleEmployees()
  const navigate = useNavigate()

  if (!enabled || stale.length === 0) return null

  return (
    <div
      onClick={() => navigate('/projects/team-map')}
      className="shrink-0 cursor-pointer"
      style={{
        background: 'linear-gradient(135deg, #7f1d1d, #991b1b)',
        color: '#fff',
        borderBottom: '2px solid #ef4444',
        boxShadow: '0 2px 16px rgba(239,68,68,0.25)',
        padding: '10px 20px',
        display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 800, fontSize: 15, whiteSpace: 'nowrap' }}>
        <MapPinOff className="w-5 h-5" style={{ color: '#fff' }} />
        {stale.length > 1 ? `${stale.length} employees' locations lost` : 'Employee location lost'}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', fontSize: 13 }}>
        {stale.slice(0, 6).map(e => (
          <div key={e.id} style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
            <span style={{ fontWeight: 600 }}>{e.name}</span>
            <span style={{ color: '#fecaca', fontWeight: 700 }}>{e.locationOff ? 'location off · ' : ''}since {formatTime(e.lastSeenMs)}</span>
          </div>
        ))}
        {stale.length > 6 && (
          <span style={{ color: '#fecaca' }}>+{stale.length - 6} more</span>
        )}
      </div>
    </div>
  )
}
