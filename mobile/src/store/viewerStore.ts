import { create } from 'zustand'
import type { MobileFilter } from '@contracts/types'

interface ViewerStore {
  ids: number[]
  setIds: (ids: number[]) => void
  collectionTitle: string
  collectionFilter: MobileFilter
  openCollection: (title: string, filter: MobileFilter) => void
}

export const useViewerStore = create<ViewerStore>((set) => ({
  ids: [],
  setIds: (ids) => set({ ids }),
  collectionTitle: '',
  collectionFilter: {},
  openCollection: (title, filter) => set({ collectionTitle: title, collectionFilter: filter }),
}))
