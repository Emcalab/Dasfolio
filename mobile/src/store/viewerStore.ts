import { create } from 'zustand'
import type { MobileFilter } from '@contracts/types'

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
  setIds: (ids: number[]) => void
  setItems: (items: ViewerItemMeta[]) => void
  collectionTitle: string
  collectionFilter: MobileFilter
  openCollection: (title: string, filter: MobileFilter) => void
}

export const useViewerStore = create<ViewerStore>((set) => ({
  ids: [],
  metaById: {},
  setIds: (ids) => set({ ids, metaById: {} }),
  setItems: (items) => {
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
    set({ ids, metaById })
  },
  collectionTitle: '',
  collectionFilter: {},
  openCollection: (title, filter) => set({ collectionTitle: title, collectionFilter: filter }),
}))
