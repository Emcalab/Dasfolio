import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { api } from '../api'
import { ReIDProgress } from '../components/ReIDProgress'
import { PeopleAIView } from '../components/PeopleAIView'
import type { AIReadiness, AIWorkerStatus } from '../types'

it('queues distinct cards, ignores duplicates and continues after a failure', async () => {
  vi.spyOn(api, 'listPeople').mockResolvedValue({ people: [] })
  vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })
  vi.spyOn(api, 'getFaceProposals').mockResolvedValue({ proposals: [1, 2].map((id) => ({
    cluster_id: String(id), representative_face_id: id, representative_media_id: id,
    crop_url: '/crop', count: 1, face_ids: [id], quality_score: 1, samples: [],
  })) })
  let fail!: () => void
  let finish!: () => void
  const label = vi.spyOn(api, 'labelFace').mockImplementation(() => new Promise((resolve, reject) => {
    fail = () => reject(new Error("retry"))
    finish = () => resolve({ ok: true, person_id: 1, reid: null })
  }))
  render(<PeopleAIView aiStatus={{ state: 'idle' } as AIWorkerStatus}
    aiReadiness={{ all_ready: true, face: { ready: true } } as AIReadiness}
    storages={[]} onRefreshAI={vi.fn()} onOpenInstallProgress={vi.fn()}
    onJumpToPerson={vi.fn()} onOpenPhoto={vi.fn()} onNotify={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: /대표 얼굴 제안/ }))
  const inputs = await screen.findAllByPlaceholderText('인물 이름 입력')
  inputs.forEach((input) => fireEvent.change(input, { target: { value: 'test' } }))
  const buttons = screen.getAllByText('지정 & Re-ID')
  fireEvent.click(buttons[0])
  expect(screen.getByText('처리 중…')).toBeDisabled()
  expect(buttons[1]).toBeEnabled()
  fireEvent.change(inputs[1], { target: { value: 'second' } })
  fireEvent.click(buttons[1])
  expect(screen.getByText('대기 중')).toBeDisabled()
  fireEvent.keyDown(inputs[1], { key: 'Enter' })
  expect(label).toHaveBeenCalledTimes(1)
  expect(label.mock.calls[0][0].background_reid).toBe(true)
  fail()
  await waitFor(() => expect(label).toHaveBeenCalledTimes(2))
  expect(label.mock.calls[1][0]).toMatchObject({ face_id: 2, name: 'second' })
  expect(buttons[0]).toBeEnabled()
  expect(inputs[0]).toHaveValue('test')
  finish()
  // Stable list: card #2 is removed in-place without re-fetching/re-sorting the whole proposal list
  await waitFor(() => expect(screen.getAllByPlaceholderText('인물 이름 입력')).toHaveLength(1))
  expect(api.getFaceProposals).toHaveBeenCalledTimes(1)
  // Clicking manual refresh explicitly reloads proposals
  fireEvent.click(screen.getByRole('button', { name: /새로고침/ }))
  await waitFor(() => expect(api.getFaceProposals).toHaveBeenCalledTimes(2))
  vi.restoreAllMocks()
})

it('ignores the entire proposal, including faces outside the preview', async () => {
  const ids = Array.from({ length: 11 }, (_, i) => i + 1)
  vi.spyOn(api, 'listPeople').mockResolvedValue({ people: [] })
  vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })
  vi.spyOn(api, 'getFaceProposals').mockResolvedValueOnce({ proposals: [{
    cluster_id: 'c_1', representative_face_id: 1, representative_media_id: 1,
    crop_url: '/crop', count: 11, face_ids: ids, quality_score: 1, samples: [],
  }] }).mockResolvedValue({ proposals: [] })
  const ignore = vi.spyOn(api, 'ignoreFaceProposal').mockResolvedValue({ ok: true, processed: 11, skipped: 0 })
  const notify = vi.fn()
  render(<PeopleAIView aiStatus={{ state: 'idle' } as AIWorkerStatus}
    aiReadiness={{ all_ready: true, face: { ready: true } } as AIReadiness}
    storages={[]} onRefreshAI={vi.fn()} onOpenInstallProgress={vi.fn()}
    onJumpToPerson={vi.fn()} onOpenPhoto={vi.fn()} onNotify={notify} />)
  fireEvent.click(screen.getByRole('button', { name: /대표 얼굴 제안/ }))
  expect(await screen.findByTitle('유사 얼굴 11건 전체 무시')).toHaveTextContent('전체 무시')
  fireEvent.click(screen.getByRole('button', { name: '전체 무시' }))
  expect(ignore).toHaveBeenCalledWith(ids)
  await waitFor(() => expect(notify).toHaveBeenCalledWith('유사 얼굴 11건 무시 완료'))
  expect(screen.queryByText('유사 얼굴 11건')).toBeNull()
  vi.restoreAllMocks()
})

it('shows progress separately from registration and preserves the saved state on failure', () => {
  const { rerender } = render(<ReIDProgress status={{ state: 'running', percent: 42, revision: 1 }} />)
  expect(screen.getByRole('progressbar')).toHaveAttribute('value', '42')
  rerender(<ReIDProgress status={{ state: 'error', percent: 0, revision: 1 }} />)
  expect(screen.getByRole('status')).toHaveTextContent('등록은 저장됐지만 Re-ID에 실패했습니다.')
  expect(screen.queryByRole('progressbar')).toBeNull()
})

it('renders a saved proposal immediately and replaces it without waiting for other tabs', async () => {
  vi.spyOn(api, 'listPeople').mockImplementation(() => new Promise(() => {}))
  vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })
  const group = { cluster_id: 'old', representative_face_id: 1, representative_media_id: 1,
    crop_url: '/crop', count: 2, face_ids: [1, 2], quality_score: 1, samples: [] }
  vi.spyOn(api, 'getFaceProposals').mockResolvedValue({ proposals: [{ ...group, count: 3, face_ids: [1, 2, 3] }] })
  render(<PeopleAIView aiStatus={{ state: 'idle' } as AIWorkerStatus}
    snapshot={{ current: { people: [], proposals: [group], reviewItems: [], subTab: 'proposals' } }}
    aiReadiness={{ all_ready: true, face: { ready: true } } as AIReadiness}
    storages={[]} onRefreshAI={vi.fn()} onOpenInstallProgress={vi.fn()}
    onJumpToPerson={vi.fn()} onOpenPhoto={vi.fn()} onNotify={vi.fn()} />)
  expect(screen.getByTitle('유사 얼굴 2건 전체 무시')).toBeEnabled()
  expect(await screen.findByTitle('유사 얼굴 3건 전체 무시')).toBeEnabled()
  vi.restoreAllMocks()
})

it('loads the selected proposal page size and resets the offset on a size change', async () => {
  vi.spyOn(api, 'listPeople').mockResolvedValue({ people: [] })
  vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })
  const request = vi.spyOn(api, 'getFaceProposals').mockResolvedValue({ proposals: [], total: 1117 })
  render(<PeopleAIView aiStatus={{ state: 'idle' } as AIWorkerStatus}
    aiReadiness={{ all_ready: true, face: { ready: true } } as AIReadiness}
    storages={[]} onRefreshAI={vi.fn()} onOpenInstallProgress={vi.fn()}
    onJumpToPerson={vi.fn()} onOpenPhoto={vi.fn()} onNotify={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: /대표 얼굴 제안/ }))
  await screen.findByText('1 / 12')
  expect(request).toHaveBeenCalledWith(0.56, 100, 0)
  const select = screen.getByRole('combobox', { name: /페이지당 제안/ })
  fireEvent.change(select, { target: { value: '500' } })
  await screen.findByText('1 / 3')
  fireEvent.click(screen.getByText('다음'))
  await waitFor(() => expect(request).toHaveBeenLastCalledWith(0.56, 500, 500))
  fireEvent.change(select, { target: { value: '1000' } })
  await waitFor(() => expect(request).toHaveBeenLastCalledWith(0.56, 1000, 0))
  expect(screen.getByText('이전')).toBeDisabled()
  vi.restoreAllMocks()
})


it('renames a registered person from their card without merging', async () => {
  vi.spyOn(api, 'listPeople').mockResolvedValue({ people: [{
    id: 9, name: 'Original', cover_face_id: null, crop_url: null, photo_count: 1, review_count: 0, prototype_count: 1,
  }] })
  vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })
  vi.spyOn(api, 'getFaceProposals').mockResolvedValue({ proposals: [] })
  const update = vi.spyOn(api, 'updatePerson').mockResolvedValue({ ok: true })
  render(<PeopleAIView aiStatus={{ state: 'idle' } as AIWorkerStatus}
    aiReadiness={{ all_ready: true, face: { ready: true } } as AIReadiness}
    storages={[]} onRefreshAI={vi.fn()} onOpenInstallProgress={vi.fn()}
    onJumpToPerson={vi.fn()} onOpenPhoto={vi.fn()} onNotify={vi.fn()} />)
  fireEvent.click(await screen.findByText('등록된 인물 (1)'))
  fireEvent.click(await screen.findByText('이름 수정'))
  fireEvent.change(screen.getByLabelText('새 인물 이름'), { target: { value: ' Corrected ' } })
  fireEvent.click(screen.getByTitle('저장'))
  await waitFor(() => expect(update).toHaveBeenCalledWith(9, { name: 'Corrected', expected_name: 'Original' }))
})

it('sorts person merge dropdown options in Korean ㄱㄴㄷ then ABC order', async () => {
  vi.spyOn(api, 'listPeople').mockResolvedValue({
    people: [
      { id: 1, name: 'Charlie', cover_face_id: null, crop_url: null, photo_count: 50, review_count: 0, prototype_count: 1 },
      { id: 2, name: '하늘', cover_face_id: null, crop_url: null, photo_count: 40, review_count: 0, prototype_count: 1 },
      { id: 3, name: 'Alice', cover_face_id: null, crop_url: null, photo_count: 30, review_count: 0, prototype_count: 1 },
      { id: 4, name: '가람', cover_face_id: null, crop_url: null, photo_count: 20, review_count: 0, prototype_count: 1 },
      { id: 5, name: '나영', cover_face_id: null, crop_url: null, photo_count: 10, review_count: 0, prototype_count: 1 },
    ],
  })
  vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })
  vi.spyOn(api, 'getFaceProposals').mockResolvedValue({ proposals: [] })
  render(
    <PeopleAIView
      aiStatus={{ state: 'idle' } as AIWorkerStatus}
      aiReadiness={{ all_ready: true, face: { ready: true } } as AIReadiness}
      storages={[]}
      onRefreshAI={vi.fn()}
      onOpenInstallProgress={vi.fn()}
      onJumpToPerson={vi.fn()}
      onOpenPhoto={vi.fn()}
      onNotify={vi.fn()}
    />,
  )
  const sourceSelect = (await screen.findByLabelText('합칠 인물')) as HTMLSelectElement
  const optionLabels = Array.from(sourceSelect.options)
    .slice(1)
    .map((o) => o.textContent)
  expect(optionLabels).toEqual(['가람 (20)', '나영 (10)', '하늘 (40)', 'Alice (30)', 'Charlie (50)'])

  // Grid defaults to photo_count descending, then switches to Korean ㄱㄴㄷ -> ABC on toggle
  const getGridNames = () =>
    Array.from(document.querySelectorAll('.grid .font-medium')).map((el) => el.textContent)
  expect(getGridNames()).toEqual(['Charlie', '하늘', 'Alice', '가람', '나영'])

  fireEvent.click(screen.getByRole('button', { name: '이름순 (ㄱㄴㄷ)' }))
  expect(getGridNames()).toEqual(['가람', '나영', '하늘', 'Alice', 'Charlie'])

  fireEvent.click(screen.getByRole('button', { name: '사진 많은 순' }))
  expect(getGridNames()).toEqual(['Charlie', '하늘', 'Alice', '가람', '나영'])
  vi.restoreAllMocks()
})

it('toggles group (multi-person) mode on a registered person card', async () => {
  vi.spyOn(api, 'listPeople').mockResolvedValue({
    people: [
      { id: 32, name: '출사 동호회', is_group: false, cover_face_id: null, crop_url: null, photo_count: 15, review_count: 0, prototype_count: 4 },
    ],
  })
  vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })
  vi.spyOn(api, 'getFaceProposals').mockResolvedValue({ proposals: [] })
  const update = vi.spyOn(api, 'updatePerson').mockResolvedValue({ ok: true })
  render(
    <PeopleAIView
      aiStatus={{ state: 'idle' } as AIWorkerStatus}
      aiReadiness={{ all_ready: true, face: { ready: true } } as AIReadiness}
      storages={[]}
      onRefreshAI={vi.fn()}
      onOpenInstallProgress={vi.fn()}
      onJumpToPerson={vi.fn()}
      onOpenPhoto={vi.fn()}
      onNotify={vi.fn()}
    />,
  )
  const groupBtn = await screen.findByRole('button', { name: '1인' })
  expect(groupBtn).toHaveAttribute('aria-pressed', 'false')
  fireEvent.click(groupBtn)
  await waitFor(() => expect(update).toHaveBeenCalledWith(32, { is_group: true }))
  vi.restoreAllMocks()
})

it('shows Re-ID action history tab and lets the user undo a mistake', async () => {
  vi.spyOn(api, 'listPeople').mockResolvedValue({
    people: [
      { id: 52, name: '스냅 모임', is_group: true, cover_face_id: null, crop_url: null, photo_count: 10, review_count: 0, prototype_count: 3 },
    ],
  })
  vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })
  vi.spyOn(api, 'getFaceProposals').mockResolvedValue({ proposals: [] })
  vi.spyOn(api, 'getFaceHistory').mockResolvedValue({
    total: 1,
    items: [
      {
        id: 77,
        action_type: 'label',
        person_id: 52,
        person_name: '스냅 모임',
        summary: "'스냅 모임' 대표 얼굴 지정",
        primary_face_id: 159772,
        primary_media_id: 111306,
        face_crop_url: '/api/ai/faces/159772/crop',
        filename: 'IMG_0001.JPG',
        face_count: 1,
        undone_at: null,
        created_at: '2026-12-29T10:30:22Z',
      },
    ],
  })
  const undo = vi.spyOn(api, 'undoFaceHistory').mockResolvedValue({
    ok: true,
    history_id: 77,
    action_type: 'label',
    restored_faces: 1,
    reid_queued: true,
  })
  render(
    <PeopleAIView
      aiStatus={{ state: 'idle' } as AIWorkerStatus}
      aiReadiness={{ all_ready: true, face: { ready: true } } as AIReadiness}
      storages={[]}
      onRefreshAI={vi.fn()}
      onOpenInstallProgress={vi.fn()}
      onJumpToPerson={vi.fn()}
      onOpenPhoto={vi.fn()}
      onNotify={vi.fn()}
    />,
  )
  fireEvent.click(await screen.findByRole('button', { name: '작업 내역' }))
  expect(await screen.findByText("'스냅 모임' 대표 얼굴 지정")).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '되돌리기' }))
  await waitFor(() => expect(undo).toHaveBeenCalledWith(77))
  vi.restoreAllMocks()
})

it('provides live person autocomplete when typing a name in proposals and links the selected existing person', async () => {
  window.sessionStorage.clear()
  vi.spyOn(api, 'listPeople').mockResolvedValue({
    people: [
      { id: 10, name: '김민수', cover_face_id: 1, crop_url: '/crop1', photo_count: 85, review_count: 0, prototype_count: 3 },
      { id: 11, name: '김하늘', cover_face_id: 2, crop_url: '/crop2', photo_count: 42, review_count: 0, prototype_count: 2 },
      { id: 12, name: '박서연', cover_face_id: 3, crop_url: '/crop3', photo_count: 18, review_count: 0, prototype_count: 1 },
    ],
  })
  vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })
  vi.spyOn(api, 'getFaceProposals').mockResolvedValue({
    total: 2,
    proposals: [
      { cluster_id: 'c1', representative_face_id: 101, representative_media_id: 1, crop_url: '/c1', count: 5, face_ids: [101], quality_score: 0.9, samples: [] },
      { cluster_id: 'c2', representative_face_id: 102, representative_media_id: 2, crop_url: '/c2', count: 3, face_ids: [102], quality_score: 0.8, samples: [] },
    ],
  })
  const labelSpy = vi.spyOn(api, 'labelFace').mockResolvedValue({ ok: true, person_id: 11, reid: null })

  render(
    <PeopleAIView
      aiStatus={{ state: 'idle' } as AIWorkerStatus}
      aiReadiness={{ all_ready: true, face: { ready: true } } as AIReadiness}
      storages={[]}
      onRefreshAI={vi.fn()}
      onOpenInstallProgress={vi.fn()}
      onJumpToPerson={vi.fn()}
      onOpenPhoto={vi.fn()}
      onNotify={vi.fn()}
    />,
  )

  fireEvent.click(await screen.findByRole('button', { name: /대표 얼굴 제안/ }))
  const inputs = await screen.findAllByPlaceholderText('인물 이름 입력')
  fireEvent.focus(inputs[0])
  fireEvent.change(inputs[0], { target: { value: '김' } })

  // Autocomplete listbox shows both matching registered people
  const listbox = await screen.findByRole('listbox', { name: '인물 자동완성' })
  expect(listbox).toHaveTextContent('김민수')
  expect(listbox).toHaveTextContent('김하늘')
  expect(listbox).not.toHaveTextContent('박서연')

  // Keyboard ArrowDown x2 + Enter selects '김하늘' and links person_id 11
  fireEvent.keyDown(inputs[0], { key: 'ArrowDown' })
  fireEvent.keyDown(inputs[0], { key: 'ArrowDown' })
  fireEvent.keyDown(inputs[0], { key: 'Enter', keyCode: 13 })
  expect(inputs[0]).toHaveValue('김하늘')

  // Pressing Enter again submits labelFace linked to existing person_id 11
  fireEvent.keyDown(inputs[0], { key: 'Enter', keyCode: 13 })
  await waitFor(() =>
    expect(labelSpy).toHaveBeenCalledWith(
      expect.objectContaining({ face_id: 101, person_id: 11, name: undefined }),
    ),
  )
  // Only card 101 is removed; card 102 stays in place without refetching proposals
  await waitFor(() => expect(screen.getAllByPlaceholderText('인물 이름 입력')).toHaveLength(1))
  expect(api.getFaceProposals).toHaveBeenCalledTimes(1)
  vi.restoreAllMocks()
})

it('allows continuing labeling while Re-ID is queued with flush button, and locks inputs while running', async () => {
  window.sessionStorage.clear()
  vi.spyOn(api, 'listPeople').mockResolvedValue({ people: [] })
  vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })
  vi.spyOn(api, 'getFaceProposals').mockResolvedValue({
    total: 1,
    proposals: [
      { cluster_id: 'c1', representative_face_id: 201, representative_media_id: 1, crop_url: '/c1', count: 4, face_ids: [201], quality_score: 0.9, samples: [] },
    ],
  })
  const flushSpy = vi.spyOn(api, 'flushReIDNow').mockResolvedValue({
    ok: true,
    reid: { state: 'running', percent: 0, revision: 3, pending_changes: 0, auto_run_at: null },
  })

  const baseProps = {
    aiReadiness: { all_ready: true, face: { ready: true } } as AIReadiness,
    storages: [],
    onRefreshAI: vi.fn(),
    onOpenInstallProgress: vi.fn(),
    onJumpToPerson: vi.fn(),
    onOpenPhoto: vi.fn(),
    onNotify: vi.fn(),
  }

  const { rerender } = render(
    <PeopleAIView
      {...baseProps}
      aiStatus={{
        state: 'idle',
        reid: {
          state: 'queued',
          percent: 0,
          revision: 3,
          pending_changes: 3,
          auto_run_at: Date.now() / 1000 + 40,
        },
      } as AIWorkerStatus}
    />,
  )

  fireEvent.click(await screen.findByRole('button', { name: /대표 얼굴 제안/ }))
  // While queued: proposal input & button stay enabled and "지금 일괄 매칭" flushes immediately
  const input = await screen.findByPlaceholderText('인물 이름 입력')
  expect(input).toBeEnabled()
  expect(screen.getByText(/미반영 인물 변경 3건/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '지금 일괄 매칭' }))
  await waitFor(() => expect(flushSpy).toHaveBeenCalledTimes(1))

  // While running: proposal input and submit button are locked until batch match completes
  rerender(
    <PeopleAIView
      {...baseProps}
      aiStatus={{
        state: 'idle',
        reid: { state: 'running', percent: 55, revision: 3, pending_changes: 0, auto_run_at: null },
      } as AIWorkerStatus}
    />,
  )
  expect(screen.getByPlaceholderText('인물 이름 입력')).toBeDisabled()
  expect(screen.getByText(/완료될 때까지 추가 얼굴 지정이 잠시 잠깁니다/)).toBeInTheDocument()
  vi.restoreAllMocks()
})

it('shows auto group-mode suggestion banner, converts suggested people in bulk, and reacts to labelFace suggestion', async () => {
  window.sessionStorage.clear()
  const listPeopleSpy = vi
    .spyOn(api, 'listPeople')
    .mockResolvedValueOnce({
      people: [
        {
          id: 52,
          name: 'WIPRO',
          is_group: false,
          suggest_group_mode: true,
          suggest_group_reason: 'divergent_prototypes',
          cover_face_id: 1,
          crop_url: '/c1',
          photo_count: 1400,
          review_count: 100,
          prototype_count: 63,
        },
        {
          id: 46,
          name: 'CPILS',
          is_group: false,
          suggest_group_mode: true,
          suggest_group_reason: 'same_photo_multi_face',
          cover_face_id: 2,
          crop_url: '/c2',
          photo_count: 1200,
          review_count: 80,
          prototype_count: 47,
        },
        {
          id: 10,
          name: '김민수',
          is_group: false,
          suggest_group_mode: false,
          cover_face_id: 3,
          crop_url: '/c3',
          photo_count: 50,
          review_count: 0,
          prototype_count: 3,
        },
      ],
    })
    .mockResolvedValueOnce({
      people: [
        { id: 52, name: 'WIPRO', is_group: true, suggest_group_mode: false, cover_face_id: 1, crop_url: '/c1', photo_count: 1400, review_count: 100, prototype_count: 63 },
        { id: 46, name: 'CPILS', is_group: true, suggest_group_mode: false, cover_face_id: 2, crop_url: '/c2', photo_count: 1200, review_count: 80, prototype_count: 47 },
        { id: 10, name: '김민수', is_group: false, suggest_group_mode: false, cover_face_id: 3, crop_url: '/c3', photo_count: 50, review_count: 0, prototype_count: 3 },
      ],
    })
    .mockResolvedValue({
      people: [
        { id: 52, name: 'WIPRO', is_group: true, suggest_group_mode: false, cover_face_id: 1, crop_url: '/c1', photo_count: 1400, review_count: 100, prototype_count: 63 },
        { id: 46, name: 'CPILS', is_group: true, suggest_group_mode: false, cover_face_id: 2, crop_url: '/c2', photo_count: 1200, review_count: 80, prototype_count: 47 },
        { id: 10, name: '김민수', is_group: false, suggest_group_mode: true, suggest_group_reason: 'divergent_prototypes', cover_face_id: 3, crop_url: '/c3', photo_count: 50, review_count: 0, prototype_count: 4 },
      ],
    })
  vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })
  vi.spyOn(api, 'getFaceProposals').mockResolvedValue({
    total: 1,
    proposals: [
      { cluster_id: 'c1', representative_face_id: 301, representative_media_id: 1, crop_url: '/c301', count: 5, face_ids: [301], quality_score: 0.9, samples: [] },
    ],
  })
  const updatePersonSpy = vi.spyOn(api, 'updatePerson').mockResolvedValue({ ok: true })
  const labelSpy = vi.spyOn(api, 'labelFace').mockResolvedValue({
    ok: true,
    person_id: 10,
    person_name: '김민수',
    reid: null,
    suggest_group_mode: true,
    suggest_group_reason: 'divergent_prototypes',
  })
  const notify = vi.fn()

  render(
    <PeopleAIView
      aiStatus={{ state: 'idle' } as AIWorkerStatus}
      aiReadiness={{ all_ready: true, face: { ready: true } } as AIReadiness}
      storages={[]}
      onRefreshAI={vi.fn()}
      onOpenInstallProgress={vi.fn()}
      onJumpToPerson={vi.fn()}
      onOpenPhoto={vi.fn()}
      onNotify={notify}
    />,
  )

  const banner = await screen.findByRole('region', { name: '그룹 모드 전환 추천' })
  expect(banner).toHaveTextContent('서로 다른 여러 명의 얼굴이 함께 등록된 항목 2건 감지')
  expect(banner).toHaveTextContent('WIPRO')
  expect(banner).toHaveTextContent('CPILS')

  // Bulk convert both suggested groups with 1 click
  fireEvent.click(screen.getByRole('button', { name: /모두 그룹 모드로 전환 \(2건\)/ }))
  await waitFor(() => expect(updatePersonSpy).toHaveBeenCalledTimes(2))
  expect(updatePersonSpy).toHaveBeenNthCalledWith(1, 52, { is_group: true })
  expect(updatePersonSpy).toHaveBeenNthCalledWith(2, 46, { is_group: true })
  await waitFor(() =>
    expect(screen.queryByRole('region', { name: '그룹 모드 전환 추천' })).not.toBeInTheDocument(),
  )

  // Labeling a face that triggers suggest_group_mode surfaces the toast and banner immediately
  fireEvent.click(screen.getByRole('button', { name: /대표 얼굴 제안/ }))
  const input = await screen.findByPlaceholderText('인물 이름 입력')
  fireEvent.change(input, { target: { value: '김민수' } })
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 })

  await waitFor(() => expect(labelSpy).toHaveBeenCalledTimes(1))
  expect(notify).toHaveBeenCalledWith(expect.stringContaining('서로 다른 여러 명의 얼굴이 감지되었습니다'))
  expect(await screen.findByRole('region', { name: '그룹 모드 전환 추천' })).toHaveTextContent('김민수')
  expect(listPeopleSpy).toHaveBeenCalled()
  vi.restoreAllMocks()
})

it('handles bulk group-mode partial failure with refresh and re-surfaces dismissed suggestion on fresh label', async () => {
  window.sessionStorage.clear()
  const listPeopleSpy = vi.spyOn(api, 'listPeople').mockResolvedValue({
    people: [
      { id: 52, name: 'WIPRO', is_group: false, suggest_group_mode: true, cover_face_id: 1, crop_url: '/c1', photo_count: 100, review_count: 0, prototype_count: 5 },
      { id: 46, name: 'CPILS', is_group: false, suggest_group_mode: true, cover_face_id: 2, crop_url: '/c2', photo_count: 80, review_count: 0, prototype_count: 4 },
    ],
  })
  vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })
  vi.spyOn(api, 'getFaceProposals').mockResolvedValue({
    total: 1,
    proposals: [
      { cluster_id: 'c2', representative_face_id: 302, representative_media_id: 2, crop_url: '/c302', count: 3, face_ids: [302], quality_score: 0.9, samples: [] },
    ],
  })
  vi.spyOn(api, 'updatePerson')
    .mockResolvedValueOnce({ ok: true })
    .mockRejectedValueOnce(new Error('network blip'))
  vi.spyOn(api, 'labelFace').mockResolvedValue({
    ok: true,
    person_id: 46,
    person_name: 'CPILS',
    reid: null,
    suggest_group_mode: true,
    suggest_group_reason: 'divergent_prototypes',
  })
  const notify = vi.fn()

  render(
    <PeopleAIView
      aiStatus={{ state: 'idle' } as AIWorkerStatus}
      aiReadiness={{ all_ready: true, face: { ready: true } } as AIReadiness}
      storages={[]}
      onRefreshAI={vi.fn()}
      onOpenInstallProgress={vi.fn()}
      onJumpToPerson={vi.fn()}
      onOpenPhoto={vi.fn()}
      onNotify={notify}
    />,
  )

  expect(await screen.findByRole('region', { name: '그룹 모드 전환 추천' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /모두 그룹 모드로 전환 \(2건\)/ }))
  await waitFor(() =>
    expect(notify).toHaveBeenCalledWith('1개 그룹 모드 전환 완료, 1개 실패했습니다.'),
  )
  // Refresh still ran despite partial failure
  expect(listPeopleSpy.mock.calls.length).toBeGreaterThanOrEqual(2)

  // Dismiss banner, then relabel CPILS with fresh suggest_group_mode -> banner re-appears
  fireEvent.click(screen.getByLabelText('그룹 모드 추천 닫기'))
  expect(screen.queryByRole('region', { name: '그룹 모드 전환 추천' })).not.toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: /대표 얼굴 제안/ }))
  const input = await screen.findByPlaceholderText('인물 이름 입력')
  fireEvent.change(input, { target: { value: 'CPILS' } })
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 })
  expect(await screen.findByRole('region', { name: '그룹 모드 전환 추천' })).toHaveTextContent('CPILS')
  vi.restoreAllMocks()
})

it('opens PersonPrototypesModal from outlier badge and lets user move or remove a misassigned face', async () => {
  window.sessionStorage.clear()
  vi.spyOn(api, 'listPeople').mockResolvedValue({
    people: [
      {
        id: 1,
        name: '울어무이',
        is_group: false,
        outlier_prototype_count: 1,
        cover_face_id: 10,
        crop_url: '/c10',
        photo_count: 1200,
        review_count: 5,
        prototype_count: 3,
      },
      {
        id: 2,
        name: '울아부지',
        is_group: false,
        outlier_prototype_count: 0,
        cover_face_id: 20,
        crop_url: '/c20',
        photo_count: 1000,
        review_count: 0,
        prototype_count: 2,
      },
    ],
  })
  vi.spyOn(api, 'getFaceReviewQueue').mockResolvedValue({ items: [] })
  vi.spyOn(api, 'getFaceProposals').mockResolvedValue({ proposals: [] })
  const protoSpy = vi.spyOn(api, 'getPersonPrototypes').mockResolvedValue({
    person: { id: 1, name: '울어무이', is_group: false, cover_face_id: 10 },
    total: 2,
    outlier_count: 1,
    prototypes: [
      {
        face_id: 4081,
        media_id: 999,
        crop_url: '/api/ai/faces/4081/crop',
        filename: 'IMG_8914.CR3',
        capture_year: 2025,
        captured_at: '2025-05-01T10:00:00Z',
        is_cover: false,
        sim_to_centroid: 0.067,
        nearest_sim: 0.19,
        is_outlier: true,
        suggested_person_id: 2,
        suggested_person_name: '울아부지',
        suggested_person_sim: 0.417,
      },
      {
        face_id: 10,
        media_id: 100,
        crop_url: '/api/ai/faces/10/crop',
        filename: 'MOM_01.JPG',
        capture_year: 2024,
        captured_at: '2024-03-01T10:00:00Z',
        is_cover: true,
        sim_to_centroid: 0.82,
        nearest_sim: 0.79,
        is_outlier: false,
        suggested_person_id: null,
        suggested_person_name: null,
        suggested_person_sim: null,
      },
    ],
  })
  const labelSpy = vi.spyOn(api, 'labelFace').mockResolvedValue({ ok: true, person_id: 2, reid: null })
  const confirmOutlierSpy = vi
    .spyOn(api, 'confirmPersonPrototypeOutlier')
    .mockResolvedValue({ ok: true, person_id: 1, face_id: 4081 })
  const reviewSpy = vi.spyOn(api, 'reviewFace').mockResolvedValue({ ok: true, processed: 1 })
  const notify = vi.fn()

  render(
    <PeopleAIView
      aiStatus={{ state: 'idle' } as AIWorkerStatus}
      aiReadiness={{ all_ready: true, face: { ready: true } } as AIReadiness}
      storages={[]}
      onRefreshAI={vi.fn()}
      onOpenInstallProgress={vi.fn()}
      onJumpToPerson={vi.fn()}
      onOpenPhoto={vi.fn()}
      onNotify={notify}
    />,
  )

  // Card shows clear outlier badge and 1인 mode button
  const outlierBadge = await screen.findByRole('button', { name: /의심 1건/ })
  fireEvent.click(outlierBadge)

  const dialog = await screen.findByRole('dialog', { name: '대표 얼굴 점검' })
  expect(protoSpy).toHaveBeenCalledWith(1)
  expect(dialog).toHaveTextContent('IMG_8914.CR3')
  expect(dialog).toHaveTextContent('다른 인물 의심')

  // Clicking '이 인물 맞음' confirms prototype outlier for sub-appearance Re-ID learning
  fireEvent.click(screen.getByRole('button', { name: '이 인물 맞음' }))
  await waitFor(() => expect(confirmOutlierSpy).toHaveBeenCalledWith(1, 4081))

  // 1-click move to suggested person '울아부지' passes expected_person_id for concurrency safety
  fireEvent.click(screen.getByRole('button', { name: /'울아부지'\(으\)로 바로 이동/ }))
  await waitFor(() =>
    expect(labelSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        face_id: 4081,
        person_id: 2,
        expected_person_id: 1,
        add_as_prototype: true,
        background_reid: true,
      }),
    ),
  )

  // Escape does NOT close PersonPrototypesModal while DetailModal is mounted on top
  const fakeDetail = document.createElement('div')
  fakeDetail.setAttribute('data-detail-modal-open', 'true')
  document.body.appendChild(fakeDetail)
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(screen.getByRole('dialog', { name: '대표 얼굴 점검' })).toBeInTheDocument()
  document.body.removeChild(fakeDetail)

  // Remove prototype ('해제') calls reviewFace with reject and expand_duplicates=false
  const removeButtons = screen.getAllByRole('button', { name: '해제' })
  fireEvent.click(removeButtons[1])
  await waitFor(() => expect(reviewSpy).toHaveBeenCalledWith(10, 'reject', 1, false))
  vi.restoreAllMocks()
})
