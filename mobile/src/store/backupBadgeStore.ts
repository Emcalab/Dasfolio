import { create } from 'zustand'
import type { TileBackupBadge } from '@/backup/backupLedger'

interface BackupBadgeStore {
  /** Per-media_id timeline badge state (preserves stack_similar & stack_pairs aggregates). */
  badgesByMediaId: Record<number, TileBackupBadge>
  /** Separate single-item detail badge state so opening Viewer never clobbers timeline stack badges. */
  detailBadgesByMediaId: Record<number, TileBackupBadge>
  /** Monotonic counter bumped whenever local presence or server presence changes. */
  revision: number
  mergeBadges: (patch: Record<number, TileBackupBadge>) => void
  mergeDetailBadges: (patch: Record<number, TileBackupBadge>) => void
  bumpRevision: () => void
  clearAll: () => void
}

function mergeRecord(
  prevMap: Record<number, TileBackupBadge>,
  patch: Record<number, TileBackupBadge>,
): Record<number, TileBackupBadge> | null {
  let changed = false
  const next = { ...prevMap }
  for (const [keyStr, badge] of Object.entries(patch)) {
    const id = Number(keyStr)
    const prev = prevMap[id]
    if (
      !prev ||
      prev.kind !== badge.kind ||
      prev.label !== badge.label ||
      prev.matchedCount !== badge.matchedCount ||
      prev.totalCount !== badge.totalCount
    ) {
      next[id] = badge
      changed = true
    }
  }
  return changed ? next : null
}

export const useBackupBadgeStore = create<BackupBadgeStore>((set) => ({
  badgesByMediaId: {},
  detailBadgesByMediaId: {},
  revision: 0,

  mergeBadges: (patch) =>
    set((state) => {
      const next = mergeRecord(state.badgesByMediaId, patch)
      return next ? { badgesByMediaId: next } : state
    }),

  mergeDetailBadges: (patch) =>
    set((state) => {
      const next = mergeRecord(state.detailBadgesByMediaId, patch)
      return next ? { detailBadgesByMediaId: next } : state
    }),

  bumpRevision: () => set((state) => ({ revision: state.revision + 1 })),

  clearAll: () =>
    set((state) => ({
      badgesByMediaId: {},
      detailBadgesByMediaId: {},
      revision: state.revision + 1,
    })),
}))
