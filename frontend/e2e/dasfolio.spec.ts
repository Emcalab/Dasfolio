import { expect, test } from '@playwright/test'

test.describe('Dasfolio WebKit (WKWebView-parity) E2E QA', () => {
  test('loads dashboard, verifies photo/RAW/DNG filters, and unregisters storage via in-app ConfirmDialog with zero console/5xx errors', async ({
    page,
  }) => {
    const consoleErrors: string[] = []
    const serverErrors: string[] = []

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('pageerror', (err) => consoleErrors.push(err.message))
    page.on('response', (res) => {
      if (res.status() >= 500) {
        serverErrors.push(`${res.status()} ${res.url()}`)
      }
    })

    // Simulate macOS WKWebView where native window.confirm always returns false
    await page.addInitScript(() => {
      window.confirm = () => false
    })

    await page.goto('/')
    await expect(page.getByText('Dasfolio')).toBeVisible()

    // Verify API photo filter includes standalone .dng alongside .jpg
    const photoRes = await page.request.get('/api/media?media_type=photo')
    expect(photoRes.status()).toBe(200)
    const photoData = await photoRes.json()
    const photoNames = photoData.items.map((it: { filename: string }) => it.filename)
    expect(photoNames).toContain('sample.jpg')
    expect(photoNames).toContain('proraw.DNG')
    expect(photoNames).not.toContain('dslr.CR3')

    // Navigate to Settings tab and verify in-app ConfirmDialog unregisters storage
    await page.getByRole('button', { name: '설정', exact: true }).click()
    await expect(page.getByRole('main').getByText('E2E Test DAS')).toBeVisible()

    await page.getByRole('button', { name: 'E2E Test DAS 등록 해제' }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await expect(page.getByText('저장소 등록 해제')).toBeVisible()
    await page.getByRole('button', { name: '등록 해제', exact: true }).click()

    await expect(page.getByRole('main').getByText('E2E Test DAS')).not.toBeVisible({ timeout: 10_000 })

    expect(consoleErrors, `Console errors: ${consoleErrors.join('\n')}`).toEqual([])
    expect(serverErrors, `HTTP 5xx errors: ${serverErrors.join('\n')}`).toEqual([])
  })
})
