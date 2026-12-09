import { useEffect, useId, useRef, type ReactNode } from 'react'

type Props = {
  open: boolean
  title: string
  onClose: () => void
  children: ReactNode
  /** Click outside closes it too (browsers without `closedby` fall back to Esc only). */
  lightDismiss?: boolean
  wide?: boolean
}

/**
 * A native modal <dialog>: the browser makes the page inert, keeps focus inside, closes on
 * Esc and returns focus to the button that opened it. Opened with showModal() from an
 * effect because React controls when it is open.
 */
export function Dialog({ open, title, onClose, children, lightDismiss = false, wide = false }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) dialog.showModal()
    if (!open && dialog.open) dialog.close()
  }, [open])

  return (
    <dialog
      ref={ref}
      className={wide ? 'dialog dialog--wide' : 'dialog'}
      aria-labelledby={titleId}
      onClose={onClose}
      {...({ closedby: lightDismiss ? 'any' : 'closerequest' } as Record<string, string>)}
    >
      <header className="dialog__header">
        <h1 id={titleId} className="dialog__title">
          {title}
        </h1>
        <button type="button" className="icon-button" aria-label="Close" onClick={() => ref.current?.close()}>
          <svg aria-hidden="true" viewBox="0 0 16 16">
            <path d="M3 3l10 10M13 3L3 13" />
          </svg>
        </button>
      </header>
      <div className="dialog__body">{open ? children : null}</div>
    </dialog>
  )
}
