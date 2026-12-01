import type { Role } from '../../lib/types'

export const ROLE_LABELS: Record<Role, string> = {
  owner: 'Owner',
  admin: 'Admin',
  creator: 'Creator',
  viewer: 'Viewer',
}

export const ROLE_HELP: Record<Role, string> = {
  owner: 'Everything, including the domain, single sign-on and other owners.',
  admin: 'Manages the company, people and every video.',
  creator: 'Uploads videos and shares their own.',
  viewer: 'Watches the company library.',
}

/** Roles a person may grant: only owners grant owner and admin (auth enforces this too). */
export function grantableRoles(actor: Role): Role[] {
  return actor === 'owner' ? ['owner', 'admin', 'creator', 'viewer'] : ['creator', 'viewer']
}
