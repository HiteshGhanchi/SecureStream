import { expect, type APIRequestContext, type Page } from '@playwright/test'

export const MAILPIT_URL = process.env.MAILPIT_URL ?? 'http://localhost:8025'
// Dev-only accounts from keycloak/import/*-realm.json.
export const DEV_PASSWORD = 'TestPassword123!'

/** Sign in through the app: email → company IdP (dev Keycloak) → back to the library. */
export async function signInWithSso(page: Page, email: string): Promise<void> {
  await page.goto('/login')
  await page.getByLabel('Work email').fill(email)
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.waitForURL(/\/realms\/company[ab]\//)
  await page.locator('#username').fill(email)
  await page.locator('#password').fill(DEV_PASSWORD)
  await page.locator('#kc-login').click()
  await page.waitForURL('**/videos')
  await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible()
}

type MailpitSummary = { ID: string; Subject: string; Created: string }

/** The newest email to `to` whose subject contains `subjectPart`, waiting for it to arrive. */
export async function waitForEmail(request: APIRequestContext, to: string, subjectPart: string): Promise<{ subject: string; text: string }> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const res = await request.get(`${MAILPIT_URL}/api/v1/search`, { params: { query: `to:${to}`, limit: '20' } })
    const { messages } = (await res.json()) as { messages: MailpitSummary[] }
    const match = messages.find((m) => m.Subject.includes(subjectPart))
    if (match) {
      const full = (await (await request.get(`${MAILPIT_URL}/api/v1/message/${match.ID}`)).json()) as { Subject: string; Text: string }
      return { subject: full.Subject, text: full.Text }
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error(`No email to ${to} with "${subjectPart}" within 30 s`)
}

/** Play the page's video muted and check time really advances (segments load and decode). */
export async function expectVideoPlays(page: Page): Promise<void> {
  const video = page.locator('video')
  await expect(video).toBeVisible()
  await video.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true
    await v.play()
  })
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 20_000 }).toBeGreaterThan(1)
}

export const API_URL = process.env['E2E_API_URL'] ?? 'http://localhost:8001'

/**
 * The access token the app gets from /auth/refresh after the next sign-in on this page. Start it
 * before signing in. Used to call the API directly, as an attacker with a valid session could.
 */
export function captureAccessToken(page: Page): Promise<string> {
  return page
    .waitForResponse((r) => r.url() === `${API_URL}/auth/refresh` && r.request().method() === 'POST' && r.ok())
    .then(async (r) => ((await r.json()) as { access_token: string }).access_token)
}
