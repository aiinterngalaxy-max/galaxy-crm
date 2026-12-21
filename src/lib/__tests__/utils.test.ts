import { describe, it, expect } from 'vitest'
import {
  calculateLeadScore,
  getLeadScoreBreakdown,
  getLeadFlagColor,
  canAccess,
  formatCurrency,
  formatCurrencyShort,
  getScoreColor,
  getInitials,
  truncate,
} from '../utils'
import type { UserRole } from '../../types'

// ─── calculateLeadScore ────────────────────────────────────────────────────────

describe('calculateLeadScore', () => {
  it('scores a brand-new lead with no source bonus at 10', () => {
    expect(calculateLeadScore({})).toBe(10)
    expect(calculateLeadScore({ status: 'new', source: 'other' })).toBe(10)
  })

  it.each([
    ['referral', 12], ['cold_call', 13], ['linkedin', 14], ['google_ads', 15],
    ['meta_ads', 16], ['instagram', 16], ['facebook', 16],
    ['justdial', 17], ['indiamart', 17], ['partner', 18], ['breville', 18], ['other', 10],
  ])('new lead from %s scores %i', (source, expected) => {
    expect(calculateLeadScore({ status: 'new', source })).toBe(expected)
  })

  it('adds 15 per stage, Floor Plan before Demo', () => {
    const at = (status: string) => calculateLeadScore({ status, source: 'referral' })
    expect(['new', 'contacted', 'qualified', 'floor_plan', 'demo', 'quote_sent'].map(at))
      .toEqual([12, 27, 42, 57, 72, 87])
  })

  it('Google Ads walk-through never passes 100 before Confirm', () => {
    const at = (status: string) => calculateLeadScore({ status, source: 'google_ads' })
    expect(['new', 'contacted', 'qualified', 'floor_plan', 'demo', 'quote_sent'].map(at))
      .toEqual([15, 30, 45, 60, 75, 90])
  })

  it('Confirm is always exactly 100, whatever the source', () => {
    for (const source of ['referral', 'partner', 'google_ads', 'other', undefined]) {
      expect(calculateLeadScore({ status: 'won', source })).toBe(100)
    }
  })

  it('Not Required drops the score to 0', () => {
    expect(calculateLeadScore({ status: 'lost', source: 'partner' })).toBe(0)
  })

  it('is recomputed from the current stage, so moving back removes points', () => {
    expect(calculateLeadScore({ status: 'quote_sent', source: 'referral' })).toBe(87)
    expect(calculateLeadScore({ status: 'contacted', source: 'referral' })).toBe(27)
  })

  it('ignores budget, floor plan, demo flag, quotes and calls', () => {
    expect(calculateLeadScore({
      status: 'new', estimatedBudget: 1000000, floorPlanUrl: 'x', demoGiven: true, quoteCount: 5, callCount: 9,
    })).toBe(10)
  })
})

// ─── getLeadScoreBreakdown ─────────────────────────────────────────────────────

describe('getLeadScoreBreakdown', () => {
  it('always includes the base row', () => {
    expect(getLeadScoreBreakdown({})).toEqual([{ label: 'Base', points: 10 }])
  })

  it('breakdown total equals the score for every stage', () => {
    for (const status of ['new', 'contacted', 'qualified', 'floor_plan', 'demo', 'quote_sent', 'won', 'lost']) {
      const lead = { status, source: 'partner' }
      const total = getLeadScoreBreakdown(lead).reduce((s, r) => s + r.points, 0)
      expect(total).toBe(calculateLeadScore(lead))
    }
  })
})

// ─── getLeadFlagColor ──────────────────────────────────────────────────────────

describe('getLeadFlagColor', () => {
  it('shows green for a Confirm lead', () => {
    expect(getLeadFlagColor({ status: 'won' } as any)).toBe('green')
  })

  it('Confirm stays green even with an old negative note', () => {
    expect(getLeadFlagColor({ status: 'won', flaggedNegative: true } as any)).toBe('green')
  })

  it('Not Required stays red', () => {
    expect(getLeadFlagColor({ status: 'lost' } as any)).toBe('red')
  })
})

// ─── canAccess ────────────────────────────────────────────────────────────────

describe('canAccess', () => {
  const fullAccessRoles: UserRole[] = ['super_admin', 'management', 'ai_team']
  const modules = ['leads', 'partners', 'customers', 'quotations', 'projects',
    'daily-reports', 'notifications', 'content-studio', 'settings']

  fullAccessRoles.forEach(role => {
    it(`${role} can access every module`, () => {
      modules.forEach(mod => {
        expect(canAccess(role, mod)).toBe(true)
      })
    })
  })

  it('bd_exec can access leads and partners', () => {
    expect(canAccess('bd_exec', 'leads')).toBe(true)
    expect(canAccess('bd_exec', 'partners')).toBe(true)
  })

  it('bd_exec can access customers but not quotations', () => {
    expect(canAccess('bd_exec', 'customers')).toBe(true)
    expect(canAccess('bd_exec', 'quotations')).toBe(false)
  })

  it('project_manager can access customers, quotations, projects', () => {
    expect(canAccess('project_manager', 'customers')).toBe(true)
    expect(canAccess('project_manager', 'quotations')).toBe(true)
    expect(canAccess('project_manager', 'projects')).toBe(true)
  })

  it('project_manager cannot access leads', () => {
    expect(canAccess('project_manager', 'leads')).toBe(false)
  })

  it('marketing can only access content-studio (plus daily-reports and notifications)', () => {
    expect(canAccess('marketing', 'content-studio')).toBe(true)
    expect(canAccess('marketing', 'daily-reports')).toBe(true)
    expect(canAccess('marketing', 'notifications')).toBe(true)
    expect(canAccess('marketing', 'leads')).toBe(false)
    expect(canAccess('marketing', 'projects')).toBe(false)
  })

  it('settings is blocked for all non-fullAccess roles', () => {
    const restricted: UserRole[] = ['bd_exec', 'project_manager', 'marketing', 'dept_head']
    restricted.forEach(role => {
      expect(canAccess(role, 'settings')).toBe(false)
    })
  })

  it('bd_exec and dept_head can access follow-ups', () => {
    expect(canAccess('bd_exec', 'follow-ups')).toBe(true)
    expect(canAccess('dept_head', 'follow-ups')).toBe(true)
    expect(canAccess('marketing', 'follow-ups')).toBe(false)
    expect(canAccess('project_manager', 'follow-ups')).toBe(false)
  })

  it('super_admin and management can access inventory', () => {
    expect(canAccess('super_admin', 'inventory')).toBe(true)
    expect(canAccess('management', 'inventory')).toBe(true)
    expect(canAccess('bd_exec', 'inventory')).toBe(false)
  })

  it('returns false for unknown module', () => {
    expect(canAccess('bd_exec', 'nonexistent-module')).toBe(false)
  })

  it('pending role cannot access anything', () => {
    modules.forEach(mod => {
      expect(canAccess('pending', mod)).toBe(false)
    })
  })
})

// ─── formatCurrency ───────────────────────────────────────────────────────────

describe('formatCurrency', () => {
  it('formats zero', () => {
    expect(formatCurrency(0)).toBe('₹0')
  })

  it('formats null as ₹0', () => {
    expect(formatCurrency(null)).toBe('₹0')
  })

  it('formats undefined as ₹0', () => {
    expect(formatCurrency(undefined)).toBe('₹0')
  })

  it('formats a lakh amount', () => {
    const result = formatCurrency(100000)
    expect(result).toContain('₹')
    expect(result).toContain('1,00,000')
  })

  it('formats a large crore amount', () => {
    const result = formatCurrency(10000000)
    expect(result).toContain('₹')
    expect(result).toContain('1,00,00,000')
  })
})

describe('formatCurrencyShort', () => {
  it('shows K for thousands', () => {
    expect(formatCurrencyShort(50000)).toBe('₹50K')
  })

  it('shows L for lakhs', () => {
    expect(formatCurrencyShort(500000)).toBe('₹5.0L')
  })

  it('shows L for amounts >= 10L (divides by 10L)', () => {
    // 25 lakh = 2,500,000 → 2,500,000 / 1,000,000 = 2.5L
    expect(formatCurrencyShort(2500000)).toBe('₹2.5L')
  })

  it('shows raw for small values', () => {
    expect(formatCurrencyShort(500)).toBe('₹500')
  })
})

// ─── getScoreColor ────────────────────────────────────────────────────────────

describe('getScoreColor', () => {
  it('green for 75+', () => {
    expect(getScoreColor(75)).toBe('text-green-400')
    expect(getScoreColor(100)).toBe('text-green-400')
  })

  it('yellow for 50-74', () => {
    expect(getScoreColor(50)).toBe('text-yellow-400')
    expect(getScoreColor(74)).toBe('text-yellow-400')
  })

  it('orange for 25-49', () => {
    expect(getScoreColor(25)).toBe('text-orange-400')
    expect(getScoreColor(49)).toBe('text-orange-400')
  })

  it('red for below 25', () => {
    expect(getScoreColor(0)).toBe('text-red-400')
    expect(getScoreColor(24)).toBe('text-red-400')
  })
})

// ─── getInitials ──────────────────────────────────────────────────────────────

describe('getInitials', () => {
  it('returns two initials for full name', () => {
    expect(getInitials('Raj Sharma')).toBe('RS')
  })

  it('returns one initial for single name', () => {
    expect(getInitials('Raj')).toBe('R')
  })

  it('caps at two characters for long names', () => {
    expect(getInitials('Raj Kumar Sharma')).toBe('RK')
  })

  it('uppercases', () => {
    expect(getInitials('raj sharma')).toBe('RS')
  })
})

// ─── truncate ─────────────────────────────────────────────────────────────────

describe('truncate', () => {
  it('does not truncate short strings', () => {
    expect(truncate('hello', 10)).toBe('hello')
  })

  it('truncates and appends ellipsis', () => {
    expect(truncate('hello world', 5)).toBe('hello…')
  })

  it('exact length is not truncated', () => {
    expect(truncate('hello', 5)).toBe('hello')
  })
})
