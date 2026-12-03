import type { ReactNode } from 'react'
import { useIsAdministrator } from './AuthContext'

/** Omit management-only content from the rendered tree for every other identity. */
export function AdminOnly({ children }: { children: ReactNode }) {
  return useIsAdministrator() ? <>{children}</> : null
}
