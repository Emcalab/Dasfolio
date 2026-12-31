import { expect, test } from '@playwright/test'

test.describe('Dasfolio WebKit (WKWebView-parity) Full Functional E2E QA', () => {
  test('verifies dashboard, timeline filters, detail modal, albums/smart categories, map modes, safe eject, and settings with zero console/5xx errors', async ({
    page,
  }) => {
    test.setTimeout(60_000)
    const consoleErrors: string[] = []
    const serverErrors: string[] = []

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const txt = msg.text()
        // Ignore offline/external OpenFreeMap vector tile network errors in isolated sandbox/offline runs
        if (txt.includes('tiles.openfreemap.org') || txt.includes('Failed to load resource')) return
        consoleErrors.push(txt)
      }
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

    // TC-1: Dashboard loads cleanly
    await page.goto('/')
    await expect(page.getByText('Dasfolio').first()).toBeVisible()

    // TC-2: API photo/RAW/video/favorite=false filters work accurately
    const photoRes = await page.request.get('/api/media?media_type=photo')
    expect(photoRes.status()).toBe(200)
    const photoData = await photoRes.json()
    const photoNames = photoData.items.map((it: { filename: string }) => it.filename)
    expect(photoNames).toContain('sample.jpg')
    expect(photoNames).toContain('tokyo_night.jpg')
    expect(photoNames).toContain('proraw.DNG')
    expect(photoNames).not.toContain('dslr.CR3')
    expect(photoNames).not.toContain('clip.MP4')

    const nonFavRes = await page.request.get('/api/media?favorite=false')
    expect(nonFavRes.status()).toBe(200)
    const nonFavNames = (await nonFavRes.json()).items.map((it: { filename: string }) => it.filename)
    expect(nonFavNames).not.toContain('sample.jpg')
    expect(nonFavNames).toContain('tokyo_night.jpg')

    // TC-3: Timeline navigation, UI filter buttons, DetailModal open, zoom, Escape close
    await page.getByRole('button', { name: '모든 사진' }).click()
    await expect(page.getByAltText('sample.jpg')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByAltText('clip.MP4')).toBeVisible()

    // UI media type filter: '사진' includes sample.jpg & proraw.DNG, excludes dslr.CR3 & clip.MP4
    await page.getByRole('main').getByRole('button', { name: '사진', exact: true }).click()
    await expect(page.getByAltText('sample.jpg')).toBeVisible()
    await expect(page.getByAltText('proraw.DNG')).toBeVisible()
    await expect(page.getByAltText('dslr.CR3')).not.toBeVisible()
    await expect(page.getByAltText('clip.MP4')).not.toBeVisible()

    // Reset filter to '전체'
    await page.getByRole('main').getByRole('button', { name: '전체', exact: true }).click()
    await expect(page.getByAltText('clip.MP4')).toBeVisible()

    // Open DetailModal on sample.jpg
    await page.getByAltText('sample.jpg').click()
    await expect(page.getByText('sample.jpg').first()).toBeVisible({ timeout: 10_000 })

    // TC-3b: v0.2.1 exclude_from_cover toggle in DetailModal hides photo from dashboard featured
    const excludeBtn = page.getByRole('button', { name: '대표사진에 사용 안 함' })
    await expect(excludeBtn).toBeVisible()
    await excludeBtn.click()
    await expect(page.getByRole('button', { name: '대표사진 제외됨 (해제하려면 클릭)' })).toBeVisible({
      timeout: 5_000,
    })
    const dashAfterExcl = await (await page.request.get('/api/dashboard')).json()
    expect(dashAfterExcl.featured.map((f: { filename: string }) => f.filename)).not.toContain('sample.jpg')
    // Toggle back off cleanly
    await page.getByRole('button', { name: '대표사진 제외됨 (해제하려면 클릭)' }).click()
    await expect(page.getByRole('button', { name: '대표사진에 사용 안 함' })).toBeVisible({
      timeout: 5_000,
    })

    // TC-3c: Lossless original rotation in DetailModal (button CW 90° + Shift+R CCW 90° restore)
    await expect(page.getByText('640 × 480')).toBeVisible({ timeout: 5_000 })
    const cwBtn = page.getByRole('button', { name: '오른쪽 90도 회전' })
    await expect(cwBtn).toBeVisible()
    await cwBtn.click()
    await expect(page.getByText('480 × 640')).toBeVisible({ timeout: 10_000 })
    await page.keyboard.press('Shift+R')
    await expect(page.getByText('640 × 480')).toBeVisible({ timeout: 10_000 })

    // Press Z to zoom in, then Escape to close DetailModal
    await page.keyboard.press('z')
    await page.keyboard.press('Escape')

    // TC-4: Albums tab -> create album via modal (no native prompt)
    await page.getByRole('button', { name: '앨범' }).first().click()
    await page.getByRole('button', { name: '새 앨범 만들기' }).click()
    await page.getByPlaceholder('예: 2025 오키나와 여행').fill('E2E 회귀 앨범')
    await page.getByRole('button', { name: '앨범 생성', exact: true }).click()
    await expect(page.getByText('E2E 회귀 앨범').first()).toBeVisible({ timeout: 10_000 })

    // TC-5: Map ('장소 · 지도') tab loads geotagged clusters & switches all 4 marker modes
    await page.getByRole('button', { name: /장소 · 지도/ }).click()
    await expect(page.getByRole('button', { name: '깃발' })).toBeVisible({ timeout: 10_000 })
    await page.getByRole('button', { name: '사진', exact: true }).click()
    await expect(page.getByRole('button', { name: '사진', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: '가방', exact: true }).click()
    await expect(page.getByRole('button', { name: '가방', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: '히트맵', exact: true }).click()
    await expect(page.getByRole('button', { name: '히트맵', exact: true })).toHaveAttribute('aria-pressed', 'true')

    // TC-6: Settings tree navigation -> search filter -> Mobile Custom Role quick QR invite & delete
    await page.getByRole('button', { name: '설정', exact: true }).click()
    await expect(page.getByRole('complementary', { name: '설정 카테고리 트리' })).toBeVisible({ timeout: 10_000 })
    await expect(page.getByRole('main').getByText('E2E Test DAS', { exact: true })).toBeVisible({ timeout: 10_000 })

    // Verify backend rejects owner_token enable without password
    const badAuthRes = await page.request.patch('/api/settings/bootstrap', {
      data: { auth_mode: 'owner_token' },
    })
    expect(badAuthRes.status()).toBe(400)

    // Filter settings tree by keyword '커스텀' and navigate to '모바일 연결 · 권한'
    const treeSearch = page.getByLabel('설정 항목 검색')
    await treeSearch.fill('커스텀')
    await page.getByRole('button', { name: '모바일 연결 · 권한' }).click()

    // Save passphrase so 1-click QR invite works immediately from role card
    await page.getByPlaceholder('개인 비밀 암호문 (4자 이상)').fill('e2e-passphrase')
    await page.getByRole('button', { name: '암호문 저장' }).click()
    await expect(page.getByText('설정 완료').first()).toBeVisible({ timeout: 10_000 })

    // TC-6b: Admin Custom Personal Backup Role CRUD + 1-click QR Invite E2E
    const roleNameInput = page.getByPlaceholder('권한 이름 (예: 엄마, 아내, 동생)')
    await expect(roleNameInput).toBeVisible({ timeout: 10_000 })
    await roleNameInput.fill('E2E 아내 보관함')
    const addRoleBtn = page.getByRole('button', { name: '+ 커스텀 권한 추가' })
    await expect(addRoleBtn).toBeEnabled({ timeout: 10_000 })
    await addRoleBtn.click()
    await expect(page.getByText('E2E 아내 보관함').first()).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText('MobileBackup/E2E 아내 보관함').first()).toBeVisible()

    // Click 1-click '이 권한으로 QR 초대' button directly on the role card
    await page.getByRole('button', { name: '이 권한으로 QR 초대' }).click()
    await expect(page.getByText('발급된 권한: [독립 보관함] E2E 아내 보관함')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByAltText('모바일 초대 QR 코드')).toBeVisible({ timeout: 10_000 })

    // Delete custom role cleanly via ConfirmDialog
    const roleCard = page.locator('div', { hasText: 'MobileBackup/E2E 아내 보관함' }).filter({
      has: page.getByRole('button', { name: '삭제' }),
    }).first()
    await roleCard.getByRole('button', { name: '삭제' }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.getByRole('dialog').getByRole('button', { name: '삭제', exact: true }).click()
    await expect(page.getByText('MobileBackup/E2E 아내 보관함')).not.toBeVisible({ timeout: 10_000 })

    // TC-6c: Connected mobile device card displays backup folder summary, inline owner scope toggle, and shortcut to DAS Library
    await expect(page.getByText('E2E Owner iPhone')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText('E2E Test DAS / MobileBackup/E2E_OwnerFolder')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText(/이 기기 1건/)).toBeVisible()
    const metaToggle = page.getByLabel('E2E Owner iPhone 원본 회전 및 메타데이터 수정 허용')
    await expect(metaToggle).not.toBeChecked()
    await metaToggle.click()
    await expect(metaToggle).toBeChecked({ timeout: 10_000 })

    // Clicking '기준 폴더 설정' inside connected device card jumps back to 'DAS 라이브러리' and clears tree filter
    await page.getByRole('button', { name: '기준 폴더 설정' }).click()
    await expect(treeSearch).toHaveValue('')
    await expect(page.getByRole('main').getByText('E2E Test DAS', { exact: true })).toBeVisible({ timeout: 10_000 })

    // TC-8: Opt-in Pet (Cat/Dog) Recognition & Individual Re-ID Full E2E
    // TC-8a: Settings -> AI section -> verify default OFF -> opt-in Cat & Dog -> save -> reject model bypass (400)
    await treeSearch.fill('반려동물')
    await page.getByRole('button', { name: '로컬 AI 모델 · 임계값' }).click()
    const catCheckbox = page.getByLabel(/고양이 \(Cat\)/)
    const dogCheckbox = page.getByLabel(/강아지 \(Dog\)/)
    await expect(catCheckbox).not.toBeChecked()
    await expect(dogCheckbox).not.toBeChecked()
    await catCheckbox.click()
    await dogCheckbox.click()
    await expect(page.getByText(/원거리 길고양이\/배경 제외/)).toBeVisible()
    await page.getByRole('button', { name: '설정 저장' }).click()
    await expect(page.getByText('설정을 저장했습니다.').first()).toBeVisible({ timeout: 10_000 })

    // Verify backend persists pet opt-in and rejects direct pet_model_id bypass via PATCH /api/settings/runtime
    const settingsAfterPet = await (await page.request.get('/api/settings')).json()
    expect(settingsAfterPet.runtime.pet_detect_cat).toBe(true)
    expect(settingsAfterPet.runtime.pet_detect_dog).toBe(true)
    const badModelPatch = await page.request.patch('/api/settings/runtime', {
      data: { pet_model_id: 'facebook/dinov2-with-registers-small' },
    })
    expect(badModelPatch.status()).toBe(400)

    // TC-8b: PeopleAIView -> entity filter tabs (전체 / 사람 / 🐾 반려동물) & same-species merge isolation
    await page.getByRole('button', { name: /인물 · AI/ }).click()
    await expect(page.getByText('철수', { exact: true }).first()).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText('치즈냥', { exact: true }).first()).toBeVisible({ timeout: 10_000 })

    // Merge dropdown (visible on '전체' with >=2 entries): selecting cat 치즈냥 excludes human 철수 from target options
    const srcMerge = page.getByRole('combobox', { name: '합칠 인물' })
    const tgtMerge = page.getByRole('combobox', { name: '대상 인물' })
    const catOptVal = await srcMerge.locator('option', { hasText: '치즈냥' }).getAttribute('value')
    expect(catOptVal).toBeTruthy()
    await srcMerge.selectOption(catOptVal!)
    const tgtTexts = await tgtMerge.locator('option').allTextContents()
    expect(tgtTexts.some((t) => t.includes('철수'))).toBe(false)

    // Filter to '사람' -> only 철수 visible, 치즈냥 hidden
    await page.getByRole('button', { name: '사람', exact: true }).click()
    await expect(page.getByText('철수', { exact: true }).first()).toBeVisible()
    await expect(page.getByText('치즈냥', { exact: true })).not.toBeVisible()

    // Filter to '🐾 반려동물' -> only 치즈냥 visible, 철수 hidden
    await page.getByRole('button', { name: '🐾 반려동물', exact: true }).click()
    await expect(page.getByText('치즈냥', { exact: true }).first()).toBeVisible()
    await expect(page.getByText('철수', { exact: true })).not.toBeVisible()

    // Switch to Proposals tab under '🐾 반려동물' and verify cat & dog proposals appear
    await page.getByRole('button', { name: /대표 반려동물 제안/ }).click()
    await expect(page.getByText(/고양이|강아지/).first()).toBeVisible({ timeout: 10_000 })

    // TC-8c: DetailModal on tokyo_night.jpg -> pet detection pills & species-isolated autocomplete
    await page.getByRole('button', { name: '모든 사진' }).click()
    await expect(page.getByAltText('tokyo_night.jpg')).toBeVisible({ timeout: 10_000 })
    await page.getByAltText('tokyo_night.jpg').click()
    await expect(page.getByText('인물 · 반려동물 (2)')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText('🐱 고양이 미지정')).toBeVisible()
    await expect(page.getByText('🐶 강아지 미지정')).toBeVisible()

    // Click cat pill -> autocomplete for '치' suggests ONLY cat '치즈냥' (not human '철수')
    await page.getByText('🐱 고양이 미지정').click()
    const petNameInput = page.getByPlaceholder('고양이 이름 입력...')
    await expect(petNameInput).toBeVisible()
    await petNameInput.fill('치')
    await expect(page.getByRole('option', { name: /치즈냥/ }).first()).toBeVisible({ timeout: 5_000 })
    await expect(page.getByRole('option', { name: /철수/ })).not.toBeVisible()
    await page.getByRole('button', { name: '닫기 (Esc)' }).click()

    // Return to Settings -> DAS 라이브러리 for TC-7 safe eject & storage unregister
    await page.getByRole('button', { name: '설정', exact: true }).click()
    await page.getByLabel('설정 항목 검색').fill('')
    await page.getByRole('button', { name: 'DAS 라이브러리' }).click()
    await expect(page.getByRole('main').getByText('E2E Test DAS', { exact: true })).toBeVisible({ timeout: 10_000 })

    // TC-7: FooterStatusBar Safe Eject pause-only does NOT falsely claim volume ejected
    await page.getByTitle('작업 중지 및 외장 DAS 디스크 자동 추출').click()
    await page.getByText('안전 일시정지만 수행 (마운트 유지)').click()
    await expect(page.getByText('안전 일시정지 완료 — Finder에서 추출하세요')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText('이제 DAS를 분리해도 됩니다')).not.toBeVisible()
    await page.getByRole('button', { name: '확인', exact: true }).click()

    // Unregister storage via in-app ConfirmDialog (window.confirm is stubbed to false!)
    await page.getByRole('button', { name: 'E2E Test DAS 등록 해제' }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await expect(page.getByText('저장소 등록 해제')).toBeVisible()
    await page.getByRole('button', { name: '등록 해제', exact: true }).click()

    await expect(page.getByRole('main').getByText('E2E Test DAS', { exact: true })).not.toBeVisible({ timeout: 10_000 })

    expect(consoleErrors, `Console errors: ${consoleErrors.join('\n')}`).toEqual([])
    expect(serverErrors, `HTTP 5xx errors: ${serverErrors.join('\n')}`).toEqual([])
  })
})
