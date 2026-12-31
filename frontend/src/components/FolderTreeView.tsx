import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  HardDrive,
  Layers,
  Loader2,
  Plus,
  RotateCcw,
} from 'lucide-react'
import { formatBytes } from '../api'
import { compareKoreanNames } from '../utils/koSort'
import type { Album, DirectoryEntry } from '../types'

export type PickedFolderMap = Record<string, { storage_id: number; dir_path: string }>

interface FolderNode {
  key: string
  name: string
  storageId: number
  storageName: string
  storageStatus: string
  dirPath: string
  entry?: DirectoryEntry
  totalItems: number
  totalRaw: number
  totalVideo: number
  totalBytes: number
  coverMediaId: number | null
  children: FolderNode[]
}

function buildStorageFolderTrees(directories: DirectoryEntry[]): FolderNode[] {
  const storageRoots = new Map<number, FolderNode>()

  for (const d of directories) {
    let root = storageRoots.get(d.storage_id)
    if (!root) {
      root = {
        key: `st:${d.storage_id}`,
        name: d.storage_name,
        storageId: d.storage_id,
        storageName: d.storage_name,
        storageStatus: d.storage_status,
        dirPath: '',
        totalItems: 0,
        totalRaw: 0,
        totalVideo: 0,
        totalBytes: 0,
        coverMediaId: d.cover_media_id || null,
        children: [],
      }
      storageRoots.set(d.storage_id, root)
    }

    root.totalItems += d.item_count
    root.totalRaw += d.raw_count
    root.totalVideo += d.video_count
    root.totalBytes += d.total_bytes
    if (!root.coverMediaId && d.cover_media_id) root.coverMediaId = d.cover_media_id

    const clean = (d.dir_path || '').replace(/^\/+|\/+$/g, '')
    if (!clean) {
      root.entry = d
      continue
    }

    const parts = clean.split('/').filter(Boolean)
    let parent = root
    let accPath = ''
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i]
      accPath = accPath ? `${accPath}/${seg}` : seg
      const nodeKey = `st:${d.storage_id}:${accPath}`
      let child = parent.children.find((c) => c.key === nodeKey)
      if (!child) {
        child = {
          key: nodeKey,
          name: seg,
          storageId: d.storage_id,
          storageName: d.storage_name,
          storageStatus: d.storage_status,
          dirPath: accPath,
          totalItems: 0,
          totalRaw: 0,
          totalVideo: 0,
          totalBytes: 0,
          coverMediaId: d.cover_media_id || null,
          children: [],
        }
        parent.children.push(child)
      }
      child.totalItems += d.item_count
      child.totalRaw += d.raw_count
      child.totalVideo += d.video_count
      child.totalBytes += d.total_bytes
      if (!child.coverMediaId && d.cover_media_id) child.coverMediaId = d.cover_media_id
      if (i === parts.length - 1) {
        child.entry = d
      }
      parent = child
    }
  }

  const sortTree = (nodes: FolderNode[]) => {
    nodes.sort((a, b) => compareKoreanNames(a.name, b.name))
    for (const n of nodes) sortTree(n.children)
  }
  const roots = Array.from(storageRoots.values())
  sortTree(roots)
  return roots
}

function collectExpandableKeys(nodes: FolderNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.children.length > 0) {
      out.push(n.key)
      collectExpandableKeys(n.children, out)
    }
  }
  return out
}

function buildTreeIndex(roots: FolderNode[]) {
  const nodeByKey = new Map<string, FolderNode>()
  const parentByKey = new Map<string, string | null>()
  const subtreeByKey = new Map<string, FolderNode[]>()

  const walk = (node: FolderNode, parentKey: string | null): FolderNode[] => {
    nodeByKey.set(node.key, node)
    parentByKey.set(node.key, parentKey)
    const sub: FolderNode[] = [node]
    for (const child of node.children) {
      sub.push(...walk(child, node.key))
    }
    subtreeByKey.set(node.key, sub)
    return sub
  }

  for (const r of roots) walk(r, null)
  return { nodeByKey, parentByKey, subtreeByKey }
}

/**
 * Compact picked folders for recursive album rules:
 * If a parent node AND all of its descendants are checked, emit only the parent
 * so album_rules stays clean instead of adding N redundant child rules.
 * If any descendant was unchecked, emit only the exact checked nodes.
 * Also preserves any picked keys not currently visible (e.g., hidden by search filter).
 */
export function collectEffectiveFolders(
  picked: PickedFolderMap,
  roots: FolderNode[],
  subtreeByKey: Map<string, FolderNode[]>,
): { storage_id: number; dir_path: string }[] {
  const result: { storage_id: number; dir_path: string }[] = []
  const visitedKeys = new Set<string>()

  const markVisited = (nodes: FolderNode[]) => {
    for (const n of nodes) visitedKeys.add(n.key)
  }

  const visit = (node: FolderNode) => {
    const sub = subtreeByKey.get(node.key) || [node]
    const allChecked = sub.every((n) => Boolean(picked[n.key]))
    if (allChecked) {
      result.push({ storage_id: node.storageId, dir_path: node.dirPath })
      markVisited(sub)
      return
    }
    visitedKeys.add(node.key)
    if (picked[node.key] && node.children.length === 0) {
      result.push({ storage_id: node.storageId, dir_path: node.dirPath })
      return
    }
    for (const child of node.children) {
      visit(child)
    }
  }

  for (const r of roots) visit(r)

  // Keep any selections currently outside visible filtered tree
  for (const [k, v] of Object.entries(picked)) {
    if (!visitedKeys.has(k)) {
      result.push(v)
    }
  }
  return result
}

function getLinkedAlbumsForFolder(albums: Album[], storageId: number, dirPath: string): Album[] {
  if (!albums.length) return []
  const norm = (dirPath || '').replace(/^\/+|\/+$/g, '')
  const matched: Album[] = []
  for (const alb of albums) {
    if (!alb.rules?.length) continue
    const hit = alb.rules.some((r) => {
      if (r.filter.storage_id !== storageId) return false
      if (r.filter.dir_path == null) return false
      const ruleDir = r.filter.dir_path.replace(/^\/+|\/+$/g, '')
      if (ruleDir === norm) return true
      if (r.recursive) {
        if (ruleDir === '') return true
        return norm.startsWith(`${ruleDir}/`)
      }
      return false
    })
    if (hit) matched.push(alb)
  }
  return matched
}

interface Props {
  directories: DirectoryEntry[]
  allDirectories?: DirectoryEntry[]
  isLocalClient: boolean
  albums?: Album[]
  clearSelectionKey?: number
  picked?: PickedFolderMap
  onPickedChange?: (next: PickedFolderMap) => void
  collapsedKeys?: Set<string>
  onCollapsedKeysChange?: (next: Set<string>) => void
  quickTargetAlbumId?: string
  onQuickTargetAlbumChange?: (albumId: string) => void
  quickAppending?: boolean
  onQuickAppendFolders?: (
    albumId: number,
    folders: { storage_id: number; dir_path: string }[],
    clearSelection?: boolean,
  ) => Promise<void> | void
  onOpenCreateAlbum?: () => void
  onLink: (folders: { storage_id: number; dir_path: string }[]) => void
  onSelectFolder: (storageId: number, dirPath: string) => void
  onRevealFinder: (storageId: number, dirPath: string) => void
}

export function FolderTreeView({
  directories,
  allDirectories,
  isLocalClient,
  albums = [],
  clearSelectionKey,
  picked: controlledPicked,
  onPickedChange,
  collapsedKeys: controlledCollapsed,
  onCollapsedKeysChange,
  quickTargetAlbumId = '',
  onQuickTargetAlbumChange,
  quickAppending = false,
  onQuickAppendFolders,
  onOpenCreateAlbum,
  onSelectFolder,
  onLink,
  onRevealFinder,
}: Props) {
  const [internalPicked, setInternalPicked] = useState<PickedFolderMap>({})
  const [internalCollapsed, setInternalCollapsed] = useState<Set<string>>(new Set())

  const picked = controlledPicked ?? internalPicked
  const setPicked = (updater: PickedFolderMap | ((prev: PickedFolderMap) => PickedFolderMap)) => {
    const next = typeof updater === 'function' ? updater(picked) : updater
    if (onPickedChange) onPickedChange(next)
    else setInternalPicked(next)
  }

  const collapsedKeys = controlledCollapsed ?? internalCollapsed
  const setCollapsedKeys = (updater: Set<string> | ((prev: Set<string>) => Set<string>)) => {
    const next = typeof updater === 'function' ? updater(collapsedKeys) : updater
    if (onCollapsedKeysChange) onCollapsedKeysChange(next)
    else setInternalCollapsed(next)
  }

  // Only clear internal state when clearSelectionKey increments in uncontrolled mode
  // (controlled callers already clear `picked` synchronously, avoiding passive-effect races)
  const prevClearKeyRef = useRef(clearSelectionKey)
  useEffect(() => {
    if (clearSelectionKey !== prevClearKeyRef.current) {
      prevClearKeyRef.current = clearSelectionKey
      if (clearSelectionKey && controlledPicked === undefined) {
        setInternalPicked({})
      }
    }
  }, [clearSelectionKey, controlledPicked])

  const roots = useMemo(() => buildStorageFolderTrees(directories), [directories])
  const fullRoots = useMemo(
    () => (allDirectories && allDirectories !== directories ? buildStorageFolderTrees(allDirectories) : roots),
    [allDirectories, directories, roots],
  )
  const allBranchKeys = useMemo(() => collectExpandableKeys(roots), [roots])
  const { parentByKey, subtreeByKey } = useMemo(() => buildTreeIndex(roots), [roots])
  const { subtreeByKey: fullSubtreeByKey } = useMemo(
    () => (fullRoots === roots ? { subtreeByKey } : buildTreeIndex(fullRoots)),
    [fullRoots, roots, subtreeByKey],
  )

  const allCollapsed = allBranchKeys.length > 0 && allBranchKeys.every((k) => collapsedKeys.has(k))
  const pickedCount = Object.keys(picked).length
  const effectiveFolders = useMemo(
    () => collectEffectiveFolders(picked, fullRoots, fullSubtreeByKey),
    [picked, fullRoots, fullSubtreeByKey],
  )
  const targetAlbum = useMemo(
    () => albums.find((a) => String(a.id) === quickTargetAlbumId) ?? null,
    [albums, quickTargetAlbumId],
  )

  function toggleKey(key: string) {
    setCollapsedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  function toggleNodeSelection(node: FolderNode) {
    const visibleSub = subtreeByKey.get(node.key) || [node]
    const fullSub = fullSubtreeByKey.get(node.key) || visibleSub
    const hasHiddenDescendants = fullSub.length > visibleSub.length
    const selectableSub = hasHiddenDescendants
      ? visibleSub.filter((n) => {
          const nVis = subtreeByKey.get(n.key) || [n]
          const nFull = fullSubtreeByKey.get(n.key) || nVis
          return nFull.length === nVis.length
        })
      : visibleSub
    const allVisibleSelected =
      selectableSub.length > 0 && selectableSub.every((n) => Boolean(picked[n.key]))

    setPicked((prev) => {
      const next: PickedFolderMap = { ...prev }
      if (allVisibleSelected) {
        // Uncheck visible subtree + clear ancestors so parent becomes indeterminate if siblings remain
        for (const n of visibleSub) {
          delete next[n.key]
        }
        let ancKey = parentByKey.get(node.key) ?? null
        while (ancKey) {
          delete next[ancKey]
          ancKey = parentByKey.get(ancKey) ?? null
        }
      } else {
        // Check only nodes whose full subtree is visible (never silently select hidden non-matching folders during search)
        for (const n of selectableSub) {
          next[n.key] = { storage_id: n.storageId, dir_path: n.dirPath }
        }
      }
      return next
    })
  }

  function renderNode(node: FolderNode, depth: number) {
    const hasChildren = node.children.length > 0
    const isExpanded = !collapsedKeys.has(node.key)
    const isStorageRoot = depth === 0
    const visibleSub = subtreeByKey.get(node.key) || [node]
    const fullSub = fullSubtreeByKey.get(node.key) || visibleSub
    const allSelected = fullSub.every((n) => Boolean(picked[n.key]))
    const someSelected = !allSelected && visibleSub.some((n) => Boolean(picked[n.key]))
    const linkedAlbums = getLinkedAlbumsForFolder(albums, node.storageId, node.dirPath)
    const alreadyInTarget =
      targetAlbum != null && linkedAlbums.some((a) => a.id === targetAlbum.id)

    return (
      <div key={node.key}>
        <div
          className={`px-3.5 py-2.5 flex items-center gap-2.5 transition ${
            allSelected
              ? 'bg-[#0A84FF]/[0.09] hover:bg-[#0A84FF]/[0.13]'
              : someSelected
                ? 'bg-[#0A84FF]/[0.04] hover:bg-white/[0.04]'
                : 'hover:bg-white/[0.03]'
          }`}
          style={{ paddingLeft: `${14 + depth * 22}px` }}
        >
          <input
            type="checkbox"
            aria-label={node.name + ' 연동 선택'}
            className="accent-[#0A84FF] cursor-pointer"
            checked={allSelected}
            ref={(el) => {
              if (el) el.indeterminate = someSelected
            }}
            onChange={() => toggleNodeSelection(node)}
          />
          {hasChildren ? (
            <button
              type="button"
              onClick={() => toggleKey(node.key)}
              className="w-5 h-5 rounded flex items-center justify-center text-[#98989D] hover:text-white hover:bg-white/[0.08] shrink-0"
              aria-label={isExpanded ? '접기' : '펼치기'}
            >
              {isExpanded ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )}
            </button>
          ) : (
            <span className="w-5 h-5 shrink-0" />
          )}

          {node.entry?.cover_media_id ? (
            <img
              src={`/api/media/${node.entry.cover_media_id}/thumb`}
              alt={node.name}
              onClick={() => onSelectFolder(node.storageId, node.dirPath)}
              className="w-9 h-9 rounded-[5px] object-cover bg-[#111113] shrink-0 cursor-pointer"
            />
          ) : (
            <div className="w-9 h-9 rounded-[5px] bg-white/[0.05] border border-white/[0.07] flex items-center justify-center shrink-0">
              {isStorageRoot ? (
                <HardDrive className="w-4 h-4 text-[#5AC8FA]" />
              ) : isExpanded && hasChildren ? (
                <FolderOpen className="w-4 h-4 text-[#5AC8FA]" />
              ) : (
                <Folder className="w-4 h-4 text-[#8E8E93]" />
              )}
            </div>
          )}

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <button
                type="button"
                onClick={() => onSelectFolder(node.storageId, node.dirPath)}
                className="text-left font-medium text-[13px] text-[#F5F5F7] hover:text-[#0A84FF] truncate"
              >
                {node.name}
              </button>
              {linkedAlbums.slice(0, 2).map((alb) => (
                <span
                  key={alb.id}
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#30D158]/15 border border-[#30D158]/30 text-[#30D158] text-[10px] font-medium shrink-0 max-w-[110px] truncate"
                  title={`'${alb.name}' 앨범에 연동됨`}
                >
                  <Check className="w-2.5 h-2.5 shrink-0" />
                  <span className="truncate">{alb.name}</span>
                </span>
              ))}
              {linkedAlbums.length > 2 && (
                <span className="text-[10px] text-[#30D158] shrink-0">
                  +{linkedAlbums.length - 2}
                </span>
              )}
            </div>
            <div className="text-[11px] text-[#636366] mt-0.5 tabular-nums">
              {node.totalItems.toLocaleString()}항목
              {node.totalRaw > 0 ? ` · RAW ${node.totalRaw.toLocaleString()}` : ''}
              {node.totalVideo > 0 ? ` · 영상 ${node.totalVideo.toLocaleString()}` : ''} ·{' '}
              {formatBytes(node.totalBytes)}
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {targetAlbum && onQuickAppendFolders && (
              <button
                type="button"
                disabled={quickAppending}
                onClick={() =>
                  onQuickAppendFolders(
                    targetAlbum.id,
                    [{ storage_id: node.storageId, dir_path: node.dirPath }],
                    false,
                  )
                }
                className={`px-2 py-1 rounded-lg text-[11px] inline-flex items-center gap-1 max-w-[180px] transition disabled:opacity-45 ${
                  alreadyInTarget
                    ? 'bg-[#30D158]/12 text-[#30D158] hover:bg-[#30D158]/20'
                    : 'bg-[#0A84FF]/15 text-[#64B5FF] hover:bg-[#0A84FF]/25'
                }`}
                title={
                  alreadyInTarget
                    ? `이미 '${targetAlbum.name}'에 자동 추가 연동됨 (클릭 시 새 사진 동기화)`
                    : `'${targetAlbum.name}' 앨범에 이 폴더(하위 포함) 바로 자동 추가 연동`
                }
              >
                {alreadyInTarget ? (
                  <Check className="w-3 h-3 shrink-0" />
                ) : (
                  <Plus className="w-3 h-3 shrink-0" />
                )}
                <span className="truncate">
                  {alreadyInTarget
                    ? `'${targetAlbum.name}' 연동됨`
                    : `'${targetAlbum.name}'에 담기`}
                </span>
              </button>
            )}

            {isLocalClient && node.storageStatus === 'online' && (
              <button
                type="button"
                onClick={() => onRevealFinder(node.storageId, node.dirPath)}
                className="px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[11px] text-[#E5E5EA] inline-flex items-center gap-1 shrink-0 transition"
              >
                <FolderOpen className="w-3 h-3" />
                Finder
              </button>
            )}
          </div>
        </div>

        {hasChildren && isExpanded && (
          <div className="border-l border-white/[0.05] ml-6">
            {node.children.map((child) => renderNode(child, depth + 1))}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {/* Sticky Folder-to-Album Organizer Bar */}
      <div className="sticky top-0 z-20 rounded-xl border border-white/[0.09] bg-[#16161A]/95 backdrop-blur-xl px-3.5 py-2.5 shadow-lg space-y-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          {/* Quick target album selector for rapid cumulative organizing */}
          {onQuickTargetAlbumChange && (
            <div className="flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5 text-[#64B5FF] shrink-0" />
              <select
                aria-label="빠른 추가 대상 앨범"
                value={quickTargetAlbumId}
                onChange={(e) => onQuickTargetAlbumChange(e.target.value)}
                className="rounded-lg bg-[#111113] border border-white/[0.1] px-2.5 py-1.5 text-xs text-[#F5F5F7] max-w-[200px]"
              >
                <option value="">대상 앨범 선택 (빠른 누적)...</option>
                {[...albums].sort((a, b) => compareKoreanNames(a.name, b.name)).map((a) => (
                  <option key={a.id} value={String(a.id)}>
                    {a.name} ({a.item_count.toLocaleString()}장)
                  </option>
                ))}
              </select>
              {onOpenCreateAlbum && (
                <button
                  type="button"
                  onClick={onOpenCreateAlbum}
                  className="px-2 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[#E5E5EA] inline-flex items-center gap-1 transition"
                  title="새 앨범 만들기"
                >
                  <Plus className="w-3 h-3" />
                  새 앨범
                </button>
              )}
            </div>
          )}

          {/* Action buttons */}
          <div className="flex flex-wrap items-center gap-2 flex-1">
            {targetAlbum && onQuickAppendFolders ? (
              <>
                <button
                  type="button"
                  disabled={!pickedCount || quickAppending}
                  onClick={() => onQuickAppendFolders(targetAlbum.id, effectiveFolders, true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white px-3 py-1.5 font-medium disabled:opacity-40 transition"
                >
                  {quickAppending ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" />
                  )}
                  ‘{targetAlbum.name}’에 바로 누적 추가 ({pickedCount})
                </button>
                <button
                  type="button"
                  disabled={!pickedCount}
                  onClick={() => onLink(effectiveFolders)}
                  className="rounded-lg bg-white/[0.07] hover:bg-white/[0.13] text-[#E5E5EA] px-2.5 py-1.5 disabled:opacity-40 transition"
                >
                  상세 옵션 · 연동
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={!pickedCount}
                onClick={() => onLink(effectiveFolders)}
                className="rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white px-3 py-1.5 font-medium disabled:opacity-40 transition"
              >
                선택한 폴더 앨범에 추가 · 연동 ({pickedCount})
              </button>
            )}

            {pickedCount > 0 && (
              <button
                type="button"
                onClick={() => setPicked({})}
                className="inline-flex items-center gap-1 rounded-lg bg-white/[0.07] hover:bg-[#FF453A]/20 text-[#E5E5EA] hover:text-[#FF6961] border border-white/[0.08] px-2.5 py-1.5 transition"
              >
                <RotateCcw className="w-3 h-3" />
                선택 초기화
              </button>
            )}
          </div>

          {allBranchKeys.length > 0 && (
            <button
              type="button"
              onClick={() =>
                setCollapsedKeys(allCollapsed ? new Set() : new Set(allBranchKeys))
              }
              className="px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.11] text-[11px] text-[#D1D1D6] transition shrink-0"
            >
              {allCollapsed ? '모두 펼치기' : '모두 접기'}
            </button>
          )}
        </div>

        {pickedCount > 0 && effectiveFolders.length !== pickedCount && (
          <div className="text-[11px] text-[#98989D]">
            총 {pickedCount}개 폴더 선택됨 (상위 폴더 기준 <span className="text-[#64B5FF] font-medium">{effectiveFolders.length}개</span> 조건으로 깔끔하게 누적됩니다)
          </div>
        )}
      </div>

      <div className="divide-y divide-white/[0.05] rounded-xl border border-white/[0.07] bg-[#1B1B1F] overflow-hidden">
        {roots.map((r) => renderNode(r, 0))}
      </div>
    </div>
  )
}
