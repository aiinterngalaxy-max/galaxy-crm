import { useState } from 'react'
import { Outlet } from 'react-router-dom'
import { Sidebar } from './Sidebar'
import { Header } from './Header'
import { Toaster } from 'react-hot-toast'
import { useAuth } from '../../contexts/AuthContext'
import { useFollowUpNotifier } from '../../hooks/useFollowUpNotifier'
import { useFollowUpReminders } from '../../hooks/useFollowUpReminders'
import { useContentDueReminders } from '../../hooks/useContentDueReminders'
import { useScrollRestoration } from '../../hooks/useScrollRestoration'
import { useLocationTracking } from '../../hooks/useLocationTracking'
import { HelpTour } from '../ui/HelpTour'
import { CRMChatbot } from '../../modules/chatbot/CRMChatbot'
import { FollowUpBell } from './FollowUpBell'

export function Layout() {
  const [collapsed, setCollapsed] = useState(false)
  const [mobileOpen, setMobileOpen] = useState(false)
  const { user, role } = useAuth()

  const isBD = ['super_admin', 'management', 'bd_exec', 'dept_head'].includes(role ?? '')
  useFollowUpNotifier(user?.id, isBD)
  useFollowUpReminders()
  // Same roles Content Studio's own notifications already reach (super_admin
  // + marketing team) — no point reminding someone about a video due date
  // when nothing else in the pipeline notifies them either.
  const hasContentStudio = ['super_admin', 'management', 'marketing', 'dept_head'].includes(role ?? '')
  useContentDueReminders(user?.id, hasContentStudio)
  // Every signed-in user shares their live position while the app is open —
  // powers the "Team Location" widget on the Management dashboard. Browser
  // location permission is the actual gate; this just wires it up for
  // everyone rather than only management, since it's the whole team being
  // located, not just the people viewing the widget.
  useLocationTracking(user?.id, !!user)
  // <main> is the scroll container, so going back to a list must put the scroll
  // position back by hand — the browser can't do it for us.
  const mainRef = useScrollRestoration()

  return (
    <div className="relative w-full h-screen overflow-hidden">
      {/* App layout */}
      <div className="flex h-screen overflow-hidden">
        {/* Sidebar — desktop only */}
        <div className="hidden md:block shrink-0">
          <Sidebar collapsed={collapsed} />
        </div>

        {/* Mobile sidebar drawer */}
        {mobileOpen && (
          <>
            <div className="fixed inset-0 z-40 bg-black/60 md:hidden" onClick={() => setMobileOpen(false)} />
            <div className="fixed inset-y-0 left-0 z-50 md:hidden">
              <Sidebar onNavClick={() => setMobileOpen(false)} />
            </div>
          </>
        )}

        {/* Main content */}
        <div className="flex flex-col flex-1 min-w-0 overflow-hidden">
          <Header
            collapsed={collapsed}
            onToggle={() => {
              if (window.innerWidth < 768) setMobileOpen(o => !o)
              else setCollapsed(c => !c)
            }}
          />
          <main ref={mainRef} className="flex-1 overflow-y-auto">
            <div className="p-5 md:p-6 max-w-screen-2xl mx-auto animate-fade-in">
              <Outlet />
            </div>
          </main>
        </div>
      </div>

      <HelpTour />
      <CRMChatbot />
      <FollowUpBell />

      <Toaster
        position="top-right"
        // Extra clearance below the app header + page title/button row (e.g.
        // Leads page's Demo Done / Follow-up / New Lead buttons) — toasts
        // render fixed to the viewport regardless of page content, so
        // without this gap a tall toast (like the follow-up reminder) can
        // land right on top of buttons that sit near the top of the page.
        containerStyle={{ top: 150 }}
        toastOptions={{
          style: {
            background: '#1f2937',
            color: '#f9fafb',
            border: '1px solid #374151',
            borderRadius: '10px',
            fontSize: '13px',
          },
          success: { iconTheme: { primary: '#22c55e', secondary: '#1f2937' } },
          error:   { iconTheme: { primary: '#ef4444', secondary: '#1f2937' } },
        }}
      />
    </div>
  )
}
