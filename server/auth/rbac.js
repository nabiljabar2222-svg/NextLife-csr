// Role-based access control. Data scoping is enforced in the data layer
// (see reporting/queries.js), so the AI can never see more than its user.
import { all } from '../db/index.js';

export const ROLES = {
  owner:         { label: 'Agency Owner',  defaultScope: 'agency' },
  admin:         { label: 'Administrator', defaultScope: 'agency' },
  sales_manager: { label: 'Sales Manager', defaultScope: 'team' },
  agent:         { label: 'Agent',         defaultScope: 'own' },
  csr:           { label: 'CSR',           defaultScope: 'agency' },
};

const P = {
  'policies.read':        ['owner', 'admin', 'sales_manager', 'agent', 'csr'],
  'clients.contact.read': ['owner', 'admin', 'sales_manager', 'agent', 'csr'],
  'commissions.read':     ['owner', 'admin', 'sales_manager', 'agent'],
  'crm.write':            ['owner', 'admin', 'sales_manager', 'csr'],
  'discrepancies.resolve':['owner', 'admin', 'csr'],
  'sync.run':             ['owner', 'admin', 'csr'],
  'carrier.enter':        ['owner', 'admin', 'sales_manager', 'csr'], // record what a carrier portal shows
  'documents.upload':     ['owner', 'admin', 'csr'],
  'integrations.manage':  ['owner', 'admin'],
  'users.manage':         ['owner', 'admin'],
  'audit.read':           ['owner', 'admin'],
  'settings.manage':      ['owner', 'admin'],
  'dashboard.filter_agents': ['owner', 'admin', 'sales_manager', 'csr'],
};
export const PERMISSIONS = Object.keys(P);

export function grantsFor(user) {
  if (!user._grants) user._grants = all('SELECT grant_key FROM user_grants WHERE user_id = ?', [user.id]).map((r) => r.grant_key);
  return user._grants;
}

export function can(user, perm) {
  if (!user || !user.active) return false;
  if (P[perm]?.includes(user.role)) return true;
  return grantsFor(user).includes(`perm:${perm}`);
}

export function scopeOf(user) {
  const g = grantsFor(user);
  if (g.includes('scope:agency')) return 'agency';
  if (g.includes('scope:team') && ROLES[user.role].defaultScope === 'own') return 'team';
  return ROLES[user.role].defaultScope;
}

/**
 * Agent ids this user may see. null = every agent (agency scope).
 * 'own' -> the user's own agent record; 'team' -> agents managed by the user;
 * plus any explicit 'view_agent:<id>' grants from management.
 */
export function visibleAgentIds(user) {
  const scope = scopeOf(user);
  if (scope === 'agency') return null;
  const ids = new Set();
  if (user.agent_id) ids.add(user.agent_id);
  if (scope === 'team') for (const r of all('SELECT id FROM agents WHERE manager_user_id = ?', [user.id])) ids.add(r.id);
  for (const g of grantsFor(user)) if (g.startsWith('view_agent:')) ids.add(g.slice(11));
  return [...ids];
}

export function canSeeAgent(user, agentId) {
  const v = visibleAgentIds(user);
  return v === null || v.includes(agentId);
}

/** SQL fragment restricting policies alias `p` to the user's scope. */
export function scopeSql(user, alias = 'p') {
  const v = visibleAgentIds(user);
  if (v === null) return { sql: '1=1', params: [] };
  if (v.length === 0) return { sql: '0=1', params: [] };
  return { sql: `${alias}.agent_id IN (${v.map(() => '?').join(',')})`, params: v };
}

export function describeAccess(user) {
  return {
    role: user.role,
    roleLabel: ROLES[user.role].label,
    scope: scopeOf(user),
    visibleAgentIds: visibleAgentIds(user),
    permissions: PERMISSIONS.filter((p) => can(user, p)),
  };
}
