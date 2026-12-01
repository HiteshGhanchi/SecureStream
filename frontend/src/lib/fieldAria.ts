/**
 * Keep screen readers in step with the visual validation state. Errors are styled with CSS
 * :user-invalid (they appear only after the person leaves or changes a field, or submits), but
 * that does not set aria-invalid. This sets aria-invalid to match, lists the field's error
 * message (the id in data-error) in aria-describedby only while it shows, and announces a
 * new error once through one polite live region.
 */

const FIELDS = 'input, select, textarea'

function linkError(el: HTMLElement, shown: boolean): void {
  const errorId = el.dataset.error
  if (!errorId) return
  const ids = (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter((id) => id && id !== errorId)
  if (shown) ids.push(errorId)
  if (ids.length) el.setAttribute('aria-describedby', ids.join(' '))
  else el.removeAttribute('aria-describedby')
}

function spokenText(node: Element): string {
  const copy = node.cloneNode(true) as Element
  copy.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove())
  copy.querySelectorAll('[role="img"][aria-label]').forEach((n) => n.replaceWith(`${n.getAttribute('aria-label')}: `))
  return (copy.textContent ?? '').replace(/\s+/g, ' ').trim()
}

export function installFieldAria(doc: Document = document): () => void {
  const announcer = doc.createElement('div')
  announcer.setAttribute('aria-live', 'polite')
  announcer.className = 'visually-hidden'
  doc.body.append(announcer)

  let timer: number | undefined
  let announcedField: Element | null = null
  const flagged = new WeakSet<Element>()
  const announced = new WeakSet<Element>()

  const announce = (el: HTMLInputElement) => {
    const error = el.dataset.error ? doc.getElementById(el.dataset.error) : null
    if (!error) return
    const label = el.labels?.[0] ? `${spokenText(el.labels[0])}: ` : ''
    window.clearTimeout(timer)
    announcer.textContent = ''
    announcedField = el
    // Wait until the screen reader has read the field that receives focus next.
    timer = window.setTimeout(() => {
      announcer.textContent = label + spokenText(error)
    }, 500)
  }

  const sync = (target: EventTarget | null, shouldAnnounce = false) => {
    const el = target as HTMLInputElement | null
    if (!el?.matches?.(FIELDS) || !el.dataset.error) return
    const invalid = el.matches(':user-invalid')
    if (invalid) {
      if (shouldAnnounce && !announced.has(el)) {
        announce(el)
        announced.add(el)
      }
      el.setAttribute('aria-invalid', 'true')
      linkError(el, true)
      flagged.add(el)
    } else if (flagged.has(el)) {
      el.setAttribute('aria-invalid', 'false')
      linkError(el, false)
      flagged.delete(el)
      announced.delete(el)
      if (announcedField === el) {
        window.clearTimeout(timer)
        announcer.textContent = ''
      }
    }
  }

  const onBlur = (e: Event) => sync(e.target, true)
  const onInput = (e: Event) => sync(e.target)
  const onChange = (e: Event) => sync(e.target, true)
  // A failed submit moves focus to the first invalid field, which reads its error.
  const onInvalid = (e: Event) => {
    if (e.target instanceof Element) announced.add(e.target)
    sync(e.target)
  }

  doc.addEventListener('blur', onBlur, true)
  doc.addEventListener('input', onInput)
  doc.addEventListener('change', onChange, true)
  doc.addEventListener('invalid', onInvalid, true)

  return () => {
    doc.removeEventListener('blur', onBlur, true)
    doc.removeEventListener('input', onInput)
    doc.removeEventListener('change', onChange, true)
    doc.removeEventListener('invalid', onInvalid, true)
    announcer.remove()
  }
}
