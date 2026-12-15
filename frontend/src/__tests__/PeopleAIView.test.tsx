import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { api } from '../api'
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
  fail()
  await waitFor(() => expect(label).toHaveBeenCalledTimes(2))
  expect(label.mock.calls[1][0]).toMatchObject({ face_id: 2, name: 'second' })
  expect(buttons[0]).toBeEnabled()
  expect(inputs[0]).toHaveValue('test')
  finish()
  await waitFor(() => expect(api.getFaceProposals).toHaveBeenCalledTimes(2))
  vi.restoreAllMocks()
})
