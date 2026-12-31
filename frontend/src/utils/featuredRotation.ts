export const FEATURED_SLOT_COUNT = 9

/**
 * Staggered slot rotation order across the 9-tile magazine grid
 * (slot 0 = 2x2 hero, slots 1..8 = 1x1 tiles) so adjacent tiles do not swap back-to-back.
 */
export const FEATURED_ROTATION_ORDER = [1, 4, 7, 2, 0, 5, 8, 3, 6] as const

export interface FeaturedRotationState {
  /** Media IDs currently rendered in each visible slot (unique, up to FEATURED_SLOT_COUNT). */
  slotIds: number[]
  /** Cursor into poolIds for selecting the next unseen photo. */
  poolCursor: number
  /** Cursor into FEATURED_ROTATION_ORDER for selecting the next slot to swap. */
  slotOrderCursor: number
}

/**
 * Build initial visible slots from the featured pool (preserving backend priority order).
 */
export function initFeaturedRotation(
  poolIds: readonly number[],
  slotCount = FEATURED_SLOT_COUNT,
): FeaturedRotationState {
  const unique = dedupeIds(poolIds)
  const visibleCount = Math.min(slotCount, unique.length)
  return {
    slotIds: unique.slice(0, visibleCount),
    poolCursor: visibleCount % Math.max(1, unique.length),
    slotOrderCursor: 0,
  }
}

/**
 * Reconcile existing visible slots when the dashboard refreshes in the background
 * (e.g., 4s indexing poll) without resetting currently displayed photos unless
 * a photo was removed or new slots became available.
 */
export function reconcileFeaturedRotation(
  prev: FeaturedRotationState,
  poolIds: readonly number[],
  slotCount = FEATURED_SLOT_COUNT,
): FeaturedRotationState {
  const unique = dedupeIds(poolIds)
  const targetCount = Math.min(slotCount, unique.length)
  if (targetCount === 0) {
    return { slotIds: [], poolCursor: 0, slotOrderCursor: 0 }
  }
  if (prev.slotIds.length === 0) {
    return initFeaturedRotation(unique, slotCount)
  }

  const validSet = new Set(unique)
  const kept: number[] = []
  const used = new Set<number>()
  for (const id of prev.slotIds) {
    if (validSet.has(id) && !used.has(id) && kept.length < targetCount) {
      kept.push(id)
      used.add(id)
    }
  }

  // Fill any missing or newly expanded slots from the pool without duplicating visible photos
  let cursor = prev.poolCursor % unique.length
  let checked = 0
  while (kept.length < targetCount && checked < unique.length) {
    const candidate = unique[cursor]
    cursor = (cursor + 1) % unique.length
    checked += 1
    if (!used.has(candidate)) {
      kept.push(candidate)
      used.add(candidate)
    }
  }

  return {
    slotIds: kept,
    poolCursor: cursor,
    slotOrderCursor: prev.slotOrderCursor % FEATURED_ROTATION_ORDER.length,
  }
}

/**
 * Pick the next single slot and unseen media ID to swap into that slot.
 * Returns null if there are no spare photos beyond the visible slots.
 */
export function planNextSingleRotation(
  state: FeaturedRotationState,
  poolIds: readonly number[],
): { slotIndex: number; nextMediaId: number; nextState: FeaturedRotationState } | null {
  const unique = dedupeIds(poolIds)
  const visibleCount = state.slotIds.length
  if (visibleCount === 0 || unique.length <= visibleCount) {
    return null
  }

  // Choose next valid slot index from staggered order
  let orderCursor = state.slotOrderCursor % FEATURED_ROTATION_ORDER.length
  let slotIndex = -1
  for (let i = 0; i < FEATURED_ROTATION_ORDER.length; i += 1) {
    const candidateSlot = FEATURED_ROTATION_ORDER[orderCursor]
    orderCursor = (orderCursor + 1) % FEATURED_ROTATION_ORDER.length
    if (candidateSlot < visibleCount) {
      slotIndex = candidateSlot
      break
    }
  }
  if (slotIndex < 0) return null

  const visibleSet = new Set(state.slotIds)
  let poolCursor = state.poolCursor % unique.length
  let nextMediaId: number | null = null
  for (let i = 0; i < unique.length; i += 1) {
    const candidate = unique[poolCursor]
    poolCursor = (poolCursor + 1) % unique.length
    if (!visibleSet.has(candidate)) {
      nextMediaId = candidate
      break
    }
  }
  if (nextMediaId == null) return null

  const nextSlotIds = state.slotIds.slice()
  nextSlotIds[slotIndex] = nextMediaId
  return {
    slotIndex,
    nextMediaId,
    nextState: {
      slotIds: nextSlotIds,
      poolCursor,
      slotOrderCursor: orderCursor,
    },
  }
}

/**
 * Advance all visible slots to the next fresh batch of unseen best shots (manual shuffle/next set).
 * Prefers photos not currently on screen first, then wraps cleanly if the pool has fewer than 2x slots.
 */
export function advanceFeaturedBatch(
  state: FeaturedRotationState,
  poolIds: readonly number[],
  slotCount = FEATURED_SLOT_COUNT,
): FeaturedRotationState {
  const unique = dedupeIds(poolIds)
  const targetCount = Math.min(slotCount, unique.length)
  if (targetCount === 0 || unique.length <= targetCount) {
    return state
  }

  const currentlyVisible = new Set(state.slotIds)
  const nextSlots: number[] = []
  const picked = new Set<number>()
  let cursor = state.poolCursor % unique.length

  // First pass: pick unseen photos not currently on screen
  for (let i = 0; i < unique.length && nextSlots.length < targetCount; i += 1) {
    const candidate = unique[cursor]
    cursor = (cursor + 1) % unique.length
    if (!currentlyVisible.has(candidate) && !picked.has(candidate)) {
      nextSlots.push(candidate)
      picked.add(candidate)
    }
  }

  // Second pass (when pool is between targetCount+1 and 2*targetCount-1): fill remaining slots
  for (let i = 0; i < unique.length && nextSlots.length < targetCount; i += 1) {
    const candidate = unique[cursor]
    cursor = (cursor + 1) % unique.length
    if (!picked.has(candidate)) {
      nextSlots.push(candidate)
      picked.add(candidate)
    }
  }

  return {
    slotIds: nextSlots,
    poolCursor: cursor,
    slotOrderCursor: 0,
  }
}

function dedupeIds(ids: readonly number[]): number[] {
  const out: number[] = []
  const seen = new Set<number>()
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out
}
