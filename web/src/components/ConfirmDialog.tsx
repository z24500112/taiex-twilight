import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import './ConfirmDialog.css'

export type ConfirmRequest = {
  title: string
  message?: ReactNode
  confirm?: string
  cancel?: string
  /** A destructive action: the confirm button is red and focus starts on cancel. */
  danger?: boolean
}

/** A confirmation in the site's own dialog instead of the browser's confirm():
 *  `const [ask, dialog] = useConfirm()`, render `dialog`, and `await ask({...})`
 *  resolves true when confirmed, false when cancelled, closed or Esc. */
export function useConfirm(): [(request: ConfirmRequest) => Promise<boolean>, ReactNode] {
  const [pending, setPending] = useState<{ request: ConfirmRequest; resolve: (ok: boolean) => void } | null>(null)
  const ask = useCallback((request: ConfirmRequest) => new Promise<boolean>(resolve => setPending({ request, resolve })), [])
  const close = useCallback((ok: boolean) => setPending(current => { current?.resolve(ok); return null }), [])
  return [ask, pending ? <ConfirmDialog {...pending.request} onClose={close}/> : null]
}

function ConfirmDialog({ title, message, confirm = '確定', cancel = '取消', danger = false, onClose }: ConfirmRequest & { onClose: (ok: boolean) => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useEffect(() => {
    const dialog = ref.current!, trigger = document.activeElement as HTMLElement | null
    dialog.showModal()
    // showModal() focuses the first button; start where the browser's confirm
    // would, except that a destructive action starts on cancel.
    dialog.querySelector<HTMLButtonElement>('[data-initial]')?.focus()
    return () => {
      dialog.close()
      if (trigger?.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [])
  return <dialog ref={ref} className="confirm-dialog" aria-labelledby={id + '-title'} aria-describedby={message ? id + '-message' : undefined}
    // React passes events up the component tree, not the DOM tree: keep Esc,
    // clicks and the submit from reaching a dialog this one is opened from.
    onCancel={e => { e.preventDefault(); e.stopPropagation(); onClose(false) }}
    onKeyDown={e => e.stopPropagation()}
    onClick={e => { e.stopPropagation(); if (e.target === e.currentTarget) onClose(false) }}>
    <form className="confirm-surface" onSubmit={e => { e.preventDefault(); e.stopPropagation(); onClose(true) }}>
      <h2 id={id + '-title'}>{title}</h2>
      {message && <div id={id + '-message'} className="confirm-message">{message}</div>}
      <div className="confirm-actions">
        <button type="button" data-initial={danger || undefined} onClick={() => onClose(false)}>{cancel}</button>
        <button type="submit" className={danger ? 'confirm-danger' : 'primary'} data-initial={!danger || undefined}>{confirm}</button>
      </div>
    </form>
  </dialog>
}
