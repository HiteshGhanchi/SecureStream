import type { Paddle } from '@paddle/paddle-js'
import { api } from './api'
import { refreshAccessToken } from './session'
import type { BillingState, CheckoutConfig } from './types'

let paddle: Promise<Paddle | undefined> | null = null

/**
 * Paddle.js, loaded on first use only (its script comes from cdn.paddle.com, as Paddle requires).
 * `onCompleted` runs when the buyer finishes paying in the overlay.
 */
export function loadPaddle(config: CheckoutConfig, onCompleted: () => void): Promise<Paddle | undefined> {
  if (!paddle) {
    paddle = import('@paddle/paddle-js').then(({ initializePaddle }) =>
      initializePaddle({
        environment: config.environment === 'sandbox' ? 'sandbox' : 'production',
        token: config.client_token ?? '',
        eventCallback: (event) => {
          if (event.name === 'checkout.completed') onCompleted()
        },
      }),
    )
  }
  return paddle
}

export async function openPaddleCheckout(config: CheckoutConfig, transactionId: string, onCompleted: () => void): Promise<void> {
  const instance = await loadPaddle(config, onCompleted)
  if (!instance) throw new Error('The payment window could not be loaded. Check your connection or ad blocker.')
  instance.Checkout.open({ transactionId, settings: { displayMode: 'overlay', theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light' } })
}

/**
 * Plan changes take effect when the payment provider's webhook reaches auth (ADR 0010). Poll until
 * `done(state)` holds, then refresh the access token so its plan and limits are current.
 */
export async function waitForBilling(done: (state: BillingState) => boolean, timeoutMs = 60_000): Promise<BillingState | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = await api<BillingState>('/auth/billing')
    if (done(state)) {
      // The change is in; a failed refresh only delays the new limits until the next one.
      await refreshAccessToken().catch(() => undefined)
      return state
    }
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }
  return null
}

export function formatMoney(minorUnits: number, currency: string): string {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(minorUnits / 100)
}
