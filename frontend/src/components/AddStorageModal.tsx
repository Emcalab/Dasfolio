import { useState } from 'react'
import { Folder, FolderOpen, HardDrive, Loader2, ShieldCheck, X } from 'lucide-react'
import { api } from '../api'
import { DirPickerModal } from './DirPickerModal'

interface Props {
  open: boolean
  onClose: () => void
  onAdded: () => void
  onNotify: (msg: string) => void
}

export function AddStorageModal({ open, onClose, onAdded, onNotify }: Props) {
  const [name, setName] = useState('')
  const [rootPath, setRootPath] = useState('')
  const [selectedPaths, setSelectedPaths] = useState<string[]>([])
  const [thumbLocation, setThumbLocation] = useState<'local' | 'das'>('local')
  const [autoSync, setAutoSync] = useState(true)
  const [startScanNow, setStartScanNow] = useState(true)
  const [showPicker, setShowPicker] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!open) return null

  const effectivePaths =
    selectedPaths.length > 0
      ? selectedPaths
      : rootPath.trim()
        ? [rootPath.trim()]
        : []
  const isBatchMode = effectivePaths.length > 1

  async function handleSubmit() {
    if (effectivePaths.length === 0) {
      setError('DAS 사진 최상단 폴더 경로를 선택하거나 입력해 주세요.')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      if (effectivePaths.length === 1) {
        const cleanPath = effectivePaths[0]
        const displayName = name.trim() || cleanPath.split('/').filter(Boolean).pop() || '내 DAS'
        await api.createStorage({
          name: displayName,
          root_abs_path: cleanPath,
          thumb_location: thumbLocation,
          auto_sync_enabled: autoSync,
          start_scan_now: startScanNow,
        })
        onNotify(
          startScanNow
            ? `'${displayName}' 경로를 등록하고 인덱싱을 시작했습니다.`
            : `'${displayName}' 경로를 등록했습니다.`,
        )
      } else {
        const prefix = name.trim()
        let createdCount = 0
        const errors: string[] = []
        for (const p of effectivePaths) {
          const base = p.split('/').filter(Boolean).pop() || '내 DAS'
          const displayName = prefix ? `${prefix} · ${base}` : base
          try {
            await api.createStorage({
              name: displayName,
              root_abs_path: p,
              thumb_location: thumbLocation,
              auto_sync_enabled: autoSync,
              start_scan_now: false,
            })
            createdCount += 1
          } catch (e) {
            errors.push(`${base}: ${e instanceof Error ? e.message : '등록 실패'}`)
          }
        }
        if (createdCount === 0) {
          setError(errors.join(' / ') || 'DAS 경로 등록에 실패했습니다.')
          return
        }
        if (startScanNow) {
          try {
            await api.startIndexer(undefined, 'incremental')
          } catch {
            // indexer may already be running
          }
        }
        const suffix = errors.length > 0 ? ` (${errors.length}개 건너뜀)` : ''
        onNotify(
          startScanNow
            ? `${createdCount}개 폴더를 일괄 등록하고 인덱싱을 시작했습니다.${suffix}`
            : `${createdCount}개 폴더를 일괄 등록했습니다.${suffix}`,
        )
      }
      setName('')
      setRootPath('')
      setSelectedPaths([])
      onAdded()
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'DAS 경로 등록에 실패했습니다.')
    } finally {
      setSubmitting(false)
    }
  }

  function removeSelectedPath(target: string) {
    const next = selectedPaths.filter((p) => p !== target)
    if (next.length === 1) {
      setSelectedPaths([])
      setRootPath(next[0])
    } else {
      setSelectedPaths(next)
    }
  }

  return (
    <>
      <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
        <div className="w-full max-w-lg rounded-2xl border border-white/[0.11] bg-[#1B1B1F] shadow-2xl overflow-hidden">
          {/* Header */}
          <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-[#0A84FF]/15 text-[#0A84FF] flex items-center justify-center">
                <HardDrive className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-[#F5F5F7]">DAS 사진 경로 추가</h2>
                <p className="text-[11px] text-[#98989D]">
                  외장 DAS 또는 로컬 사진 폴더를 1개 또는 여러 개 한 번에 등록합니다
                </p>
              </div>
            </div>
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-white/[0.08] text-[#98989D] hover:text-white transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Body */}
          <div className="p-5 space-y-4 text-xs">
            <div className="rounded-xl border border-[#30D158]/25 bg-[#30D158]/[0.07] px-3.5 py-2.5 flex items-center gap-2.5 text-[#30D158]">
              <ShieldCheck className="w-4 h-4 shrink-0" />
              <span className="text-[11px] leading-relaxed">
                인덱싱은 원본을 <strong>읽기 전용</strong>으로 처리합니다. JPEG 원본 수정은 별도 권한을 받은 소유자가 직접 선택한 경우에만 가능합니다.
              </span>
            </div>

            <div className="space-y-1.5">
              <label className="text-[#98989D] font-medium block">
                사진 최상단 폴더 경로 (다중 선택 지원)
              </label>
              <div className="flex gap-2">
                <input
                  value={isBatchMode ? `${effectivePaths.length}개 폴더 선택됨` : rootPath}
                  readOnly={isBatchMode}
                  onChange={(e) => {
                    setSelectedPaths([])
                    setRootPath(e.target.value)
                    setError(null)
                  }}
                  placeholder="/Volumes/PhotoDAS/Photos"
                  className="flex-1 rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-2 font-mono text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]"
                />
                <button
                  type="button"
                  onClick={() => setShowPicker(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#0A84FF]/15 hover:bg-[#0A84FF]/25 text-[#409CFF] font-medium shrink-0 transition"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  폴더 탐색
                </button>
              </div>

              {isBatchMode && (
                <div className="rounded-xl border border-white/[0.08] bg-[#141417] p-2.5 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-[#409CFF] font-medium">
                      일괄 등록할 폴더 {selectedPaths.length}개
                    </span>
                    <button
                      type="button"
                      onClick={() => setSelectedPaths([])}
                      className="text-[#98989D] hover:text-white transition"
                    >
                      전체 해제
                    </button>
                  </div>
                  <div className="max-h-28 overflow-y-auto space-y-1">
                    {selectedPaths.map((p) => (
                      <div
                        key={p}
                        className="flex items-center justify-between gap-2 px-2 py-1 rounded-md bg-white/[0.04] text-[11px]"
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <Folder className="w-3.5 h-3.5 text-[#0A84FF] shrink-0" />
                          <span className="font-mono text-[#D1D1D6] truncate">{p}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => removeSelectedPath(p)}
                          aria-label={`${p} 제거`}
                          className="p-0.5 rounded hover:bg-white/10 text-[#98989D] hover:text-white shrink-0"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-[#98989D] font-medium block">
                  {isBatchMode ? '공통 접두 이름 (선택)' : '표시 이름 (선택)'}
                </label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => !e.nativeEvent.isComposing && e.keyCode !== 229 && e.key === 'Enter' && handleSubmit()}
                  placeholder={isBatchMode ? '비워두면 각 폴더명 자동 사용' : '예: 메인 PhotoDAS 16TB'}
                  className="w-full rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-2 text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-[#98989D] font-medium block">썸네일 저장 위치</label>
                <select
                  value={thumbLocation}
                  onChange={(e) => setThumbLocation(e.target.value as 'local' | 'das')}
                  className="w-full rounded-lg bg-[#111113] border border-white/[0.1] px-2.5 py-2 text-[#F5F5F7]"
                >
                  <option value="local">Mac 로컬 SSD (DAS 미연결 시에도 검색 가능)</option>
                  <option value="das">DAS 내부 (.dasfolio_cache/)</option>
                </select>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-5 pt-1 text-[#D1D1D6]">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoSync}
                  onChange={(e) => setAutoSync(e.target.checked)}
                  className="accent-[#0A84FF]"
                />
                DAS 재연결 시 자동 증분 동기화
              </label>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={startScanNow}
                  onChange={(e) => setStartScanNow(e.target.checked)}
                  className="accent-[#0A84FF]"
                />
                등록 직후 인덱싱 시작
              </label>
            </div>

            {error && (
              <div className="rounded-lg bg-[#FF453A]/12 border border-[#FF453A]/35 px-3 py-2 text-[11px] text-[#FF6961]">
                {error}
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="px-5 py-3.5 border-t border-white/[0.08] bg-[#161619] flex items-center justify-end gap-2">
            <button
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-[#E5E5EA] text-xs font-medium transition"
            >
              취소
            </button>
            <button
              disabled={submitting}
              onClick={handleSubmit}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-45 text-white text-xs font-medium transition"
            >
              {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {submitting
                ? '등록 중...'
                : isBatchMode
                  ? `${effectivePaths.length}개 경로 일괄 등록`
                  : '경로 등록'}
            </button>
          </div>
        </div>
      </div>

      {showPicker && (
        <DirPickerModal
          title="DAS 사진 최상단 폴더 선택 (다중 선택 가능)"
          initialPath={rootPath || '/Volumes'}
          multiple={true}
          initialSelected={selectedPaths}
          onSelect={(selected) => {
            setSelectedPaths([])
            setRootPath(selected)
            if (!name.trim()) {
              const base = selected.split('/').filter(Boolean).pop()
              if (base) setName(base)
            }
            setError(null)
            setShowPicker(false)
          }}
          onSelectMultiple={(paths) => {
            if (paths.length <= 1) {
              const single = paths[0] || ''
              setSelectedPaths([])
              setRootPath(single)
              if (single && !name.trim()) {
                const base = single.split('/').filter(Boolean).pop()
                if (base) setName(base)
              }
            } else {
              setSelectedPaths(paths)
              setRootPath('')
            }
            setError(null)
            setShowPicker(false)
          }}
          onClose={() => setShowPicker(false)}
        />
      )}
    </>
  )
}
