import { useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import {
  LayoutDashboard, Users2, UserSquare2, FileText, FolderKanban,
  ClipboardList, Sparkles, Bell, Settings,
  Building2, ChevronRight, LogOut, Package, ChevronDown, Target, UserCog, Trash2, Calculator, PlayCircle, Bot,
} from 'lucide-react'
import { cn, canAccess, ROLE_LABELS, getInitials } from '../../lib/utils'
import { useAuth } from '../../contexts/AuthContext'
import { signOut } from '../../lib/firebase'
import toast from 'react-hot-toast'

interface SubItem {
  label: string
  path: string
}

interface NavItem {
  label: string
  icon: React.ReactNode
  path: string
  module: string
  badge?: number
  children?: SubItem[]
}

const NAV_ITEMS: NavItem[] = [
  { label: 'Dashboard',      icon: <LayoutDashboard className="w-4 h-4" />, path: '/',                module: 'dashboard' },
  { label: 'Leads',          icon: <Users2 className="w-4 h-4" />,          path: '/leads',           module: 'leads' },
  { label: 'B2B Campaign',   icon: <Target className="w-4 h-4" />,          path: '/b2b-campaign',    module: 'b2b-campaign' },
  { label: 'B2B Partners',   icon: <Building2 className="w-4 h-4" />,       path: '/partners',        module: 'partners' },
  { label: 'Customers',      icon: <UserSquare2 className="w-4 h-4" />,     path: '/customers',       module: 'customers' },
  { label: 'Quotations',     icon: <FileText className="w-4 h-4" />,        path: '/quotations',      module: 'quotations' },
  { label: 'Projects',       icon: <FolderKanban className="w-4 h-4" />,    path: '/projects',        module: 'projects' },
  { label: 'Daily Reports',  icon: <ClipboardList className="w-4 h-4" />,   path: '/daily-reports',   module: 'daily-reports' },
  { label: 'Demo Log',       icon: <PlayCircle className="w-4 h-4" />,      path: '/demo-log',        module: 'demo-log' },
  { label: 'Digital Twin',   icon: <Bot className="w-4 h-4" />,           path: '/digital-twin',    module: 'digital-twin' },
  { label: 'Content Studio', icon: <Sparkles className="w-4 h-4" />,        path: '/content-studio',  module: 'content-studio' },
  {
    label: 'Inventory', icon: <Package className="w-4 h-4" />, path: '/inventory', module: 'inventory',
    children: [
      { label: 'Elysia',       path: '/inventory/elysia' },
      { label: 'Vitrum',       path: '/inventory/vitrum' },
      { label: 'Ariss',        path: '/inventory/ariss' },
      { label: 'Curtains',     path: '/inventory/curtains' },
      { label: 'General',      path: '/inventory/general' },
      { label: 'Lights',       path: '/inventory/lights' },
      { label: '⚠ Non-Working', path: '/inventory/non-working' },
    ],
  },
  { label: 'Accounts',       icon: <Calculator className="w-4 h-4" />,      path: '/accounts',        module: 'accounts' },
  { label: 'HR',             icon: <UserCog className="w-4 h-4" />,         path: '/hr',              module: 'hr' },
  { label: 'Notifications',  icon: <Bell className="w-4 h-4" />,            path: '/notifications',   module: 'notifications' },
  { label: 'Settings',       icon: <Settings className="w-4 h-4" />,        path: '/settings',        module: 'settings' },
  { label: 'Recycle Bin',   icon: <Trash2 className="w-4 h-4" />,          path: '/recycle-bin',     module: 'recycle-bin' },
]

interface SidebarProps {
  collapsed?: boolean
  onToggle?: () => void
  onNavClick?: () => void
}

export function Sidebar({ collapsed = false, onNavClick }: SidebarProps) {
  const { user, role } = useAuth()
  const location = useLocation()
  const navigate = useNavigate()
  const [expanded, setExpanded] = useState<string[]>(() => {
    // auto-expand if already on a child path
    return location.pathname.startsWith('/inventory') ? ['/inventory'] : []
  })

  const { rolePermissions } = useAuth()

  const visibleItems = NAV_ITEMS.filter((item) => {
    if (!role) return false
    if (role === 'super_admin') return true
    if (item.module === 'dashboard') return true
    // Use custom permissions from Firestore if available, else fall back to hardcoded
    if (rolePermissions && rolePermissions[role]) {
      return rolePermissions[role].includes(item.module)
    }
    return canAccess(role, item.module)
  })

  const handleSignOut = async () => {
    try {
      await signOut()
      toast.success('Signed out')
    } catch {
      toast.error('Sign out failed')
    }
  }

  return (
    <aside
      className={cn(
        'h-screen flex flex-col transition-all duration-200',
        collapsed ? 'w-16' : 'w-60'
      )}
      style={{
        background: 'var(--sidebar-bg)',
        backdropFilter: 'blur(32px) saturate(180%)',
        WebkitBackdropFilter: 'blur(32px) saturate(180%)',
        borderRight: '1px solid var(--sidebar-border)',
      }}
    >
      {/* Logo */}
      <div className={cn('flex items-center gap-3 px-4 py-4 border-b border-gray-800', collapsed && 'justify-center px-0')}>
        <img
          src="/galaxy-logo.png"
          alt="Galaxy"
          className={cn('shrink-0 object-contain', collapsed ? 'w-9 h-9' : 'w-10 h-10')}
        />
        {!collapsed && (
          <div className="min-w-0">
            <p className="text-sm font-bold leading-none" style={{ color: '#C9A840' }}>Galaxy</p>
            <p className="text-xs text-gray-500 mt-0.5 truncate">Home Automation CRM</p>
          </div>
        )}
      </div>

      {/* Company switcher — super_admin only */}
      {role === 'super_admin' && !collapsed && (
        <div className="px-3 py-2 border-b border-gray-800">
          <div className="flex rounded-lg overflow-hidden border border-gray-700/60" style={{ background: 'rgba(255,255,255,0.03)' }}>
            <button
              className="flex-1 py-1.5 text-xs font-semibold transition-colors"
              style={{ background: 'linear-gradient(135deg,rgba(201,168,64,0.25),rgba(201,168,64,0.1))', color: '#C9A840', borderRight: '1px solid rgba(107,114,128,0.3)' }}
            >
              Galaxy
            </button>
            <button
              onClick={() => { navigate('/topz'); onNavClick?.() }}
              className="flex-1 py-1.5 text-xs font-semibold text-gray-400 hover:text-yellow-300 hover:bg-yellow-900/10 transition-colors"
            >
              Topz Cab
            </button>
          </div>
        </div>
      )}

      {/* Nav */}
      <nav data-tour="sidebar-nav" className="flex-1 overflow-y-auto py-3 px-2 space-y-0.5">
        {visibleItems.map((item) => {
          const isActive =
            item.path === '/'
              ? location.pathname === '/'
              : location.pathname.startsWith(item.path)
          const isExpanded = expanded.includes(item.path)

          if (item.children && !collapsed) {
            return (
              <div key={item.path}>
                <button
                  onClick={() => setExpanded(prev =>
                    prev.includes(item.path) ? prev.filter(p => p !== item.path) : [...prev, item.path]
                  )}
                  className={cn(
                    'sidebar-item w-full text-left',
                    isActive ? 'sidebar-item-active' : 'sidebar-item-inactive'
                  )}
                >
                  <span className="shrink-0">{item.icon}</span>
                  <span className="flex-1 truncate text-left">{item.label}</span>
                  <ChevronDown className={cn('w-3.5 h-3.5 ml-auto transition-transform duration-200', isExpanded && 'rotate-180')} />
                </button>
                {isExpanded && (
                  <div className="mt-0.5 ml-3 pl-3 border-l border-gray-800 space-y-0.5">
                    {item.children.map(child => {
                      const childActive = location.pathname === child.path
                      return (
                        <Link
                          key={child.path}
                          to={child.path}
                          onClick={onNavClick}
                          className={cn(
                            'sidebar-item text-xs',
                            childActive ? 'sidebar-item-active' : 'sidebar-item-inactive'
                          )}
                        >
                          <span className="flex-1 truncate">{child.label}</span>
                          {childActive && <ChevronRight className="w-3 h-3 opacity-60 ml-auto" />}
                        </Link>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          }

          return (
            <Link
              key={item.path}
              to={item.path}
              title={collapsed ? item.label : undefined}
              onClick={onNavClick}
              data-tour={
                item.path === '/notifications' ? 'notifications' :
                item.path === '/settings' ? 'settings' : undefined
              }
              className={cn(
                'sidebar-item',
                isActive ? 'sidebar-item-active' : 'sidebar-item-inactive',
                collapsed && 'justify-center px-0'
              )}
            >
              <span className="shrink-0">{item.icon}</span>
              {!collapsed && (
                <>
                  <span className="flex-1 truncate">{item.label}</span>
                  {item.badge ? (
                    <span className="ml-auto text-xs rounded-full w-4 h-4 flex items-center justify-center font-bold" style={{ background: '#C9A840', color: '#0A0A0F' }}>
                      {item.badge}
                    </span>
                  ) : isActive ? (
                    <ChevronRight className="w-3.5 h-3.5 opacity-60 ml-auto" />
                  ) : null}
                </>
              )}
            </Link>
          )
        })}
      </nav>

      {/* User */}
      <div className={cn('border-t border-gray-800 p-3', collapsed && 'flex justify-center')}>
        {!collapsed ? (
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold shrink-0" style={{ background: '#C9A84033', color: '#C9A840', border: '1px solid #C9A84055' }}>
              {user ? getInitials(user.name) : '?'}
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-xs font-semibold text-gray-200 truncate">{user?.name}</p>
              <p className="text-xs text-gray-500 truncate">{role ? ROLE_LABELS[role] : ''}</p>
            </div>
            <button
              onClick={handleSignOut}
              title="Sign out"
              className="text-gray-600 hover:text-gray-300 transition-colors"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        ) : (
          <button
            onClick={handleSignOut}
            title="Sign out"
            className="text-gray-600 hover:text-red-400 transition-colors"
          >
            <LogOut className="w-4 h-4" />
          </button>
        )}
      </div>
    </aside>
  )
}
