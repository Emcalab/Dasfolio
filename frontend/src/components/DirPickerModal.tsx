import { useEffect, useState } from 'react'
import { Check, CheckSquare, ChevronUp, Database, Folder, HardDrive, Square, X } from 'lucide-react'
import { api, formatBytes } from '../api'

interface Props {
  title: string
  initialPath?: string
  multiple?: boolean
  fileExt?: string
  initialSelected?: string[]
  onSelect: (path: string) => void
  onSelectMultiple?: (paths: string[]) => void
  onClose: () => void
}

export function DirPickerModal({
  title,
  initialPath,
  multiple = false,
  fileExt,
  initialSelected,
  onSelect,
  onSelectMultiple,
  onClose,
}: Props) {
  const [current, setCurrent] = useState(initialPath || '/Volumes')
  const [parent, setParent] = useState<string | null>(null)
  const [entries, setEntries] = useState<Array<{ name: string; path: string }>>([])
  const [files, setFiles] = useState<Array<{ name: string; path: string; size_bytes: number; mtime: number }>>([])
  const [shortcuts, setShortcuts] = useState<Array<{ name: string; path: string }>>([])
  const [selectedPaths, setSelectedPaths] = useState<string[]>(initialSelected || [])
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function load(path?: string) {
    setLoading(true)
    setError(null)
    try {
      const res = await api.browseDirs(
        path,
        fileExt ? { fileExt, includeHidden: true } : undefined,
      )
      setCurrent(res.current)
      setParent(res.parent)
      setEntries(res.entries)
      setFiles(res.files || [])
      setSelectedFilePath(null)
      setShortcuts(res.shortcuts)
    } catch (e) {
      setError(e instanceof Error ? e.message : '폴더를 불러올 수 없습니다.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load(initialPath || '/Volumes')
  }, [initialPath, fileExt])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  function togglePath(path: string) {
    setSelectedPaths((prev) =>
      prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path],
    )
  }

  const visibleAllSelected =
    multiple && entries.length > 0 && entries.every((entry) => selectedPaths.includes(entry.path))

  function toggleSelectAllVisible() {
    if (!multiple || entries.length === 0) return
    const visiblePaths = entries.map((e) => e.path)
    if (visibleAllSelected) {
      setSelectedPaths((prev) => prev.filter((p) => !visiblePaths.includes(p)))
    } else {
      setSelectedPaths((prev) => {
        const next = [...prev]
        for (const p of visiblePaths) {
          if (!next.includes(p)) next.push(p)
        }
        return next
      })
    }
  }

  function handleConfirm() {
    if (fileExt) {
      if (!selectedFilePath) return
      onSelect(selectedFilePath)
      onClose()
      return
    }
    if (multiple && selectedPaths.length > 0) {
      if (onSelectMultiple) {
        onSelectMultiple(selectedPaths)
      } else {
        onSelect(selectedPaths[0])
      }
      onClose()
      return
    }
    if (multiple && onSelectMultiple) {
      onSelectMultiple([current])
    } else {
      onSelect(current)
    }
    onClose()
  }

  return (
    <div className="fixed inset-0 z-[60] bg-black/65 backdrop-blur-sm flex items-center justify-center p-4">
      <div
        role="dialog"
        aria-label={title}
        className="w-full max-w-2xl rounded-2xl border border-white/[0.12] bg-[#1C1C20] shadow-2xl overflow-hidden flex flex-col max-h-[82vh]"
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-white/[0.08]">
          <div>
            <h3 className="font-semibold text-sm text-[#F5F5F7]">{title}</h3>
            {multiple && (
              <p className="text-[11px] text-[#98989D] mt-0.5">
                체크박스로 여러 폴더를 동시에 선택하거나, 폴더명을 클릭해 안으로 이동할 수 있습니다.
              </p>
            )}
            {fileExt && (
              <p className="text-[11px] text-[#98989D] mt-0.5">
                폴더를 이동한 뒤 복원할 {fileExt} 백업 파일을 선택하세요. (.dasfolio_cache 폴더도 탐색 가능)
              </p>
            )}
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-md hover:bg-white/[0.08] text-[#98989D]"
            aria-label="닫기"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-4 py-2.5 bg-[#161619] border-b border-white/[0.07] flex flex-wrap gap-1.5">
          {shortcuts.map((s) => (
            <button
              key={s.path}
              onClick={() => load(s.path)}
              className="inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.11] text-[#E5E5EA] transition"
            >
              <HardDrive className="w-3.5 h-3.5 text-[#98989D]" />
              {s.name}
            </button>
          ))}
        </div>

        <div className="px-4 py-2 border-b border-white/[0.07] flex items-center gap-2 text-xs">
          <button
            disabled={!parent}
            onClick={() => parent && load(parent)}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.11] disabled:opacity-35 text-[#E5E5EA] shrink-0"
          >
            <ChevronUp className="w-3.5 h-3.5" />
            상위
          </button>
          <span className="font-mono text-[#98989D] truncate flex-1">{current}</span>
          {multiple && entries.length > 0 && (
            <button
              type="button"
              onClick={toggleSelectAllVisible}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.12] text-[#E5E5EA] shrink-0 transition"
            >
              {visibleAllSelected ? (
                <CheckSquare className="w-3.5 h-3.5 text-[#0A84FF]" />
              ) : (
                <Square className="w-3.5 h-3.5 text-[#98989D]" />
              )}
              {visibleAllSelected ? '현재 목록 해제' : '현재 목록 전체 선택'}
            </button>
          )}
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-0.5 min-h-[240px]">
          {loading && <div className="p-6 text-center text-xs text-[#636366]">불러오는 중...</div>}
          {error && <div className="p-4 text-xs text-[#FF453A]">{error}</div>}
          {!loading && entries.length === 0 && (!fileExt || files.length === 0) && (
            <div className="p-6 text-center text-xs text-[#636366]">
              {fileExt ? `표시할 하위 폴더나 ${fileExt} 파일이 없습니다.` : '하위 폴더가 없습니다.'}
            </div>
          )}
          {!loading &&
            fileExt &&
            files.map((file) => {
              const isSelected = selectedFilePath === file.path
              return (
                <button
                  key={file.path}
                  type="button"
                  onClick={() => setSelectedFilePath(file.path)}
                  onDoubleClick={() => {
                    onSelect(file.path)
                    onClose()
                  }}
                  className={`w-full flex items-center justify-between gap-2.5 px-3 py-2 rounded-lg text-left text-[13px] transition ${
                    isSelected
                      ? 'bg-[#0A84FF]/20 border border-[#0A84FF]/50 text-white'
                      : 'border border-transparent hover:bg-white/[0.06] text-[#F5F5F7]'
                  }`}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <Database className="w-4 h-4 text-[#30D158] shrink-0" />
                    <span className="truncate font-mono text-xs">{file.name}</span>
                  </span>
                  <span className="text-[11px] text-[#98989D] tabular-nums shrink-0">
                    {formatBytes(file.size_bytes)}
                  </span>
                </button>
              )
            })}
          {!loading &&
            entries.map((entry) => {
              const isSelected = multiple && selectedPaths.includes(entry.path)
              return (
                <div
                  key={entry.path}
                  className={`w-full flex items-center gap-1.5 rounded-lg transition ${
                    isSelected
                      ? 'bg-[#0A84FF]/14 border border-[#0A84FF]/30'
                      : 'border border-transparent hover:bg-white/[0.06]'
                  }`}
                >
                  {multiple && (
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={isSelected}
                      aria-label={`${entry.name} 선택`}
                      onClick={() => togglePath(entry.path)}
                      className="pl-2.5 pr-1 py-2 flex items-center justify-center shrink-0"
                    >
                      <span
                        className={`w-4 h-4 rounded-[4px] border flex items-center justify-center transition ${
                          isSelected
                            ? 'bg-[#0A84FF] border-[#0A84FF] text-white'
                            : 'border-white/25 bg-black/20 text-transparent hover:border-white/50'
                        }`}
                      >
                        <Check className="w-3 h-3" />
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => load(entry.path)}
                    className={`flex-1 min-w-0 flex items-center gap-2.5 py-2 pr-3 ${
                      multiple ? 'pl-1' : 'pl-3'
                    } text-left text-[13px] text-[#F5F5F7]`}
                  >
                    <Folder className="w-4 h-4 text-[#0A84FF] shrink-0" />
                    <span className="truncate">{entry.name}</span>
                  </button>
                </div>
              )
            })}
        </div>

        {multiple && selectedPaths.length > 0 && (
          <div className="px-4 py-2 border-t border-white/[0.07] bg-[#141417] space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-[#409CFF] font-medium">
                선택된 폴더 {selectedPaths.length}개
              </span>
              <button
                type="button"
                onClick={() => setSelectedPaths([])}
                className="text-[#98989D] hover:text-white transition"
              >
                선택 초기화
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5 max-h-20 overflow-y-auto">
              {selectedPaths.map((p) => {
                const label = p.split('/').filter(Boolean).pop() || p
                return (
                  <span
                    key={p}
                    title={p}
                    className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-md bg-[#0A84FF]/15 border border-[#0A84FF]/30 text-[11px] text-[#E5E5EA]"
                  >
                    <span className="max-w-[180px] truncate">{label}</span>
                    <button
                      type="button"
                      onClick={() => togglePath(p)}
                      aria-label={`${label} 선택 해제`}
                      className="p-0.5 rounded hover:bg-white/10 text-[#98989D] hover:text-white"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                )
              })}
            </div>
          </div>
        )}

        <div className="px-4 py-3 border-t border-white/[0.08] bg-[#161619] flex items-center justify-between gap-2">
          <span className="text-xs text-[#98989D] truncate font-mono">
            {fileExt
              ? selectedFilePath || `${fileExt} 파일을 선택해 주세요`
              : multiple && selectedPaths.length > 0
                ? `${selectedPaths.length}개 폴더 선택됨`
                : current}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-lg text-xs bg-white/[0.07] hover:bg-white/[0.12] text-[#E5E5EA]"
            >
              취소
            </button>
            <button
              type="button"
              disabled={Boolean(fileExt && !selectedFilePath)}
              onClick={handleConfirm}
              className="px-3.5 py-1.5 rounded-lg text-xs bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-40 text-white font-medium"
            >
              {fileExt
                ? '이 백업 파일 선택'
                : multiple && selectedPaths.length > 0
                  ? `${selectedPaths.length}개 폴더 선택`
                  : '선택'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
