import type {ReactNode} from 'react'
import type {NotifyKind} from '../notifications'

/** The ways a notification is sent, drawn. */
export const methodIcons:Record<NotifyKind,ReactNode>={
  browser:<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="15" rx="2"/><path d="M3 9h18M8 13h8"/></svg>,
  telegram:<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M21 4 3 11.5l6.5 2.2L12 20l3.4-4.3L20 19z"/><path d="m9.5 13.7 8-6.2"/></svg>,
  discord:<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M4 5h16v11H10l-5 4v-4H4z"/><path d="M8 9.5h8M8 12.5h5"/></svg>,
}
