import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Folder, FolderOpen, HardDrive } from 'lucide-react'
import { formatBytes } from '../api'
import type { DirectoryEntry } from '../types'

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
    nodes.sort((a, b) => a.name.localeCompare(b.name, 'ko'))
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

interface Props {
  directories: DirectoryEntry[]
  isLocalClient: boolean
  clearSelectionKey?: number
  onLink: (folders: { storage_id: number; dir_path: string }[]) => void
  onSelectFolder: (storageId: number, dirPath: string) => void
  onRevealFinder: (storageId: number, dirPath: string) => void
}

export function FolderTreeView({
  directories,
  isLocalClient,
  clearSelectionKey,
  onSelectFolder,
  onLink,
  onRevealFinder,
}: Props) {
  const [picked, setPicked] = useState<Record<string, { storage_id: number; dir_path: string }>>({})
  useEffect(() => {
    if (clearSelectionKey) setPicked({})
  }, [clearSelectionKey])
  const roots = useMemo(() => buildStorageFolderTrees(directories), [directories])
  const allBranchKeys = useMemo(() => collectExpandableKeys(roots), [roots])
  // Default expanded: store only collapsed keys so every branch starts expanded automatically
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(new Set())

  const allCollapsed = allBranchKeys.length > 0 && allBranchKeys.every((k) => collapsedKeys.has(k))

  function toggleKey(key: string) {
    setCollapsedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  function renderNode(node: FolderNode, depth: number) {
    const hasChildren = node.children.length > 0
    const isExpanded = !collapsedKeys.has(node.key)
    const isStorageRoot = depth === 0

    return (
      <div key={node.key}>
        <div
          className="px-3.5 py-2.5 hover:bg-white/[0.03] flex items-center gap-2.5 transition"
          style={{ paddingLeft: `${14 + depth * 22}px` }}
        >
          <input type="checkbox" aria-label={node.name + ' 연동 선택'} className="accent-[#0A84FF]"
            checked={!!picked[node.key]}
            onChange={() => setPicked(prev => {
              const next = { ...prev }
              if (next[node.key]) delete next[node.key]
              else next[node.key] = { storage_id: node.storageId, dir_path: node.dirPath }
              return next
            })} />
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
            <button
              type="button"
              onClick={() => onSelectFolder(node.storageId, node.dirPath)}
              className="text-left font-medium text-[13px] text-[#F5F5F7] hover:text-[#0A84FF] truncate block w-full"
            >
              {node.name}
            </button>
            <div className="text-[11px] text-[#636366] mt-0.5 tabular-nums">
              {node.totalItems.toLocaleString()}항목
              {node.totalRaw > 0 ? ` · RAW ${node.totalRaw.toLocaleString()}` : ''}
              {node.totalVideo > 0 ? ` · 영상 ${node.totalVideo.toLocaleString()}` : ''} ·{' '}
              {formatBytes(node.totalBytes)}
            </div>
          </div>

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
      <div className="flex items-center gap-3 text-xs">
        <button disabled={!Object.keys(picked).length}
          onClick={() => onLink(Object.values(picked))}
          className="rounded-lg bg-[#0A84FF] text-white px-3 py-2 disabled:opacity-45">
          선택한 폴더 앨범에 추가 · 연동 ({Object.keys(picked).length})
        </button>
        {Object.keys(picked).length > 0 && <button onClick={() => setPicked({})}>선택 해제</button>}
      </div>
      {allBranchKeys.length > 0 && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() =>
              setCollapsedKeys(allCollapsed ? new Set() : new Set(allBranchKeys))
            }
            className="px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.11] text-[11px] text-[#D1D1D6] transition"
          >
            {allCollapsed ? '모두 펼치기' : '모두 접기'}
          </button>
        </div>
      )}
      <div className="divide-y divide-white/[0.05] rounded-xl border border-white/[0.07] bg-[#1B1B1F] overflow-hidden">
        {roots.map((root) => renderNode(root, 0))}
      </div>
    </div>
  )
}
