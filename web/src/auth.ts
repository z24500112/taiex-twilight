export type NoticeIdentity = { role?: string; status?: string }

// Match the server's active administrator rule; unknown/loading identities fail closed.
export function isAdministrator(user: NoticeIdentity | null | undefined): boolean {
  return user?.role === 'admin' && user.status === 'active'
}
