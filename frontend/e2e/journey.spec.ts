import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { API_URL, captureAccessToken, expectVideoPlays, signInWithSso, waitForEmail } from './helpers'

const here = path.dirname(fileURLToPath(import.meta.url))
const SAMPLE = path.join(here, 'fixtures', 'sample.mp4')

/**
 * The product in one journey, against the real stack: sign in with company SSO, upload, wait for
 * transcoding, watch, share with an outside recipient who verifies a code and watches, revoke the
 * link, and check another company cannot see the video at all.
 */
test('sign in, upload, watch, share, revoke, and stay invisible to another company', async ({ browser, request, playwright }) => {
  const stamp = Date.now()
  const title = `E2E clip ${stamp}`
  const recipient = `recipient-${stamp}@partner.test`

  // 1. A Company A owner signs in through Company A's identity provider.
  const owner = await browser.newContext()
  const page = await owner.newPage()
  const aliceToken = captureAccessToken(page)
  await signInWithSso(page, 'alice@companya.com')

  // 2. Upload: the file goes straight to object storage with a presigned POST.
  await page.getByRole('button', { name: 'Upload video' }).click()
  const dialog = page.getByRole('dialog', { name: 'Upload a video' })
  await dialog.locator('input[type=file]').setInputFiles(SAMPLE)
  await dialog.getByLabel('Title').fill(title)
  await dialog.getByRole('button', { name: 'Upload', exact: true }).click()
  await expect(page.getByText(`“${title}” is uploaded`)).toBeVisible()

  // 3. The library polls until the processor has written the HLS ladder.
  const card = page.locator('.video-card', { hasText: title })
  await expect(card.getByText('Ready')).toBeVisible({ timeout: 180_000 })
  await card.getByRole('link').click()
  await expect(page.getByRole('heading', { name: title })).toBeVisible()

  // 4. The owner watches, with their own email on the picture.
  await expectVideoPlays(page)
  await expect(page.locator('.player__watermark')).toContainText('alice@companya.com')
  const videoUrl = page.url()

  // 5. Share with someone outside the company.
  await page.getByRole('button', { name: 'Share', exact: true }).click()
  const share = page.getByRole('dialog', { name: /Share with people outside/ })
  await share.getByLabel('Recipients').fill(recipient)
  await share.getByRole('button', { name: 'Send invitations' }).click()
  await expect(share.getByText('Sent an invitation')).toBeVisible()
  await share.getByRole('button', { name: 'Done' }).click()
  const row = page.getByRole('row', { name: new RegExp(recipient) })
  await expect(row.getByText('Active')).toBeVisible()

  // 6. The recipient opens the invitation in their own browser (no SecureStream account).
  const invitation = await waitForEmail(request, recipient, 'shared')
  const link = invitation.text.match(/https?:\/\/\S+\/s\/[A-Za-z0-9]+/)?.[0]
  expect(link, 'invitation contains a share link').toBeTruthy()
  const outsider = await browser.newContext()
  const guest = await outsider.newPage()
  await guest.goto(link!)
  await expect(guest.getByRole('heading', { name: /shared a confidential video with you/ })).toBeVisible()
  await guest.getByRole('button', { name: 'Email me a code' }).click()
  const codeMail = await waitForEmail(request, recipient, 'code')
  const code = codeMail.subject.match(/\b(\d{6})\b/)?.[1]
  expect(code, 'code email has a 6-digit code').toBeTruthy()
  await guest.getByLabel('Code').fill(code!)
  await guest.getByRole('button', { name: 'Watch video' }).click()
  await expect(guest.getByRole('heading', { name: title })).toBeVisible()
  await expectVideoPlays(guest)
  await expect(guest.locator('.player__watermark')).toContainText(recipient)

  // 7. The owner sees the view and revokes the link; the recipient can no longer open it.
  await page.reload()
  const viewsRow = page.getByRole('row', { name: new RegExp(recipient) }).first()
  await expect(viewsRow).toBeVisible()
  await page.getByRole('row', { name: new RegExp(recipient) }).getByRole('button', { name: 'Revoke' }).first().click()
  await page.getByRole('dialog', { name: 'Revoke this link?' }).getByRole('button', { name: 'Revoke link' }).click()
  await expect(page.getByRole('row', { name: new RegExp(recipient) }).getByText('Revoked').first()).toBeVisible()
  await guest.goto(link!)
  await expect(guest.getByText('The sender has switched this link off.')).toBeVisible()

  // 8. Someone from Company B gets "not found" for Company A's video, and an empty-looking library.
  const otherCompany = await browser.newContext()
  const other = await otherCompany.newPage()
  const otherToken = captureAccessToken(other)
  await signInWithSso(other, 'testuser@companyb.com')
  await expect(other.getByText(title)).toHaveCount(0)
  await other.goto(new URL(videoUrl).pathname)
  await expect(other.getByRole('heading', { name: 'Video not found' })).toBeVisible()

  // Through the gateway with Company B's own valid token, every route naming A's video, share or
  // user answers 404 (F12; the service-level matrices cover the details).
  const asAlice = await playwright.request.newContext({ baseURL: API_URL, extraHTTPHeaders: { Authorization: `Bearer ${await aliceToken}` } })
  const asOther = await playwright.request.newContext({ baseURL: API_URL, extraHTTPHeaders: { Authorization: `Bearer ${await otherToken}` } })
  const videoId = new URL(videoUrl).pathname.split('/').pop()!
  const shareId = ((await (await asAlice.get(`/api/media/videos/${videoId}/shares`)).json()) as { shares: { id: string }[] }).shares[0]!.id
  const aliceId = ((await (await asAlice.get('/auth/me')).json()) as { user: { id: number } }).user.id
  const attempts: [string, string, object?][] = [
    ['GET', `/api/media/videos/${videoId}`],
    ['PATCH', `/api/media/videos/${videoId}`, { title: 'pwned' }],
    ['POST', `/api/media/videos/${videoId}/playback`],
    ['POST', `/api/media/videos/${videoId}/shares`, { emails: ['x@evil.test'] }],
    ['GET', `/api/media/videos/${videoId}/shares`],
    ['DELETE', `/api/media/videos/${videoId}/shares/${shareId}`],
    ['GET', `/api/media/videos/${videoId}/views`],
    ['DELETE', `/api/media/videos/${videoId}`],
    ['PATCH', `/auth/company/users/${aliceId}`, { is_active: false }],
  ]
  for (const [method, url, data] of attempts) {
    const res = await asOther.fetch(url, { method, ...(data ? { data } : {}) })
    expect(res.status(), `${method} ${url} as Company B`).toBe(404)
  }
  await Promise.all([asAlice.dispose(), asOther.dispose()])

  // 9. Clean up: the owner deletes the video.
  await page.goto(videoUrl)
  await page.getByRole('button', { name: 'Delete' }).click()
  await page.getByRole('dialog', { name: 'Delete this video?' }).getByRole('button', { name: 'Delete video' }).click()
  await page.waitForURL('**/videos')
  await expect(page.getByText(title)).toHaveCount(0)

  await Promise.all([owner.close(), outsider.close(), otherCompany.close()])
})

test('signed-out visitors are sent to sign in and the landing page explains the product', async ({ page }) => {
  await page.goto('/videos')
  await page.waitForURL(/\/login\?next=%2Fvideos/)
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Send confidential video to anyone')
})
