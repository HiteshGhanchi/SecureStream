import { useId, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react'

type Common = {
  label: string
  hint?: ReactNode
  /** Shown only after the person has interacted with the field (CSS :user-invalid). */
  error?: string
  /** An error from the server, shown now whatever the field's state. */
  serverError?: string | null
}

type Ids = { inputId: string; hintId?: string; errorId: string; serverErrorId: string }

function useIds(id: string | undefined, hasHint: boolean): Ids {
  const autoId = useId()
  const inputId = id ?? autoId
  return {
    inputId,
    hintId: hasHint ? `${inputId}-hint` : undefined,
    errorId: `${inputId}-error`,
    serverErrorId: `${inputId}-server-error`,
  }
}

/** aria-describedby: the hint, plus the server error while one shows. The interaction error is
 * added and removed by lib/fieldAria (it follows :user-invalid, which React cannot see). */
function describedBy(ids: Ids, serverError?: string | null): string | undefined {
  return [ids.hintId, serverError ? ids.serverErrorId : undefined].filter(Boolean).join(' ') || undefined
}

function Label({ ids, label, hint }: { ids: Ids; label: string; hint?: ReactNode }) {
  return (
    <>
      <label htmlFor={ids.inputId} className="field__label">
        {label}
      </label>
      {hint ? (
        <span id={ids.hintId} className="field__hint">
          {hint}
        </span>
      ) : null}
    </>
  )
}

function Errors({ ids, error, serverError }: { ids: Ids; error?: string; serverError?: string | null }) {
  return (
    <>
      {error ? (
        <p id={ids.errorId} className="field__error">
          <span role="img" aria-label="Error">
            ⚠
          </span>{' '}
          {error}
        </p>
      ) : null}
      {serverError ? (
        <p id={ids.serverErrorId} className="field__error field__error--server">
          <span role="img" aria-label="Error">
            ⚠
          </span>{' '}
          {serverError}
        </p>
      ) : null}
    </>
  )
}

/** A labelled input. The hint sits above it so autocomplete popups do not cover it. */
export function TextField({ label, hint, error, serverError, id, ...input }: Common & InputHTMLAttributes<HTMLInputElement>) {
  const ids = useIds(id, Boolean(hint))
  return (
    <div className="field">
      <Label ids={ids} label={label} hint={hint} />
      <input
        id={ids.inputId}
        className="input"
        aria-describedby={describedBy(ids, serverError)}
        aria-invalid={serverError ? true : undefined}
        data-error={error ? ids.errorId : undefined}
        {...input}
      />
      <Errors ids={ids} error={error} serverError={serverError} />
    </div>
  )
}

export function TextAreaField({ label, hint, error, serverError, id, ...textarea }: Common & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const ids = useIds(id, Boolean(hint))
  return (
    <div className="field">
      <Label ids={ids} label={label} hint={hint} />
      <textarea
        id={ids.inputId}
        className="input input--textarea"
        aria-describedby={describedBy(ids, serverError)}
        aria-invalid={serverError ? true : undefined}
        data-error={error ? ids.errorId : undefined}
        {...textarea}
      />
      <Errors ids={ids} error={error} serverError={serverError} />
    </div>
  )
}

export function SelectField({ label, hint, id, children, ...select }: Omit<Common, 'error' | 'serverError'> & SelectHTMLAttributes<HTMLSelectElement>) {
  const ids = useIds(id, Boolean(hint))
  return (
    <div className="field">
      <Label ids={ids} label={label} hint={hint} />
      <select id={ids.inputId} className="input" aria-describedby={ids.hintId} {...select}>
        {children}
      </select>
    </div>
  )
}
