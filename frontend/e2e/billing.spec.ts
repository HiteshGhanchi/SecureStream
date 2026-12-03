import { expect, test } from '@playwright/test'
import { signInWithSso } from './helpers'

/**
 * Billing with the simulated provider (BILLING_PROVIDER=fake, the compose default): checkout,
 * upgrade, cancellation at period end and keeping the plan, invoices, and another company
 * unaffected. Every change goes through signed webhooks to auth, like Paddle's would.
 *
 * Company B (testuser@companyb.com) is used so the main journey's Company A stays on Free; the
 * test leaves Company B on Free again by cancelling immediately (dev simulation) at the end.
 */
test('subscribe, upgrade, cancel at period end, keep, see invoices', async ({ browser }) => {
  const context = await browser.newContext()
  const page = await context.newPage()
  await signInWithSso(page, 'testuser@companyb.com')

  await page.getByRole('link', { name: 'Plan' }).click()
  await expect(page.getByRole('heading', { name: 'This month' })).toBeVisible()
  // Start from Free even if an earlier, interrupted run left a subscription behind.
  const leftover = page.getByRole('button', { name: 'cancel now' })
  if (await leftover.isVisible()) await leftover.click()
  await expect(page.getByRole('heading', { name: /Free plan/ })).toBeVisible({ timeout: 60_000 })
  await expect(page.getByRole('heading', { name: 'This month' })).toBeVisible()

  // Checkout (simulated) for Pro.
  await page.getByRole('button', { name: 'Choose Pro' }).click()
  const checkout = page.getByRole('dialog', { name: 'Simulated checkout' })
  await checkout.getByRole('button', { name: 'Complete test payment' }).click()
  await expect(page.getByText('You are now on Pro.')).toBeVisible({ timeout: 60_000 })
  await expect(page.getByRole('heading', { name: /Pro plan/ })).toBeVisible()

  // Upgrade with a price preview.
  await page.getByRole('button', { name: 'Switch to Business' }).click()
  const switching = page.getByRole('dialog', { name: 'Switch to Business?' })
  await expect(switching.getByText(/a month/)).toBeVisible()
  await switching.getByRole('button', { name: 'Switch to Business' }).click()
  await expect(page.getByText('You are now on Business.')).toBeVisible({ timeout: 60_000 })

  // Cancel at the end of the period, then change our mind.
  await page.getByRole('button', { name: 'Move to Free at period end' }).click()
  await expect(page.getByText(/Your plan ends on/)).toBeVisible({ timeout: 60_000 })
  await page.getByRole('button', { name: 'Keep my plan' }).click()
  await expect(page.getByText('Your plan continues.')).toBeVisible({ timeout: 60_000 })

  // The first payment is listed as an invoice.
  await page.getByRole('link', { name: 'Invoices' }).click()
  await expect(page.getByRole('cell', { name: /\$58\.80/ }).first()).toBeVisible()

  // Back to Free for the next run (dev simulation of an immediate cancellation).
  await page.getByRole('link', { name: 'Plan' }).first().click()
  await page.getByRole('button', { name: 'cancel now' }).click()
  await expect(page.getByRole('heading', { name: /Free plan/ })).toBeVisible({ timeout: 60_000 })
  await context.close()
})
