import { create } from 'zustand'
import type { MobileFilter, MobileWorkspaceMode } from '@contracts/types'

export interface ViewerItemMeta {
  id: number
  updated_at?: string
  media_type?: string
  is_online?: boolean
  width?: number | null
  height?: number | null
}

interface ViewerStore {
  ids: number[]
  metaById: Record<number, ViewerItemMeta>
  workspace: MobileWorkspaceMode
  setIds: (ids: number[], workspace?: MobileWorkspaceMode) => void
  setItems: (items: ViewerItemMeta[], workspace?: MobileWorkspaceMode) => void
  collectionTitle: string
  collectionFilter: MobileFilter
  collectionWorkspace: MobileWorkspaceMode
  openCollection: (title: string, filter: MobileFilter, workspace?: MobileWorkspaceMode) => void
  reset: () => void
}

export const useViewerStore = create<ViewerStore>((set) => ({
  ids: [],
  metaById: {},
  workspace: 'shared',
  setIds: (ids, workspace = 'shared') => set({ ids, metaById: {}, workspace }),
  setItems: (items, workspace = 'shared') => {
    const ids: number[] = []
    const metaById: Record<number, ViewerItemMeta> = {}
    for (const it of items) {
      ids.push(it.id)
      metaById[it.id] = {
        id: it.id,
        updated_at: it.updated_at,
        media_type: it.media_type,
        is_online: it.is_online,
        width: it.width,
        height: it.height,
      }
    }
    set({ ids, metaById, workspace })
  },
  collectionTitle: '',
  collectionFilter: {},
  collectionWorkspace: 'shared',
  openCollection: (title, filter, workspace = 'shared') =>
    set({ collectionTitle: title, collectionFilter: filter, collectionWorkspace: workspace }),
  reset: () =>
    set({
      ids: [],
      metaById: {},
      workspace: 'shared',
      collectionTitle: '',
      collectionFilter: {},
      collectionWorkspace: 'shared',
    }),
}))
