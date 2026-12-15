import { lazy, Suspense } from 'react'
import { Routes, Route, Navigate } from 'react-router-dom'
import { Capacitor } from '@capacitor/core'
import { ErrorBoundary } from './components/ErrorBoundary'
import { AuthProvider, useAuth } from './contexts/AuthContext'
import { ThemeProvider, useTheme } from './contexts/ThemeContext'
import { Layout } from './components/layout/Layout'
import { LoginPage } from './modules/auth/LoginPage'
import { DemoFeedbackPage } from './modules/leads/DemoFeedbackPage'
import { EmployeeCheckIn } from './modules/projects/EmployeeCheckIn'
import { NativeCheckIn } from './modules/projects/NativeCheckIn'
import { PendingApprovalPage } from './modules/auth/PendingApprovalPage'
import { ChooseAppPage } from './modules/auth/ChooseAppPage'
import { PageLoader } from './components/ui/LoadingSpinner'
import { canAccess } from './lib/utils'
import type { UserRole } from './types'

const DashboardRouter = lazy(() => import('./modules/dashboard/DashboardRouter').then(m => ({ default: m.DashboardRouter })))
const LeadsPage = lazy(() => import('./modules/leads/LeadsPage').then(m => ({ default: m.LeadsPage })))
const LeadDetail = lazy(() => import('./modules/leads/LeadDetail').then(m => ({ default: m.LeadDetail })))
const CustomersPage = lazy(() => import('./modules/customers/CustomersPage').then(m => ({ default: m.CustomersPage })))
const CustomerDetail = lazy(() => import('./modules/customers/CustomerDetail').then(m => ({ default: m.CustomerDetail })))
const QuotationsPage = lazy(() => import('./modules/quotations/QuotationsPage').then(m => ({ default: m.QuotationsPage })))
const QuotationBuilder = lazy(() => import('./modules/quotations/QuotationBuilder').then(m => ({ default: m.QuotationBuilder })))
const BOQPreview = lazy(() => import('./modules/quotations/BOQPreview').then(m => ({ default: m.BOQPreview })))
const ProjectsPage = lazy(() => import('./modules/projects/ProjectsPage').then(m => ({ default: m.ProjectsPage })))
const ProjectDetail = lazy(() => import('./modules/projects/ProjectDetail').then(m => ({ default: m.ProjectDetail })))
const IconsPage = lazy(() => import('./modules/projects/IconsPage').then(m => ({ default: m.IconsPage })))
const SuppliersPage = lazy(() => import('./modules/projects/SuppliersPage').then(m => ({ default: m.SuppliersPage })))
const EmployeesPage = lazy(() => import('./modules/projects/EmployeesPage').then(m => ({ default: m.EmployeesPage })))
const TeamMapPage = lazy(() => import('./modules/projects/TeamMapPage').then(m => ({ default: m.TeamMapPage })))
const DailyReportsPage = lazy(() => import('./modules/daily-reports/DailyReportsPage').then(m => ({ default: m.DailyReportsPage })))
const DigitalTwinPage = lazy(() => import('./modules/digital-twin/DigitalTwinPage').then(m => ({ default: m.DigitalTwinPage })))
const DemoLogPage = lazy(() => import('./modules/demo-log/DemoLogPage').then(m => ({ default: m.DemoLogPage })))
const ContentStudioLayout = lazy(() => import('./components/content-studio/ContentStudioLayout').then(m => ({ default: m.ContentStudioLayout })))
const OverviewPage = lazy(() => import('./pages/content-studio/OverviewPage').then(m => ({ default: m.OverviewPage })))
const BrandsPage = lazy(() => import('./pages/content-studio/BrandsPage').then(m => ({ default: m.BrandsPage })))
const PipelinePage = lazy(() => import('./pages/content-studio/PipelinePage').then(m => ({ default: m.PipelinePage })))
const IdeasPage = lazy(() => import('./pages/content-studio/IdeasPage').then(m => ({ default: m.IdeasPage })))
const ScriptsPage = lazy(() => import('./pages/content-studio/ScriptsPage').then(m => ({ default: m.ScriptsPage })))
const EditingPage = lazy(() => import('./pages/content-studio/EditingPage').then(m => ({ default: m.EditingPage })))
const VideoStudioPage = lazy(() => import('./pages/content-studio/VideoStudioPage').then(m => ({ default: m.VideoStudioPage })))
const VideoEditWorkspacePage = lazy(() => import('./pages/content-studio/VideoEditWorkspacePage').then(m => ({ default: m.VideoEditWorkspacePage })))
const CalendarPage = lazy(() => import('./pages/content-studio/CalendarPage').then(m => ({ default: m.CalendarPage })))
const ShootsPage = lazy(() => import('./pages/content-studio/ShootsPage').then(m => ({ default: m.ShootsPage })))
const PerformancePage = lazy(() => import('./pages/content-studio/PerformancePage').then(m => ({ default: m.PerformancePage })))
const InsightsPage = lazy(() => import('./pages/content-studio/InsightsPage').then(m => ({ default: m.InsightsPage })))
const ReportsPage = lazy(() => import('./pages/content-studio/ReportsPage').then(m => ({ default: m.ReportsPage })))
const ConnectionsPage = lazy(() => import('./pages/content-studio/ConnectionsPage').then(m => ({ default: m.ConnectionsPage })))
const ActivityPage = lazy(() => import('./pages/content-studio/ActivityPage').then(m => ({ default: m.ActivityPage })))
const NotificationsPage = lazy(() => import('./modules/notifications/NotificationsPage').then(m => ({ default: m.NotificationsPage })))
const FollowUpsPage = lazy(() => import('./modules/leads/FollowUpsPage').then(m => ({ default: m.FollowUpsPage })))
const DemoFollowUpsPage = lazy(() => import('./modules/leads/DemoFollowUpsPage').then(m => ({ default: m.DemoFollowUpsPage })))
const PartnersPage = lazy(() => import('./modules/partners/PartnersPage').then(m => ({ default: m.PartnersPage })))
const PartnerDetail = lazy(() => import('./modules/partners/PartnerDetail').then(m => ({ default: m.PartnerDetail })))
const SettingsPage = lazy(() => import('./modules/settings/SettingsPage').then(m => ({ default: m.SettingsPage })))
const InventoryPage = lazy(() => import('./modules/inventory/InventoryPage').then(m => ({ default: m.InventoryPage })))
const NonWorkingPage = lazy(() => import('./modules/inventory/NonWorkingPage').then(m => ({ default: m.NonWorkingPage })))
const B2BCampaignPage = lazy(() => import('./modules/b2b/B2BCampaignPage').then(m => ({ default: m.B2BCampaignPage })))
const HRPage = lazy(() => import('./modules/hr/HRPage').then(m => ({ default: m.HRPage })))
const AccountsPage = lazy(() => import('./modules/accounts/AccountsPage').then(m => ({ default: m.AccountsPage })))
const DocumentsUploadPage = lazy(() => import('./modules/accounts/DocumentsUploadPage').then(m => ({ default: m.DocumentsUploadPage })))
const DocumentReviewPage = lazy(() => import('./modules/accounts/DocumentReviewPage').then(m => ({ default: m.DocumentReviewPage })))
const ShipmentsPage = lazy(() => import('./modules/accounts/ShipmentsPage').then(m => ({ default: m.ShipmentsPage })))
const FedexPage = lazy(() => import('./modules/accounts/FedexPage').then(m => ({ default: m.FedexPage })))
const TallyPage = lazy(() => import('./modules/accounts/TallyPage').then(m => ({ default: m.TallyPage })))
const GeneratedDocumentsPage = lazy(() => import('./modules/accounts/GeneratedDocumentsPage').then(m => ({ default: m.GeneratedDocumentsPage })))
const ResumeMatchPage = lazy(() => import('./modules/hr/ResumeMatchPage').then(m => ({ default: m.ResumeMatchPage })))
const JDWizard = lazy(() => import('./modules/hr/JDWizard').then(m => ({ default: m.JDWizard })))
const RecycleBin = lazy(() => import('./modules/recycle-bin/RecycleBin').then(m => ({ default: m.RecycleBin })))
const TopzLayout = lazy(() => import('./modules/topz/TopzLayout').then(m => ({ default: m.TopzLayout })))
const TopzDashboard = lazy(() => import('./modules/topz/TopzDashboard').then(m => ({ default: m.TopzDashboard })))
const TopzRateChart = lazy(() => import('./modules/topz/TopzDashboard').then(m => ({ default: m.TopzRateChart })))
const QuotationTool = lazy(() => import('./modules/topz/QuotationTool').then(m => ({ default: m.QuotationTool })))
const TopzSettings = lazy(() => import('./modules/topz/TopzSettings').then(m => ({ default: m.TopzSettings })))
const QuotationHistory = lazy(() => import('./modules/topz/QuotationHistory').then(m => ({ default: m.QuotationHistory })))
const TopzBookings = lazy(() => import('./modules/topz/Bookings').then(m => ({ default: m.Bookings })))
const TopzTerms = lazy(() => import('./modules/topz/Terms').then(m => ({ default: m.TopzTerms })))
const TopzSuppliers = lazy(() => import('./modules/topz/Suppliers').then(m => ({ default: m.Suppliers })))

// Route guard
function RequireAuth({ children }: { children: React.ReactNode }) {
  const { firebaseUser, role, loading } = useAuth()
  if (loading) return <PageLoader />
  if (!firebaseUser) return <Navigate to="/login" replace />
  if (role === 'pending') return <PendingApprovalPage />
  if (role === 'topz') return <Navigate to="/topz" replace />
  return <>{children}</>
}

function RequireTopz({ children }: { children: React.ReactNode }) {
  const { firebaseUser, role, loading } = useAuth()
  if (loading) return <PageLoader />
  if (!firebaseUser) return <Navigate to="/login" replace />
  if (role === 'pending') return <PendingApprovalPage />
  if (role !== 'topz' && role !== 'super_admin') return <Navigate to="/" replace />
  return <>{children}</>
}

// Only super_admin has both Galaxy and Topz access, so only super_admin gets
// the picker — everyone else is bounced to the one app their role grants.
function RequireChoose() {
  const { firebaseUser, role, loading } = useAuth()
  if (loading) return <PageLoader />
  if (!firebaseUser) return <Navigate to="/login" replace />
  if (role === 'pending') return <PendingApprovalPage />
  if (role !== 'super_admin') return <Navigate to={role === 'topz' ? '/topz' : '/'} replace />
  return <ChooseAppPage />
}

function RequireRole({
  children,
  module,
}: {
  children: React.ReactNode
  module: string
}) {
  const { role, rolePermissions } = useAuth()
  if (!role) return <PageLoader />
  // Mirror the Sidebar's visibility logic so the guard and the nav can never
  // disagree: prefer the custom Firestore role permissions, fall back to the
  // hardcoded defaults only when no custom permissions are configured.
  const allowed =
    role === 'super_admin' ||
    (rolePermissions && rolePermissions[role]
      ? rolePermissions[role].includes(module)
      : canAccess(role as UserRole, module))
  if (!allowed) return <Navigate to="/" replace />
  return <>{children}</>
}

function AppRoutes() {
  const { firebaseUser, role, loading } = useAuth()

  // The Capacitor Android build (see capacitor.config.ts) is a
  // single-purpose app for field employees only — it has no address bar,
  // so there's no "/checkin/:id" URL to land on, and no reason to ever
  // show the full CRM/login flow inside it. This check runs before
  // anything else in this function and short-circuits the entire rest of
  // the router.
  if (Capacitor.isNativePlatform()) {
    return <NativeCheckIn />
  }

  // Never gated on Firebase Auth's own loading state: a client opening a
  // WhatsApp-shared feedback link has no Galaxy account and nothing to wait
  // on, so this route is checked before the auth-loading fallback below
  // rather than sitting behind it like every authenticated route does.
  if (window.location.pathname.startsWith('/feedback/')) {
    return (
      <Suspense fallback={<PageLoader />}>
        <Routes>
          <Route path="/feedback/:token" element={<DemoFeedbackPage />} />
        </Routes>
      </Suspense>
    )
  }

  // Same rationale as /feedback/ above: an employee opening their check-in
  // link has no Galaxy account and nothing to wait on, so this is checked
  // before the auth-loading gate rather than sitting behind it.
  if (window.location.pathname.startsWith('/checkin/')) {
    return (
      <Suspense fallback={<PageLoader />}>
        <Routes>
          <Route path="/checkin/:employeeId" element={<EmployeeCheckIn />} />
        </Routes>
      </Suspense>
    )
  }

  if (loading) return <PageLoader />

  return (
    <Suspense fallback={<PageLoader />}>
      <Routes>
        {/* Public */}
        <Route
          path="/login"
          element={firebaseUser ? <Navigate to={role === 'super_admin' ? '/choose' : '/'} replace /> : <LoginPage />}
        />

        {/* App picker — super_admin only (the one role with both accesses) */}
        <Route path="/choose" element={<RequireChoose />} />

        {/* Protected app shell */}
        <Route
          path="/"
          element={
            <RequireAuth>
              <Layout />
            </RequireAuth>
          }
        >
          {/* Dashboard â€” everyone */}
          <Route index element={<DashboardRouter />} />

          {/* Leads */}
          <Route path="leads" element={<RequireRole module="leads"><LeadsPage /></RequireRole>} />
          <Route path="leads/:id" element={<RequireRole module="leads"><LeadDetail /></RequireRole>} />

          {/* Follow-ups — the "Follow-ups" button on the Leads page now opens the
              static Aug-Dec 2025 demo-visit list (DemoFollowUpsPage) instead of
              the live overdue-leads tracker (FollowUpsPage, kept below at a
              separate path in case it's needed again). */}
          <Route path="follow-ups" element={<RequireRole module="follow-ups"><DemoFollowUpsPage /></RequireRole>} />
          <Route path="follow-ups-live" element={<RequireRole module="follow-ups"><FollowUpsPage /></RequireRole>} />

          {/* Partners (B2B) */}
          <Route path="partners" element={<RequireRole module="partners"><PartnersPage /></RequireRole>} />
          <Route path="partners/:id" element={<RequireRole module="partners"><PartnerDetail /></RequireRole>} />

          {/* Customers */}
          <Route path="customers" element={<RequireRole module="customers"><CustomersPage /></RequireRole>} />
          <Route path="customers/:id" element={<RequireRole module="customers"><CustomerDetail /></RequireRole>} />

          {/* Quotations */}
          <Route path="quotations" element={<RequireRole module="quotations"><QuotationsPage /></RequireRole>} />
          <Route path="quotations/new" element={<RequireRole module="quotations"><QuotationBuilder /></RequireRole>} />
          <Route path="quotations/:id/edit" element={<RequireRole module="quotations"><QuotationBuilder /></RequireRole>} />
          <Route path="quotations/:id/boq" element={<RequireRole module="quotations"><BOQPreview /></RequireRole>} />

          {/* Projects */}
          <Route path="projects" element={<RequireRole module="projects"><ProjectsPage /></RequireRole>} />
          <Route path="projects/:id" element={<RequireRole module="projects"><ProjectDetail /></RequireRole>} />
          <Route path="projects/suppliers/:category" element={<RequireRole module="projects"><SuppliersPage /></RequireRole>} />
          <Route path="projects/icons" element={<RequireRole module="projects"><IconsPage /></RequireRole>} />
          <Route path="projects/employees"element={<RequireRole module="projects"><EmployeesPage /></RequireRole>} />
          <Route path="projects/team-map" element={<RequireRole module="projects"><TeamMapPage /></RequireRole>} />

          {/* Daily Reports */}
          <Route path="daily-reports" element={<RequireRole module="daily-reports"><DailyReportsPage /></RequireRole>} />

          {/* Demo Log */}
          <Route path="digital-twin" element={<RequireRole module="digital-twin"><DigitalTwinPage /></RequireRole>} />
          <Route path="demo-log" element={<RequireRole module="demo-log"><DemoLogPage /></RequireRole>} />

          {/* Content Studio */}
          <Route path="content-studio" element={<RequireRole module="content-studio"><ContentStudioLayout /></RequireRole>}>
            <Route index element={<OverviewPage />} />
            <Route path="brands" element={<BrandsPage />} />
            <Route path="pipeline" element={<PipelinePage />} />
            <Route path="ideas" element={<IdeasPage />} />
            <Route path="scripts" element={<ScriptsPage />} />
            <Route path="editing" element={<EditingPage />} />
            <Route path="editing/:id" element={<VideoStudioPage />} />
            <Route path="editing/:id/edit" element={<VideoEditWorkspacePage />} />
            <Route path="calendar" element={<CalendarPage />} />
            <Route path="shoots" element={<ShootsPage />} />
            <Route path="performance" element={<PerformancePage />} />
            <Route path="insights" element={<InsightsPage />} />
            <Route path="reports" element={<ReportsPage />} />
            <Route path="connections" element={<ConnectionsPage />} />
            <Route path="activity" element={<ActivityPage />} />
          </Route>

          {/* Notifications â€” everyone */}
          <Route path="notifications" element={<NotificationsPage />} />

          {/* B2B Campaign */}
          <Route path="b2b-campaign" element={<RequireRole module="b2b-campaign"><B2BCampaignPage /></RequireRole>} />

          {/* Inventory */}
          <Route path="inventory" element={<RequireRole module="inventory"><InventoryPage /></RequireRole>} />
          <Route path="inventory/non-working"element={<RequireRole module="inventory"><NonWorkingPage /></RequireRole>} />
          <Route path="inventory/:line" element={<RequireRole module="inventory"><InventoryPage /></RequireRole>} />

          {/* HR */}
          <Route path="accounts" element={<RequireRole module="accounts"><AccountsPage /></RequireRole>} />
          <Route path="accounts/documents" element={<RequireRole module="accounts"><DocumentsUploadPage /></RequireRole>} />
          <Route path="accounts/documents/:id" element={<RequireRole module="accounts"><DocumentReviewPage /></RequireRole>} />
          <Route path="accounts/shipments" element={<RequireRole module="accounts"><ShipmentsPage /></RequireRole>} />
          <Route path="accounts/fedex" element={<RequireRole module="accounts"><FedexPage /></RequireRole>} />
          <Route path="accounts/tally" element={<RequireRole module="accounts"><TallyPage /></RequireRole>} />
          <Route path="accounts/generated" element={<RequireRole module="accounts"><GeneratedDocumentsPage /></RequireRole>} />
          <Route path="hr" element={<RequireRole module="hr"><HRPage /></RequireRole>} />
          <Route path="recycle-bin" element={<RequireRole module="recycle-bin"><RecycleBin /></RequireRole>} />
          <Route path="hr/match" element={<RequireRole module="hr"><ResumeMatchPage /></RequireRole>} />
          <Route path="hr/new" element={<RequireRole module="hr"><JDWizard /></RequireRole>} />

          {/* Settings */}
          <Route path="settings" element={<RequireRole module="settings"><SettingsPage /></RequireRole>} />

          {/* Catch-all */}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>

        {/* Topz Cab — super_admin + topz role */}
        <Route path="/topz" element={<RequireTopz><Suspense fallback={<PageLoader />}><TopzLayout /></Suspense></RequireTopz>}>
          <Route index element={<Suspense fallback={<PageLoader />}><TopzDashboard /></Suspense>} />
          <Route path="quotation" element={<Suspense fallback={<PageLoader />}><QuotationTool /></Suspense>} />
          <Route path="quotations" element={<Suspense fallback={<PageLoader />}><QuotationHistory /></Suspense>} />
          <Route path="bookings" element={<Suspense fallback={<PageLoader />}><TopzBookings /></Suspense>} />
          <Route path="settings" element={<Suspense fallback={<PageLoader />}><TopzSettings /></Suspense>} />
          <Route path="terms" element={<Suspense fallback={<PageLoader />}><TopzTerms /></Suspense>} />
          <Route path="suppliers" element={<Suspense fallback={<PageLoader />}><TopzSuppliers /></Suspense>} />
          <Route path="rate-chart" element={<Suspense fallback={<PageLoader />}><TopzRateChart /></Suspense>} />
        </Route>

        {/* Catch-all to login */}
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    </Suspense>
  )
}

const ORBS: Record<string, { color1: string; color2: string; color3: string; color4: string } | null> = {
  'dark-cosmos': {
    color1: 'rgba(201,168,64,0.22)',
    color2: 'rgba(110,80,220,0.16)',
    color3: 'rgba(201,168,64,0.13)',
    color4: 'rgba(50,110,230,0.12)',
  },
  'light-glass': {
    color1: 'rgba(210,210,230,0.75)',
    color2: 'rgba(195,200,225,0.60)',
    color3: 'rgba(220,220,238,0.65)',
    color4: 'rgba(200,205,230,0.50)',
  },
  'funky-chaos': {
    color1: 'rgba(255,0,200,0.40)',
    color2: 'rgba(0,255,180,0.30)',
    color3: 'rgba(255,200,0,0.28)',
    color4: 'rgba(0,150,255,0.25)',
  },
  'dark-classic': null,
}

function OrbBackground() {
  const { theme } = useTheme()
  const orbs = ORBS[theme]
  if (!orbs) return null
  const s = (top?: string, left?: string, right?: string, bottom?: string, w = 600, h = 600, color = '', blur = 75) => ({
    position: 'fixed' as const, borderRadius: '50%', pointerEvents: 'none' as const,
    width: w, height: h, top, left, right, bottom,
    background: `radial-gradient(circle, ${color} 0%, transparent 70%)`,
    filter: `blur(${blur}px)`,
  })
  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 0, overflow: 'hidden', pointerEvents: 'none' }}>
      <div style={s('-5%', '5%', undefined, undefined, 650, 650, orbs.color1, 80)} />
      <div style={s('35%', undefined, '-5%', undefined, 550, 550, orbs.color2, 80)} />
      <div style={s(undefined, '20%', undefined, '-15%', 750, 550, orbs.color3, 90)} />
      <div style={s('15%', '42%', undefined, undefined, 380, 380, orbs.color4, 65)} />
    </div>
  )
}

export default function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider>
        <OrbBackground />
        <div style={{ position: 'relative', zIndex: 1 }}>
          <AuthProvider>
            <AppRoutes />
          </AuthProvider>
        </div>
      </ThemeProvider>
    </ErrorBoundary>
  )
}


