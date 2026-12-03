import type { Paddle } from '@paddle/paddle-js'
import { api } from './api'
import { refreshAccessToken } from './session'
import type { BillingState, CheckoutConfig } from './types'

let paddle: Promise<Paddle | undefined> | null = null
// Paddle.js takes one event callback at initialisation; every checkout replaces what it should do.
let onCheckoutCompleted: () => void = () => undefined

/** Paddle.js, loaded on first use only (its script comes from cdn.paddle.com, as Paddle requires). */
function loadPaddle(config: CheckoutConfig): Promise<Paddle | undefined> {
  if (!paddle) {
    paddle = import('@paddle/paddle-js')
      .then(({ initializePaddle }) =>
        initializePaddle({
          environment: config.environment === 'sandbox' ? 'sandbox' : 'production',
          token: config.client_token ?? '',
          eventCallback: (event) => {
            if (event.name === 'checkout.completed') onCheckoutCompleted()
          },
        }),
      )
      .then((instance) => {
        if (!instance) paddle = null // blocked script (ad blocker, offline): let the next click retry
        return instance
      })
      .catch((err: unknown) => {
        paddle = null
        throw err
      })
  }
  return paddle
}

/** Open Paddle's checkout overlay for a transaction auth created. `onCompleted` runs once paid. */
export async function openPaddleCheckout(config: CheckoutConfig, transactionId: string, onCompleted: () => void): Promise<void> {
  onCheckoutCompleted = onCompleted
  const instance = await loadPaddle(config)
  if (!instance) throw new Error('The payment window could not be loaded. Check your connection or ad blocker.')
  const theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  instance.Checkout.open({ transactionId, settings: { displayMode: 'overlay', theme } })
}

/**
 * Plan changes take effect when the payment provider's webhook reaches auth (ADR 0010). Poll until
 * `done(state)` holds, then refresh the access token so its plan and limits are current. A failed
 * poll (rate limit, network) is retried; `signal` stops polling when the page goes away.
 */
export async function waitForBilling(done: (state: BillingState) => boolean, timeoutMs = 60_000, signal?: AbortSignal): Promise<BillingState | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && !signal?.aborted) {
    try {
      const state = await api<BillingState>('/auth/billing', { signal })
      if (done(state)) {
        // The change is in; a failed refresh only delays the new limits until the next one.
        await refreshAccessToken().catch(() => undefined)
        return state
      }
    } catch (err) {
      if (signal?.aborted) return null
      void err // try again on the next round
    }
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }
  return null
}

/** Amounts arrive in the currency's minor unit: cents for USD, whole yen for JPY. */
export function formatMoney(minorUnits: number, currency: string): string {
  const format = new Intl.NumberFormat(undefined, { style: 'currency', currency })
  const digits = format.resolvedOptions().maximumFractionDigits ?? 2
  return format.format(minorUnits / 10 ** digits)
}

/**
 * Open a link fetched after a click in a new tab. The tab is opened during the click (later, after
 * an await, browsers block it as a popup) and pointed at the link once it arrives.
 */
export async function openFetchedLink(fetchUrl: () => Promise<string | null>): Promise<boolean> {
  const tab = window.open('', '_blank')
  try {
    const url = await fetchUrl()
    if (!url) {
      tab?.close()
      return false
    }
    if (tab) {
      tab.opener = null
      tab.location.href = url
    } else {
      window.location.assign(url)
    }
    return true
  } catch (err) {
    tab?.close()
    throw err
  }
}
