import { useEffect, useReducer, useRef, useState, useSyncExternalStore } from 'react'
import {
  Check,
  ChevronLeft,
  ChevronRight,
  EyeOff,
  Flag,
  FolderOpen,
  Heart,
  Layers,
  Loader2,
  MapPin,
  Plus,
  RotateCcw,
  RotateCw,
  ScanFace,
  Sparkles,
  Star,
  Trash2,
  Users,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { faceQueue, reidLabel } from '../../../packages/shared/faceQueue'
import { api, formatBytes, formatDuration } from '../api'
import { compareKoreanNames } from '../utils/koSort'
import type { FaceDetection, MediaItem, PersonItem } from '../types'

interface Props {
  reid?: import('../../../packages/shared/faceQueue').ReIDStatus
  mediaId: number
  onClose: () => void
  onNavigate: (dir: -1 | 1, anchor?: number) => void
  onSelectId: (id: number) => void
  onUpdated: () => void
  onNotify: (msg: string) => void
  isLocalClient: boolean
}

interface FaceEditorState {
  editingFace: FaceDetection | null
  faceNameInput: string
  selectedPersonId: number | null
  acOpen: boolean
  acHighlightIdx: number
  labelError: string | null
}

const INITIAL_FACE_EDITOR: FaceEditorState = {
  editingFace: null,
  faceNameInput: '',
  selectedPersonId: null,
  acOpen: false,
  acHighlightIdx: -1,
  labelError: null,
}

type FaceEditorAction =
  | { type: 'open'; face: FaceDetection }
  | { type: 'reset' }
  | { type: 'complete_save'; faceId: number }
  | { type: 'type'; value: string }
  | { type: 'select_person'; person: PersonItem }
  | { type: 'clear_linked' }
  | { type: 'set_ac'; open: boolean; highlightIdx?: number }
  | { type: 'set_highlight'; idx: number }
  | { type: 'set_error'; faceId: number; error: string | null }

function faceEditorReducer(state: FaceEditorState, action: FaceEditorAction): FaceEditorState {
  switch (action.type) {
    case 'open':
      return {
        editingFace: action.face,
        faceNameInput: action.face.person_name || '',
        selectedPersonId: action.face.person_id ?? null,
        acOpen: false,
        acHighlightIdx: -1,
        labelError: null,
      }
    case 'reset':
      return INITIAL_FACE_EDITOR
    case 'complete_save':
      return state.editingFace?.id === action.faceId ? INITIAL_FACE_EDITOR : state
    case 'type':
      return {
        ...state,
        faceNameInput: action.value,
        selectedPersonId: null,
        acOpen: true,
        acHighlightIdx: -1,
        labelError: null,
      }
    case 'select_person':
      return {
        ...state,
        faceNameInput: action.person.name,
        selectedPersonId: action.person.id,
        acOpen: false,
        acHighlightIdx: -1,
        labelError: null,
      }
    case 'clear_linked':
      return {
        ...state,
        faceNameInput: '',
        selectedPersonId: null,
        acOpen: false,
        acHighlightIdx: -1,
        labelError: null,
      }
    case 'set_ac':
      return {
        ...state,
        acOpen: action.open,
        acHighlightIdx: action.highlightIdx ?? -1,
      }
    case 'set_highlight':
      return { ...state, acHighlightIdx: action.idx }
    case 'set_error':
      return state.editingFace?.id === action.faceId
        ? { ...state, labelError: action.error }
        : state
  }
}

const ROTATABLE_PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.webp'])
const ROTATABLE_VIDEO_EXTS = new Set(['.mp4', '.mov', '.m4v'])

function canRotateOriginalMedia(item: MediaItem | null): boolean {
  if (!item) return false
  const ext = (item.ext || '').toLowerCase()
  if (item.media_type === 'photo') return ROTATABLE_PHOTO_EXTS.has(ext)
  if (item.media_type === 'video') return ROTATABLE_VIDEO_EXTS.has(ext)
  return false
}

export function DetailModal({
  reid,
  mediaId,
  onClose,
  onNavigate,
  onSelectId,
  onUpdated,
  onNotify,
  isLocalClient,
}: Props) {
  const [item, setItem] = useState<MediaItem | null>(null)
  const [stack, setStack] = useState<Awaited<ReturnType<typeof api.getPhotoStack>>>([])
  const inStack = stack.some((photo) => photo.id === mediaId)
  useEffect(() => {
    if (inStack || item?.id !== mediaId || item.media_type === 'video') return
    let active = true
    const timer = setTimeout(() => {
      api.getPhotoStack(mediaId)
        .then((photos) => { if (active) setStack(photos) })
        .catch(() => { if (active) setStack([]) })
    }, 250)
    return () => { active = false; clearTimeout(timer) }
  }, [mediaId, item?.id, item?.media_type, inStack])
  const navAnchor = inStack ? stack[0].id : mediaId
  const [newTag, setNewTag] = useState('')
  const [loading, setLoading] = useState(true)
  const [showFaces, setShowFaces] = useState(true)
  const jobs = useSyncExternalStore(faceQueue.subscribe, faceQueue.getSnapshot)
  const [faceEditor, dispatchFaceEditor] = useReducer(faceEditorReducer, INITIAL_FACE_EDITOR)
  const { editingFace, faceNameInput, selectedPersonId, acOpen, acHighlightIdx, labelError } = faceEditor
  const [people, setPeople] = useState<PersonItem[]>([])
  const peopleLoadedRef = useRef(false)
  const peopleReqSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const [reidNowMs, setReidNowMs] = useState(() => Date.now())
  const faceJob = jobs.find((job) => job.id === editingFace?.id)
  const savingFace = !!faceJob
  const currentMedia = useRef(mediaId)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      peopleReqSeqRef.current += 1
    }
  }, [])

  function refreshPeople() {
    if (typeof api.listPeople !== 'function') return
    const seq = ++peopleReqSeqRef.current
    api.listPeople()
      .then((res) => {
        if (!mountedRef.current || seq !== peopleReqSeqRef.current || !Array.isArray(res?.people)) return
        peopleLoadedRef.current = true
        setPeople([...res.people].sort((a, b) => compareKoreanNames(a.name, b.name)))
      })
      .catch(() => {
        // leave autocomplete state untouched on transient error; user can still type freely
      })
  }

  useEffect(() => {
    if (reid?.state !== 'queued' || typeof reid.auto_run_at !== 'number') return
    setReidNowMs(Date.now())
    const id = window.setInterval(() => setReidNowMs(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [reid?.state, reid?.auto_run_at])

  useEffect(() => {
    if (!editingFace || peopleLoadedRef.current) return
    refreshPeople()
  }, [editingFace])
  const [dismissingGeo, setDismissingGeo] = useState(false)
  const [rotating, setRotating] = useState(false)
  const rotatingRef = useRef(false)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [isDragging, setIsDragging] = useState(false)
  const dragStartRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null)
  const detailReqSeqRef = useRef(0)
  const videoRef = useRef<HTMLVideoElement | null>(null)

  useEffect(() => {
    const vid = videoRef.current
    return () => {
      if (vid) {
        try {
          vid.pause()
          vid.removeAttribute('src')
          vid.load()
        } catch {
          // ignore cleanup errors
        }
      }
    }
  }, [mediaId, item?.id, item?.media_type])

  function applyZoom(next: number) {
    const clamped = Math.max(1, Math.min(5, Math.round(next * 100) / 100))
    setZoom(clamped)
    if (clamped <= 1) {
      setPan({ x: 0, y: 0 })
    }
  }

  function resetZoom() {
    setZoom(1)
    setPan({ x: 0, y: 0 })
  }

  async function loadDetail(id: number) {
    const seq = ++detailReqSeqRef.current
    setLoading(true)
    try {
      const data = await api.getMediaDetail(id)
      if (seq !== detailReqSeqRef.current) return
      setItem(data)
    } catch (e) {
      if (seq !== detailReqSeqRef.current) return
      onNotify(e instanceof Error ? e.message : '상세 정보를 불러올 수 없습니다.')
    } finally {
      if (seq === detailReqSeqRef.current) {
        setLoading(false)
      }
    }
  }

  useEffect(() => {
    currentMedia.current = mediaId
    dispatchFaceEditor({ type: 'reset' })
    setZoom(1)
    setPan({ x: 0, y: 0 })
    setIsDragging(false)
    dragStartRef.current = null
    loadDetail(mediaId)
  }, [mediaId])

  async function updateField(patch: Record<string, unknown>): Promise<boolean> {
    if (!item || item.id !== mediaId) return false
    const targetId = item.id
    try {
      await api.patchMedia(targetId, patch)
      await loadDetail(targetId)
      onUpdated()
      return true
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '변경 사항을 저장할 수 없습니다.')
      return false
    }
  }

  async function rotateOriginal(degrees: 90 | -90) {
    if (!item || item.id !== mediaId || rotatingRef.current) return
    if (!isLocalClient) {
      onNotify('원본 파일 회전은 로컬 Mac 접속에서만 가능합니다.')
      return
    }
    if (!canRotateOriginalMedia(item)) {
      onNotify('원본 무손실 회전은 JPEG·WebP 사진과 MP4·MOV 동영상을 지원합니다. (PNG·HEIC·RAW 제외)')
      return
    }
    if (!item.is_online) {
      onNotify('DAS가 온라인 상태일 때만 원본 파일을 회전할 수 있습니다.')
      return
    }
    const targetId = item.id
    const reqSeq = ++detailReqSeqRef.current
    rotatingRef.current = true
    setRotating(true)
    try {
      const res = await api.rotateMedia(targetId, degrees)
      if (currentMedia.current === targetId && detailReqSeqRef.current === reqSeq && res?.item) {
        setItem(res.item)
        resetZoom()
      }
      onNotify(
        degrees === 90
          ? '원본을 오른쪽으로 90° 무손실 회전했습니다.'
          : '원본을 왼쪽으로 90° 무손실 회전했습니다.',
      )
      onUpdated()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '원본 회전에 실패했습니다.')
    } finally {
      rotatingRef.current = false
      setRotating(false)
    }
  }

  async function addTag() {
    if (!item || item.id !== mediaId || !newTag.trim()) return
    const targetId = item.id
    try {
      await api.batchMedia({ media_ids: [targetId], add_tags: [newTag.trim()] })
      setNewTag('')
      await loadDetail(targetId)
      onUpdated()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '태그를 추가할 수 없습니다.')
    }
  }

  async function removeTag(tagId: number) {
    if (!item || item.id !== mediaId) return
    const targetId = item.id
    try {
      await api.batchMedia({ media_ids: [targetId], remove_tag_ids: [tagId] })
      await loadDetail(targetId)
      onUpdated()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '태그를 삭제할 수 없습니다.')
    }
  }

  async function removeFromAlbum(albumId: number, albumName: string) {
    if (!item || item.id !== mediaId) return
    const targetId = item.id
    try {
      await api.batchMedia({ media_ids: [targetId], remove_album_id: albumId })
      onNotify(`'${albumName}' 앨범에서 뺐습니다. (원본 유지)`)
      await loadDetail(targetId)
      onUpdated()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '앨범에서 빼기 실패')
    }
  }

  async function toggleAlbumCover(albumId: number, albumName: string, isCurrentlyCover: boolean) {
    if (!item || item.id !== mediaId) return
    const targetId = item.id
    try {
      await api.updateAlbum(
        albumId,
        isCurrentlyCover ? { clear_cover: true } : { cover_media_id: targetId },
      )
      onNotify(
        isCurrentlyCover
          ? `'${albumName}' 대표 사진 지정을 해제했습니다. (자동 베스트샷)`
          : `'${albumName}' 대표 사진(베스트샷)으로 지정했습니다.`,
      )
      await loadDetail(targetId)
      onUpdated()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '앨범 대표 사진 지정 실패')
    }
  }

  function labelSelectedFace() {
    if (reid?.state === 'running') {
      onNotify('인물 일괄 매칭이 진행 중입니다. 완료 후 추가 지정할 수 있습니다.')
      return
    }
    const trimmed = faceNameInput.trim()
    if (savingFace || !editingFace || (!selectedPersonId && !trimmed) || item?.id !== mediaId) return
    const faceId = editingFace.id
    const targetPersonId = selectedPersonId
    const targetName = targetPersonId ? undefined : trimmed
    dispatchFaceEditor({ type: 'set_ac', open: false })
    dispatchFaceEditor({ type: 'set_error', faceId, error: null })
    faceQueue.enqueue({
      id: faceId,
      action: 'label',
      run: async () => {
        const res = await api.labelFace({
          face_id: faceId,
          person_id: targetPersonId ?? undefined,
          name: targetName,
          add_as_prototype: true,
          background_reid: true,
        })
        if (res?.suggest_group_mode) {
          onNotify(
            `'${res.person_name || trimmed}'에 서로 다른 여러 명의 얼굴이 감지되었습니다. 인물 · AI 탭에서 그룹(여러 명) 모드를 켜면 단체사진까지 정확히 매칭됩니다.`,
          )
        } else {
          onNotify('이름을 저장했습니다. (10분 유휴 시 자동 일괄 매칭 · 즉시 실행 가능)')
        }
        refreshPeople()
        if (currentMedia.current === mediaId) {
          dispatchFaceEditor({ type: 'complete_save', faceId })
          await loadDetail(mediaId)
        }
        onUpdated()
      },
      fail: (e) => {
        const msg = e instanceof Error ? e.message : '얼굴 이름 지정 실패'
        if (currentMedia.current === mediaId) {
          dispatchFaceEditor({ type: 'set_error', faceId, error: msg })
        }
        onNotify(msg)
      },
    })
  }

  async function openFinder(mode: 'reveal' | 'open_dir') {
    if (!item || item.id !== mediaId) return
    try {
      await api.revealInFinder({ media_id: item.id, mode })
      onNotify(mode === 'reveal' ? 'Finder에서 파일을 열었습니다.' : 'Finder에서 폴더를 열었습니다.')
    } catch (e) {
      onNotify(e instanceof Error ? e.message : 'Finder 열기 실패')
    }
  }

  async function handleDismissAILocation() {
    if (
      !item ||
      item.id !== mediaId ||
      (item.gps_source !== 'ai_estimated' && item.gps_source !== 'inferred_folder')
    )
      return
    const targetId = item.id
    const isFolder = item.gps_source === 'inferred_folder'
    setDismissingGeo(true)
    try {
      await api.dismissAILocation(targetId)
      onNotify(
        isFolder
          ? '폴더 추정 위치를 삭제했습니다.'
          : 'AI 추정 위치를 삭제했습니다. (이 사진은 다시 자동 추정하지 않습니다)',
      )
      await loadDetail(targetId)
      onUpdated()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '추정 위치 삭제 실패')
    } finally {
      setDismissingGeo(false)
    }
  }

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (
        document.activeElement?.tagName === 'INPUT' ||
        document.activeElement?.tagName === 'TEXTAREA'
      ) {
        return
      }
      if (e.key === 'Escape') onClose()
      else if (e.key === 'ArrowLeft') onNavigate(-1, navAnchor)
      else if (e.key === 'ArrowRight') onNavigate(1, navAnchor)
      else if (e.key.toLowerCase() === 'f' && item) updateField({ favorite: !item.favorite })
      else if (e.key.toLowerCase() === 'p' && item)
        updateField({ pick_flag: item.pick_flag === 'pick' ? 'none' : 'pick' })
      else if (e.key.toLowerCase() === 'x' && item)
        updateField({ pick_flag: item.pick_flag === 'reject' ? 'none' : 'reject' })
      else if (['0', '1', '2', '3', '4', '5'].includes(e.key) && item)
        updateField({ rating: Number(e.key) })
      else if (e.key.toLowerCase() === 'o' && item && isLocalClient && item.is_online)
        openFinder('reveal')
      else if (
        !e.repeat &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        e.key.toLowerCase() === 'r' &&
        item &&
        isLocalClient &&
        item.is_online &&
        canRotateOriginalMedia(item)
      ) {
        e.preventDefault()
        void rotateOriginal(e.shiftKey ? -90 : 90)
      } else if ((e.key === '+' || e.key === '=') && item && item.media_type !== 'video') {
        e.preventDefault()
        setZoom((z) => Math.min(5, Math.round((z + 0.5) * 100) / 100))
      } else if ((e.key === '-' || e.key === '_') && item && item.media_type !== 'video') {
        e.preventDefault()
        setZoom((z) => {
          const next = Math.max(1, Math.round((z - 0.5) * 100) / 100)
          if (next <= 1) setPan({ x: 0, y: 0 })
          return next
        })
      } else if (e.key.toLowerCase() === 'z' && item && item.media_type !== 'video') {
        e.preventDefault()
        setZoom((z) => {
          if (z > 1.05) {
            setPan({ x: 0, y: 0 })
            return 1
          }
          return 2.5
        })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [item, isLocalClient, navAnchor, onNavigate, onClose])

  return (
    <div data-detail-modal-open="true" className="fixed inset-0 z-50 bg-[#0A0A0C]/95 backdrop-blur-xl flex">
      {/* Main Studio Stage */}
      <div
        className="relative flex-1 flex items-center justify-center p-8 min-w-0 overflow-hidden select-none"
        onWheel={(e) => {
          if (!item || item.media_type === 'video') return
          e.preventDefault()
          const step = e.ctrlKey ? 0.15 : 0.25
          const delta = e.deltaY < 0 ? step : -step
          applyZoom(zoom + delta)
        }}
        onMouseMove={(e) => {
          if (!isDragging || !dragStartRef.current) return
          const dx = e.clientX - dragStartRef.current.x
          const dy = e.clientY - dragStartRef.current.y
          setPan({
            x: dragStartRef.current.panX + dx,
            y: dragStartRef.current.panY + dy,
          })
        }}
        onMouseUp={() => {
          setIsDragging(false)
          dragStartRef.current = null
        }}
        onMouseLeave={() => {
          setIsDragging(false)
          dragStartRef.current = null
        }}
      >
        <button
          onClick={onClose}
          className="absolute top-4 left-4 z-10 p-2 rounded-full bg-white/[0.08] hover:bg-white/[0.16] text-white/90 transition"
          title="닫기 (Esc)"
        >
          <X className="w-4 h-4" />
        </button>

        {/* Floating Rotate & Zoom Controls */}
        {item && (isLocalClient || item.media_type !== 'video') && (
          <div className="absolute top-4 right-4 z-10 inline-flex items-center gap-1 rounded-full bg-black/60 backdrop-blur-md border border-white/[0.12] px-2 py-1 text-[11px] text-[#F5F5F7] shadow-lg">
            {isLocalClient && (() => {
              const supported = canRotateOriginalMedia(item)
              const rotateDisabled = !supported || !item.is_online || rotating
              const disabledReason = !supported
                ? '원본 무손실 회전은 JPEG·WebP·MP4·MOV만 지원합니다 (PNG·HEIC·RAW 제외)'
                : !item.is_online
                  ? 'DAS 온라인 연결 시 원본 회전 가능'
                  : undefined
              return (
                <>
                  <button
                    type="button"
                    onClick={() => void rotateOriginal(-90)}
                    disabled={rotateDisabled}
                    aria-label="왼쪽 90도 회전"
                    title={disabledReason || '원본 왼쪽 90° 무손실 회전 (Shift+R)'}
                    className="p-1 rounded-full hover:bg-white/[0.12] disabled:opacity-35 transition"
                  >
                    {rotating ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <RotateCcw className="w-3.5 h-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => void rotateOriginal(90)}
                    disabled={rotateDisabled}
                    aria-label="오른쪽 90도 회전"
                    title={disabledReason || '원본 오른쪽 90° 무손실 회전 (R)'}
                    className="p-1 rounded-full hover:bg-white/[0.12] disabled:opacity-35 transition"
                  >
                    <RotateCw className="w-3.5 h-3.5" />
                  </button>
                </>
              )
            })()}
            {item.media_type !== 'video' && (
              <>
                {isLocalClient && (
                  <span className="w-px h-3.5 bg-white/[0.16] mx-0.5" aria-hidden="true" />
                )}
                <button
                  type="button"
                  onClick={() => applyZoom(zoom - 0.5)}
                  disabled={zoom <= 1}
                  aria-label="축소"
                  title="축소 (-)"
                  className="p-1 rounded-full hover:bg-white/[0.12] disabled:opacity-35 transition"
                >
                  <ZoomOut className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => (zoom > 1.05 ? resetZoom() : applyZoom(2.5))}
                  className="min-w-[44px] px-1.5 py-0.5 rounded-full hover:bg-white/[0.12] text-center font-medium tabular-nums transition"
                  title="클릭하여 100% ↔ 250% 전환 (Z)"
                >
                  {Math.round(zoom * 100)}%
                </button>
                <button
                  type="button"
                  onClick={() => applyZoom(zoom + 0.5)}
                  disabled={zoom >= 5}
                  aria-label="확대"
                  title="확대 (+)"
                  className="p-1 rounded-full hover:bg-white/[0.12] disabled:opacity-35 transition"
                >
                  <ZoomIn className="w-3.5 h-3.5" />
                </button>
                {zoom > 1.05 && (
                  <button
                    type="button"
                    onClick={resetZoom}
                    aria-label="화면 맞춤"
                    title="화면 맞춤 (100%)"
                    className="ml-0.5 pl-1.5 pr-2 py-0.5 rounded-full bg-white/[0.1] hover:bg-white/[0.18] inline-flex items-center gap-1 text-[10.5px] transition"
                  >
                    <RotateCcw className="w-3 h-3" />
                    맞춤
                  </button>
                )}
              </>
            )}
          </div>
        )}

        <button
          onClick={() => onNavigate(-1, navAnchor)}
          className="absolute left-4 top-1/2 -translate-y-1/2 z-10 p-2.5 rounded-full bg-white/[0.07] hover:bg-white/[0.15] text-white/90 transition"
          title="이전 (←)"
        >
          <ChevronLeft className="w-5 h-5" />
        </button>

        <button
          onClick={() => onNavigate(1, navAnchor)}
          className="absolute right-4 top-1/2 -translate-y-1/2 z-10 p-2.5 rounded-full bg-white/[0.07] hover:bg-white/[0.15] text-white/90 transition"
          title="다음 (→)"
        >
          <ChevronRight className="w-5 h-5" />
        </button>

        {loading && !item ? (
          <div className="text-[#98989D] text-xs">불러오는 중...</div>
        ) : item ? (
          item.media_type === 'video' ? (
            item.is_online ? (
              <video
                ref={videoRef}
                key={`${item.id}-${item.original_url}`}
                src={item.original_url}
                poster={item.thumb_url}
                controls
                autoPlay
                playsInline
                preload="metadata"
                className="max-h-full max-w-full rounded-md bg-black"
              />
            ) : (
              <div className="text-center space-y-3">
                <img
                  src={item.thumb_url}
                  alt={item.filename}
                  className="max-h-[70vh] rounded-md opacity-70 mx-auto"
                />
                <p className="text-xs text-[#98989D]">
                  DAS가 연결되어 있지 않아 원본 동영상 재생이 불가능합니다.
                </p>
              </div>
            )
          ) : (
            <div
              className={`relative inline-flex max-h-full max-w-full ${
                zoom > 1 ? (isDragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-zoom-in'
              }`}
              style={{
                transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                transition: isDragging ? 'none' : 'transform 160ms ease-out',
                transformOrigin: 'center center',
              }}
              onDoubleClick={() => {
                if (zoom > 1.05) resetZoom()
                else applyZoom(2.5)
              }}
              onMouseDown={(e) => {
                if (zoom <= 1 || e.button !== 0) return
                e.preventDefault()
                setIsDragging(true)
                dragStartRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y }
              }}
            >
              <img
                key={item.id}
                src={item.is_online ? item.preview_url : item.thumb_url}
                alt={item.filename}
                draggable={false}
                className="max-h-[86vh] max-w-full object-contain rounded-[4px]"
              />
              {showFaces &&
                item.faces &&
                item.faces.map((f) => {
                  const etype = f.entity_type || 'person'
                  const isPet = etype === 'cat' || etype === 'dog'
                  const petEmoji = etype === 'cat' ? '🐱 ' : etype === 'dog' ? '🐶 ' : ''
                  const borderColor = isPet
                    ? f.match_state === 'user_confirmed' || f.match_state === 'auto_confirmed'
                      ? 'border-[#FF9F0A]/90'
                      : 'border-[#FFD60A]/85 border-dashed'
                    : f.match_state === 'user_confirmed' || f.match_state === 'auto_confirmed'
                      ? 'border-white/85'
                      : f.match_state === 'needs_review'
                        ? 'border-[#FF9F0A]/90'
                        : 'border-[#0A84FF]/90'
                  return (
                    <button
                      key={f.id}
                      disabled={jobs.some((job) => job.id === f.id)}
                      onClick={(e) => {
                        e.stopPropagation()
                        dispatchFaceEditor({ type: 'open', face: f })
                      }}
                      style={{
                        left: `${f.bbox_x * 100}%`,
                        top: `${f.bbox_y * 100}%`,
                        width: `${f.bbox_w * 100}%`,
                        height: `${f.bbox_h * 100}%`,
                      }}
                      className={`absolute border rounded-md transition hover:bg-white/10 ${borderColor}`}
                      title={isPet ? '클릭하여 반려동물 이름 지정/수정' : '클릭하여 인물 이름 지정/수정'}
                    >
                      <span className="absolute -bottom-6 left-1/2 -translate-x-1/2 whitespace-nowrap px-2 py-0.5 rounded bg-black/75 backdrop-blur-md text-[10px] font-medium text-white">
                        {petEmoji}
                        {f.person_name
                          ? f.match_state === 'needs_review'
                            ? `${f.person_name}?`
                            : f.person_name
                          : isPet
                            ? etype === 'cat'
                              ? '고양이 지정'
                              : '강아지 지정'
                            : '이름 지정'}
                      </span>
                    </button>
                  )
                })}
            </div>
          )
        ) : null}

        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 px-3 py-1 rounded-full bg-white/[0.06] backdrop-blur-md text-[10px] text-[#98989D] hidden md:flex gap-3">
          <span>←/→ 이동</span>
          <span>Z / 더블클릭 확대</span>
          <span>R / Shift+R 회전</span>
          <span>F 즐겨찾기</span>
          <span>1–5 별점</span>
          <span>P 선별 · X 제외</span>
          <span>O Finder</span>
        </div>
      </div>

      {/* Native macOS Photos Inspector */}
      <aside className="w-80 border-l border-white/[0.08] bg-[#161619] p-4 overflow-y-auto flex flex-col gap-4 text-xs">
        {item && (
          <>
            {inStack && (
              <section aria-label="비슷한 사진 묶음" className="space-y-2">
                <div className="flex items-center gap-1.5 text-[#D1D1D6]">
                  <Layers size={14} /> 비슷한 사진 · {stack.length}장
                </div>
                <div className="grid grid-cols-3 gap-1.5 max-h-56 overflow-y-auto">
                  {stack.map((photo) => (
                    <button key={photo.id} type="button" title={photo.filename}
                      aria-pressed={photo.id === mediaId}
                      onClick={() => onSelectId(photo.id)}
                      className="relative aspect-square overflow-hidden rounded-lg border-2 border-transparent aria-pressed:border-[#0A84FF]">
                      <img loading="lazy" className="w-full h-full object-cover"
                        src={`/api/media/${photo.id}/thumb`} alt={photo.filename} />
                      <span className="absolute inset-x-0 bottom-0 bg-black/65 px-1 py-0.5 text-[10px] text-white">
                        {photo.kind === 'original' ? '기준' : photo.kind === 'exact' ? '동일' : '유사'}
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            )}
            <div className="space-y-1 pb-3 border-b border-white/[0.07]">
              <div className="flex items-center gap-1.5 text-[10px] font-medium text-[#98989D] uppercase tracking-wider">
                <span>
                  {item.media_type === 'raw'
                    ? `RAW · ${item.ext.replace('.', '').toUpperCase()}`
                    : item.media_type === 'video'
                      ? `VIDEO · ${formatDuration(item.duration_sec)}`
                      : item.ext.replace('.', '').toUpperCase()}
                </span>
                {!item.is_online && <span className="text-[#FF9F0A]">· 오프라인</span>}
              </div>
              <h2 className="font-semibold text-[13px] text-[#F5F5F7] break-all">
                {item.filename}
              </h2>
              <p className="text-[11px] text-[#636366] break-all">
                {item.storage_name} / {item.dir_path || '루트'}
              </p>
            </div>

            {isLocalClient && (
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  disabled={!item.is_online}
                  onClick={() => openFinder('reveal')}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-35 px-2.5 py-1.5 text-[11px] text-white font-medium transition"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  Finder에서 보기
                </button>
                <button
                  disabled={!item.is_online}
                  onClick={() => openFinder('open_dir')}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] disabled:opacity-35 px-2.5 py-1.5 text-[11px] text-[#E5E5EA] transition"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  폴더 열기
                </button>
              </div>
            )}

            {/* Culling Controls */}
            <div className="rounded-xl bg-white/[0.04] border border-white/[0.07] p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <button
                  onClick={() => updateField({ favorite: !item.favorite })}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium transition ${
                    item.favorite
                      ? 'bg-[#FF453A]/15 text-[#FF453A]'
                      : 'bg-white/[0.06] text-[#98989D] hover:text-white'
                  }`}
                >
                  <Heart className={`w-3.5 h-3.5 ${item.favorite ? 'fill-[#FF453A]' : ''}`} />
                  즐겨찾기
                </button>
                <div className="flex items-center gap-0.5">
                  {[1, 2, 3, 4, 5].map((n) => (
                    <button
                      key={n}
                      onClick={() => updateField({ rating: item.rating === n ? 0 : n })}
                      className="p-0.5"
                    >
                      <Star
                        className={`w-3.5 h-3.5 ${
                          n <= item.rating
                            ? 'fill-[#FFD60A] text-[#FFD60A]'
                            : 'text-[#636366] hover:text-[#98989D]'
                        }`}
                      />
                    </button>
                  ))}
                </div>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  onClick={() =>
                    updateField({ pick_flag: item.pick_flag === 'pick' ? 'none' : 'pick' })
                  }
                  className={`inline-flex items-center justify-center gap-1 py-1.5 rounded-md text-[11px] font-medium transition ${
                    item.pick_flag === 'pick'
                      ? 'bg-[#30D158]/20 text-[#30D158]'
                      : 'bg-white/[0.06] text-[#98989D] hover:text-white'
                  }`}
                >
                  <Flag className="w-3 h-3" />
                  선별 (Pick)
                </button>
                <button
                  onClick={() =>
                    updateField({ pick_flag: item.pick_flag === 'reject' ? 'none' : 'reject' })
                  }
                  className={`inline-flex items-center justify-center gap-1 py-1.5 rounded-md text-[11px] font-medium transition ${
                    item.pick_flag === 'reject'
                      ? 'bg-[#FF453A]/20 text-[#FF453A]'
                      : 'bg-white/[0.06] text-[#98989D] hover:text-white'
                  }`}
                >
                  <X className="w-3 h-3" />
                  제외 (Reject)
                </button>
              </div>
              <button
                type="button"
                onClick={async () => {
                  const next = !item.exclude_from_cover
                  const ok = await updateField({ exclude_from_cover: next })
                  if (ok) {
                    onNotify(
                      next
                        ? '이 사진을 대시보드·앨범 대표사진 후보에서 제외했습니다.'
                        : '이 사진의 대표사진 제외 설정을 해제했습니다.',
                    )
                  }
                }}
                className={`w-full inline-flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-md text-[11px] font-medium transition border ${
                  item.exclude_from_cover
                    ? 'bg-[#FF9F0A]/18 border-[#FF9F0A]/40 text-[#FF9F0A]'
                    : 'bg-white/[0.04] border-white/[0.07] text-[#98989D] hover:text-white hover:bg-white/[0.08]'
                }`}
                title="사진은 그대로 보관하되, 대시보드 베스트샷과 앨범 대표사진 자동 선정에서 제외합니다."
              >
                <EyeOff className="w-3 h-3 shrink-0" />
                {item.exclude_from_cover ? '대표사진 제외됨 (해제하려면 클릭)' : '대표사진에 사용 안 함'}
              </button>
            </div>

            {/* RAW+JPG Pair */}
            {item.pair_siblings && item.pair_siblings.length > 0 && (
              <div className="space-y-1.5 pb-3 border-b border-white/[0.07]">
                <div className="text-[11px] font-medium text-[#98989D]">RAW+JPG 연결 파일</div>
                {item.pair_siblings.map((sib) => (
                  <button
                    key={sib.id}
                    onClick={() => onSelectId(sib.id)}
                    className="w-full flex items-center justify-between text-[11px] px-2.5 py-1.5 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] text-[#E5E5EA] transition"
                  >
                    <span className="truncate">{sib.filename}</span>
                    <span className="text-[#636366] ml-2 shrink-0 tabular-nums">
                      {formatBytes(sib.file_size)}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {/* Inspector Metadata Table */}
            <div className="divide-y divide-white/[0.06] border-y border-white/[0.07] text-[11px]">
              <div className="py-2 flex items-center justify-between gap-2">
                <span className="text-[#98989D]">촬영 일시</span>
                <span className="text-[#F5F5F7] tabular-nums text-right">
                  {item.captured_at
                    ? new Date(item.captured_at).toLocaleString('ko-KR')
                    : '알 수 없음'}
                  {item.date_source && !['exif', 'manual'].includes(item.date_source) && (
                    <span className="ml-1 text-[10px] text-[#98989D]">(추정)</span>
                  )}
                </span>
              </div>

              {item.place_display && (
                <div className="py-2 space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-[#98989D] shrink-0">장소</span>
                    <span className="text-[#F5F5F7] text-right flex flex-wrap items-center justify-end gap-1">
                      <span>{item.place_display}</span>
                      {item.gps_source === 'inferred_time' && (
                        <span className="px-1.5 py-0.5 rounded bg-[#0A84FF]/15 text-[10px] text-[#64B5FF]">
                          시간추정
                        </span>
                      )}
                      {item.gps_source === 'inferred_folder' && (
                        <span
                          className="px-1.5 py-0.5 rounded bg-[#30D158]/15 border border-[#30D158]/30 text-[10px] font-medium text-[#30D158]"
                          title="폴더명 지명 또는 같은 폴더 내 EXIF GPS 다수결로 자동 분류된 위치입니다."
                        >
                          폴더추정
                        </span>
                      )}
                      {item.gps_source === 'ai_estimated' && (
                        <span
                          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#AF52DE]/20 border border-[#AF52DE]/35 text-[10px] font-medium text-[#DA8FFF]"
                          title="EXIF GPS가 없어 GeoCLIP 전용 AI 모델이 추정한 위치입니다."
                        >
                          <Sparkles className="w-2.5 h-2.5" />
                          AI 추정
                          {item.gps_confidence != null
                            ? ` · ${Math.round(item.gps_confidence * 100)}%`
                            : ''}
                        </span>
                      )}
                    </span>
                  </div>

                  {item.gps_source && (
                    <div className="flex items-center justify-between gap-2 text-[10.5px]">
                      <span className="text-[#636366] inline-flex items-center gap-1">
                        <MapPin className="w-3 h-3" />
                        위치 메타
                      </span>
                      <span className="text-right text-[#98989D]">
                        {item.gps_source === 'exif'
                          ? 'EXIF GPS 원본'
                          : item.gps_source === 'inferred_time'
                            ? `시간 근접 보간${item.gps_confidence != null ? ` (${Math.round(item.gps_confidence * 100)}%)` : ''}`
                            : item.gps_source === 'inferred_folder'
                              ? `폴더 기반 위치 분류${item.gps_confidence != null ? ` (${Math.round(item.gps_confidence * 100)}%)` : ''}`
                              : item.gps_source === 'ai_estimated'
                                ? `GeoCLIP AI 추정${item.gps_confidence != null ? ` (신뢰도 ${Math.round(item.gps_confidence * 100)}%)` : ''}`
                                : item.gps_source}
                      </span>
                    </div>
                  )}

                  {item.gps_lat != null && item.gps_lon != null && (
                    <div className="flex items-center justify-between gap-2 text-[10px] text-[#636366] font-mono tabular-nums">
                      <span>
                        {item.gps_lat.toFixed(4)}, {item.gps_lon.toFixed(4)}
                      </span>
                      {(item.gps_source === 'ai_estimated' || item.gps_source === 'inferred_folder') && (
                        <button
                          type="button"
                          onClick={handleDismissAILocation}
                          disabled={dismissingGeo}
                          className="font-sans inline-flex items-center gap-1 text-[10px] text-[#98989D] hover:text-[#FF453A] disabled:opacity-40 transition"
                          title="추정된 위치를 삭제합니다."
                        >
                          <Trash2 className="w-2.5 h-2.5" />
                          {dismissingGeo
                            ? '삭제 중…'
                            : item.gps_source === 'inferred_folder'
                              ? '폴더 위치 삭제'
                              : 'AI 위치 삭제'}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {(item.camera_model || item.lens_model) && (
                <div className="py-2 space-y-1">
                  <div className="flex justify-between">
                    <span className="text-[#98989D]">카메라</span>
                    <span className="text-[#F5F5F7]">{item.camera_model || item.camera_make}</span>
                  </div>
                  {item.lens_model && (
                    <div className="flex justify-between gap-2">
                      <span className="text-[#98989D] shrink-0">렌즈</span>
                      <span className="text-[#E5E5EA] text-right truncate">{item.lens_model}</span>
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2 text-[#98989D] pt-0.5 tabular-nums">
                    {item.focal_length && <span>{item.focal_length}mm</span>}
                    {item.aperture && <span>ƒ/{item.aperture}</span>}
                    {item.shutter_speed && <span>{item.shutter_speed}</span>}
                    {item.iso && <span>ISO {item.iso}</span>}
                  </div>
                </div>
              )}

              <div className="py-2 flex items-center justify-between text-[#98989D] tabular-nums">
                <span>
                  {item.width && item.height ? `${item.width} × ${item.height}` : '-'}
                </span>
                <span>{formatBytes(item.file_size)}</span>
              </div>
            </div>

            {reid && (reid.state === 'queued' || reid.state === 'running' || reid.state === 'error') && (
              <div
                role="status"
                className={`rounded-xl border px-3 py-2 space-y-1.5 text-[11px] ${
                  reid.state === 'error'
                    ? 'border-[#FF453A]/30 bg-[#FF453A]/10 text-[#FF6961]'
                    : reid.state === 'queued'
                      ? 'border-[#FF9F0A]/30 bg-[#FF9F0A]/10 text-[#F5F5F7]'
                      : 'border-[#0A84FF]/25 bg-[#0A84FF]/10 text-[#D1D1D6]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium inline-flex items-center gap-1.5">
                    {reid.state === 'running' && (
                      <Loader2 className="w-3 h-3 animate-spin text-[#64D2FF] shrink-0" />
                    )}
                    {reid.state === 'queued'
                      ? reidLabel(reid, reidNowMs)
                      : reid.state === 'running'
                        ? reid.percent === 99
                          ? '인물 일괄 매칭 결과 저장 중 · 99%'
                          : `인물 일괄 매칭 진행 중 · ${reid.percent}%`
                        : '등록은 저장됐지만 전체 Re-ID에 실패했습니다.'}
                  </span>
                  {reid.state === 'queued' && (
                    <button
                      type="button"
                      onClick={() => {
                        void faceQueue
                          .waitUntilIdle()
                          .then(() => api.flushReIDNow())
                          .catch((e) =>
                            onNotify(e instanceof Error ? e.message : '일괄 매칭 시작 실패'),
                          )
                      }}
                      className="shrink-0 px-2 py-0.5 rounded bg-[#0A84FF] hover:bg-[#0071E3] text-white text-[10px] font-medium transition"
                    >
                      지금 매칭
                    </button>
                  )}
                </div>
                {reid.state !== 'error' && (
                  <>
                    <div className="h-1 rounded-full bg-white/[0.1] overflow-hidden">
                      <div
                        className={`h-full bg-[#0A84FF] transition-all duration-300 ${
                          reid.state === 'queued' ? 'animate-pulse' : ''
                        }`}
                        style={{
                          width: reid.state === 'queued' ? '100%' : `${Math.max(4, reid.percent)}%`,
                        }}
                      />
                    </div>
                    <p className="text-[10px] text-[#98989D]">
                      {reid.state === 'running'
                        ? '매칭이 끝날 때까지 추가 얼굴 지정이 잠시 잠깁니다.'
                        : '추가 얼굴을 계속 지정할 수 있으며, 입력이 끝나면 자동으로 일괄 매칭됩니다.'}
                    </p>
                  </>
                )}
              </div>
            )}
            {/* Faces Inspector */}
            {item.faces && item.faces.length > 0 && (
              <div className="space-y-2 pb-3 border-b border-white/[0.07]">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-medium text-[#98989D] inline-flex items-center gap-1.5">
                    <ScanFace className="w-3.5 h-3.5" />
                    {item.faces.some((f) => f.entity_type === 'cat' || f.entity_type === 'dog')
                      ? `인물 · 반려동물 (${item.faces.length})`
                      : `인물 (${item.faces.length})`}
                  </span>
                  <button
                    onClick={() => setShowFaces((v) => !v)}
                    className="text-[#0A84FF] hover:underline"
                  >
                    {showFaces ? '박스 숨기기' : '박스 표시'}
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {item.faces.map((f) => (
                    <button
                      key={f.id}
                      disabled={jobs.some((job) => job.id === f.id)}
                      onClick={() => {
                        dispatchFaceEditor({ type: 'open', face: f })
                      }}
                      className={`flex items-center gap-1.5 pr-2.5 rounded-full border text-[11px] transition ${
                        editingFace?.id === f.id
                          ? 'bg-[#0A84FF]/20 border-[#0A84FF] text-white'
                          : 'bg-white/[0.05] border-white/[0.08] text-[#E5E5EA] hover:bg-white/[0.1]'
                      }`}
                    >
                      {jobs.some((job) => job.id === f.id) && <Loader2 className="ml-1 w-3 h-3 animate-spin" />}
                      <img
                        src={f.crop_url}
                        alt="얼굴"
                        className="w-6 h-6 rounded-full object-cover bg-[#1C1C20]"
                      />
                      <span>
                        {f.entity_type === 'cat' ? '🐱 ' : f.entity_type === 'dog' ? '🐶 ' : ''}
                        {f.person_name
                          ? f.match_state === 'needs_review'
                            ? `${f.person_name}?`
                            : f.person_name
                          : f.entity_type === 'cat'
                            ? '고양이 미지정'
                            : f.entity_type === 'dog'
                              ? '강아지 미지정'
                              : '미지정'}
                      </span>
                    </button>
                  ))}
                </div>
                {editingFace && (() => {
                  const editEntityType = editingFace.entity_type || 'person'
                  const isEditPet = editEntityType === 'cat' || editEntityType === 'dog'
                  const isCompat = (et?: string) => (et === 'cat' || et === 'dog') === isEditPet
                  const compatiblePeople = people
                    .filter((p) => isCompat(p.entity_type))
                    .sort((a, b) => {
                      const aSame = (a.entity_type || 'person') === editEntityType ? 0 : 1
                      const bSame = (b.entity_type || 'person') === editEntityType ? 0 : 1
                      if (aSame !== bSame) return aSame - bSame
                      return compareKoreanNames(a.name, b.name)
                    })
                  const trimmedQuery = faceNameInput.normalize('NFC').trim().toLowerCase()
                  const linkedPerson = selectedPersonId
                    ? compatiblePeople.find((p) => p.id === selectedPersonId)
                    : undefined
                  const crossSpeciesConflict =
                    !linkedPerson && trimmedQuery.length > 0
                      ? people.find(
                          (p) =>
                            !isCompat(p.entity_type) &&
                            p.name.normalize('NFC').trim().toLowerCase() === trimmedQuery,
                        )
                      : undefined
                  const conflictSpeciesKo =
                    crossSpeciesConflict?.entity_type === 'cat'
                      ? '고양이'
                      : crossSpeciesConflict?.entity_type === 'dog'
                        ? '강아지'
                        : '사람'
                  const faceAlertId = labelError
                    ? `detail-face-error-${editingFace.id}`
                    : crossSpeciesConflict
                      ? `detail-face-conflict-${editingFace.id}`
                      : undefined
                  const suggestions =
                    acOpen && !linkedPerson && trimmedQuery.length > 0
                      ? [
                          ...compatiblePeople.filter((p) =>
                            p.name.normalize('NFC').toLowerCase().startsWith(trimmedQuery),
                          ),
                          ...compatiblePeople.filter(
                            (p) =>
                              !p.name.normalize('NFC').toLowerCase().startsWith(trimmedQuery) &&
                              p.name.normalize('NFC').toLowerCase().includes(trimmedQuery),
                          ),
                        ].slice(0, 8)
                      : []
                  const selectSuggestion = (person: PersonItem) => {
                    dispatchFaceEditor({ type: 'select_person', person })
                  }
                  return (
                    <div className="space-y-1.5 pt-1">
                    <div className="flex gap-1.5">
                      <div className="relative min-w-0 flex-1">
                        <input
                          disabled={savingFace || reid?.state === 'running'}
                          value={faceNameInput}
                          aria-invalid={Boolean(labelError || crossSpeciesConflict)}
                          aria-describedby={faceAlertId}
                          autoComplete="off"
                          onFocus={() => {
                            dispatchFaceEditor({ type: 'set_ac', open: true })
                          }}
                          onBlur={() => {
                            dispatchFaceEditor({ type: 'set_ac', open: false })
                          }}
                          onChange={(e) => {
                            dispatchFaceEditor({ type: 'type', value: e.target.value })
                          }}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return
                            if (suggestions.length > 0) {
                              if (e.key === 'ArrowDown') {
                                e.preventDefault()
                                dispatchFaceEditor({
                                  type: 'set_highlight',
                                  idx: (acHighlightIdx + 1) % suggestions.length,
                                })
                                return
                              }
                              if (e.key === 'ArrowUp') {
                                e.preventDefault()
                                dispatchFaceEditor({
                                  type: 'set_highlight',
                                  idx: acHighlightIdx <= 0 ? suggestions.length - 1 : acHighlightIdx - 1,
                                })
                                return
                              }
                              if (e.key === 'Escape') {
                                e.preventDefault()
                                e.stopPropagation()
                                dispatchFaceEditor({ type: 'set_ac', open: false })
                                return
                              }
                              if (e.key === 'Enter' && acHighlightIdx >= 0 && suggestions[acHighlightIdx]) {
                                e.preventDefault()
                                selectSuggestion(suggestions[acHighlightIdx])
                                return
                              }
                            }
                            if (e.key === 'Escape') {
                              e.preventDefault()
                              e.stopPropagation()
                              dispatchFaceEditor({ type: 'reset' })
                              return
                            }
                            if (e.key === 'Enter') labelSelectedFace()
                          }}
                          placeholder={
                            reid?.state === 'running'
                              ? '일괄 매칭 완료 후 입력 가능…'
                              : editEntityType === 'cat'
                                ? '고양이 이름 입력...'
                                : editEntityType === 'dog'
                                  ? '강아지 이름 입력...'
                                  : '인물 이름 입력...'
                          }
                          className={`w-full rounded-lg bg-[#111113] border px-2.5 py-1 text-xs text-white disabled:opacity-50 focus:outline-none ${
                            labelError
                              ? 'border-[#FF453A]/70 focus:border-[#FF453A]'
                              : crossSpeciesConflict
                                ? 'border-[#FF9F0A]/70 focus:border-[#FF9F0A]'
                                : linkedPerson
                                  ? 'border-[#30D158]/60 pr-6'
                                  : 'border-white/[0.12] focus:border-[#0A84FF]'
                          }`}
                        />
                        {linkedPerson && !savingFace && reid?.state !== 'running' && (
                          <button
                            type="button"
                            onClick={() => {
                              dispatchFaceEditor({ type: 'clear_linked' })
                            }}
                            title="연결된 기존 인물 해제"
                            aria-label="연결된 인물 해제"
                            className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[#30D158] hover:text-white"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        )}
                        {suggestions.length > 0 && (
                          <div
                            role="listbox"
                            aria-label="인물 자동완성"
                            className="absolute left-0 right-0 top-full mt-1 z-30 max-h-48 overflow-y-auto rounded-lg border border-white/[0.14] bg-[#16161A] shadow-2xl divide-y divide-white/[0.05]"
                          >
                            {suggestions.map((person, idx) => {
                              const highlighted = idx === acHighlightIdx
                              return (
                                <button
                                  key={person.id}
                                  type="button"
                                  role="option"
                                  aria-selected={highlighted}
                                  onMouseDown={(e) => {
                                    e.preventDefault()
                                    selectSuggestion(person)
                                  }}
                                  className={`w-full px-2.5 py-1.5 flex items-center justify-between gap-2 text-left text-xs transition ${
                                    highlighted
                                      ? 'bg-[#0A84FF]/25 text-white'
                                      : 'text-[#E5E5EA] hover:bg-white/[0.08]'
                                  }`}
                                >
                                  <span className="flex items-center gap-1.5 min-w-0">
                                    {person.crop_url ? (
                                      <img
                                        src={person.crop_url}
                                        alt=""
                                        className="w-5 h-5 rounded-full object-cover bg-[#111113] shrink-0"
                                      />
                                    ) : (
                                      <span className="w-5 h-5 rounded-full bg-white/[0.08] flex items-center justify-center shrink-0">
                                        <Users className="w-3 h-3 text-[#636366]" />
                                      </span>
                                    )}
                                    <span className="font-medium truncate">
                                      {person.entity_type === 'cat' ? '🐱 ' : person.entity_type === 'dog' ? '🐶 ' : ''}
                                      {person.name}
                                    </span>
                                    {person.is_group && (
                                      <span className="px-1 rounded bg-[#BF5AF2]/20 text-[#DA8FFF] text-[9px] shrink-0">
                                        그룹
                                      </span>
                                    )}
                                  </span>
                                  <span className="text-[10px] text-[#98989D] tabular-nums shrink-0">
                                    대표 {person.prototype_count} · {person.photo_count.toLocaleString()}장
                                  </span>
                                </button>
                              )
                            })}
                          </div>
                        )}
                      </div>
                      <button
                        disabled={savingFace || reid?.state === 'running' || (!selectedPersonId && !faceNameInput.trim())}
                        aria-busy={savingFace}
                        title={reid?.state === 'running' ? '인물 일괄 매칭이 완료된 후 추가 지정할 수 있습니다.' : undefined}
                        onClick={labelSelectedFace}
                        className="shrink-0 px-2.5 py-1 rounded-lg bg-[#0A84FF] enabled:hover:bg-[#0071E3] disabled:bg-[#56565B] disabled:cursor-not-allowed text-white text-xs inline-flex items-center gap-1"
                      >
                        {savingFace || reid?.state === 'running' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                        {reid?.state === 'running' ? '매칭 중' : faceJob && faceJob !== jobs[0] ? '대기 중' : savingFace ? '저장 중…' : '저장'}
                      </button>
                    </div>
                    {crossSpeciesConflict && !labelError && (
                      <p
                        id={`detail-face-conflict-${editingFace.id}`}
                        role="alert"
                        className="rounded-lg border border-[#FF9F0A]/35 bg-[#FF9F0A]/10 px-2 py-1 text-[11px] text-[#FFD60A] leading-snug"
                      >
                        &lsquo;{crossSpeciesConflict.name}&rsquo;은(는) 이미 {conflictSpeciesKo}({crossSpeciesConflict.photo_count.toLocaleString()}장)으로 등록되어 있습니다. 다른 이름을 입력하거나 인물 · AI 탭에서 기존 항목을 변경·삭제해 주세요.
                      </p>
                    )}
                    {labelError && (
                      <p
                        id={`detail-face-error-${editingFace.id}`}
                        role="alert"
                        className="rounded-lg border border-[#FF453A]/40 bg-[#FF453A]/12 px-2 py-1 text-[11px] text-[#FF8A80] leading-snug"
                      >
                        {labelError}
                      </p>
                    )}
                    </div>
                  )
                })()}
              </div>
            )}

            {/* Albums Membership */}
            {item.albums && item.albums.length > 0 && (
              <div className="space-y-2 pb-3 border-b border-white/[0.07]">
                <div className="text-[11px] font-medium text-[#98989D] inline-flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-[#FF375F]" />
                  소속 앨범 ({item.albums.length})
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {item.albums.map((alb) => (
                    <span
                      key={alb.id}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[#FF375F]/15 border border-[#FF375F]/30 text-[#FF6482] text-[11px]"
                    >
                      <span>{alb.name}</span>
                      <button
                        type="button"
                        onClick={() => toggleAlbumCover(alb.id, alb.name, Boolean(alb.is_cover))}
                        className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium transition ${
                          alb.is_cover
                            ? 'bg-[#FFD60A] text-black'
                            : 'bg-white/[0.08] hover:bg-[#FFD60A]/25 text-[#E5E5EA] hover:text-[#FFD60A]'
                        }`}
                        title={
                          alb.is_cover
                            ? `'${alb.name}' 대표 사진 지정 해제 (자동 베스트샷으로 복원)`
                            : `이 사진을 '${alb.name}' 대표 사진(대시보드 베스트샷)으로 지정`
                        }
                        aria-label={
                          alb.is_cover
                            ? `${alb.name} 대표 사진 해제`
                            : `${alb.name} 대표 사진 지정`
                        }
                      >
                        <Star className={`w-2.5 h-2.5 ${alb.is_cover ? 'fill-black' : ''}`} />
                        대표
                      </button>
                      <button
                        type="button"
                        onClick={() => removeFromAlbum(alb.id, alb.name)}
                        className="hover:text-white transition"
                        title={`'${alb.name}' 앨범에서 빼기 (원본 유지)`}
                        aria-label={`${alb.name} 앨범에서 빼기`}
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* Tags */}
            <div className="space-y-2">
              <div className="text-[11px] font-medium text-[#98989D]">태그</div>
              <div className="flex flex-wrap gap-1.5">
                {item.tags?.map((t) => (
                  <span
                    key={`${t.id}-${t.source}`}
                    title={
                      t.source === 'ai_estimated'
                        ? `AI 위치 추정 (GeoCLIP · 신뢰도 ${Math.round(t.confidence * 100)}%)`
                        : t.source === 'inferred_folder'
                          ? `폴더 기반 위치 분류 (신뢰도 ${Math.round(t.confidence * 100)}%)`
                          : t.source === 'ai_feature'
                            ? `AI 피처 태그 (신뢰도 ${Math.round(t.confidence * 100)}%)`
                            : undefined
                    }
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] ${
                      t.category === 'user'
                        ? 'bg-[#0A84FF]/15 text-[#64B5FF]'
                        : t.source === 'ai_estimated'
                          ? 'bg-[#AF52DE]/15 border border-[#AF52DE]/30 text-[#DA8FFF]'
                          : t.source === 'inferred_folder'
                            ? 'bg-[#30D158]/12 border border-[#30D158]/25 text-[#30D158]'
                            : 'bg-white/[0.06] text-[#E5E5EA]'
                    }`}
                  >
                    {t.source === 'ai_estimated' && <Sparkles className="w-2.5 h-2.5 shrink-0" />}
                    {t.name}
                    {t.source === 'ai_estimated' && (
                      <span className="text-[9px] opacity-80">AI추정</span>
                    )}
                    {t.source === 'inferred_folder' && (
                      <span className="text-[9px] opacity-80">폴더</span>
                    )}
                    {t.category === 'user' && (
                      <button onClick={() => removeTag(t.id)} className="hover:text-white ml-0.5">
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
              <div className="flex gap-1.5">
                <input
                  value={newTag}
                  onChange={(e) => setNewTag(e.target.value)}
                  onKeyDown={(e) => !e.nativeEvent.isComposing && e.keyCode !== 229 && e.key === 'Enter' && addTag()}
                  placeholder="태그 추가..."
                  className="flex-1 rounded-lg bg-[#111113] border border-white/[0.1] px-2.5 py-1.5 text-xs text-white placeholder:text-[#636366]"
                />
                <button
                  onClick={addTag}
                  className="px-2.5 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7] text-xs inline-flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </>
        )}
      </aside>
    </div>
  )
}
