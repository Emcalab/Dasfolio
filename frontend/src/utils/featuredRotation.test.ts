import { describe, expect, it } from 'vitest'
import {
  FEATURED_ROTATION_ORDER,
  FEATURED_SLOT_COUNT,
  advanceFeaturedBatch,
  initFeaturedRotation,
  planNextSingleRotation,
  reconcileFeaturedRotation,
} from './featuredRotation'

describe('featuredRotation utilities', () => {
  it('initializes up to 9 unique visible slots preserving priority order', () => {
    const pool = Array.from({ length: 20 }, (_, i) => i + 1)
    const state = initFeaturedRotation(pool)
    expect(state.slotIds).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(state.poolCursor).toBe(9)
    expect(state.slotOrderCursor).toBe(0)
  })

  it('rotates one slot at a time in staggered order without ever showing duplicate photos', () => {
    const pool = Array.from({ length: 15 }, (_, i) => i + 1)
    let state = initFeaturedRotation(pool)

    const seenNewIds: number[] = []
    for (let step = 0; step < 12; step += 1) {
      const plan = planNextSingleRotation(state, pool)
      expect(plan).not.toBeNull()
      expect(plan!.slotIndex).toBe(FEATURED_ROTATION_ORDER[step % FEATURED_ROTATION_ORDER.length])
      // Newly placed photo must not already be visible in another slot
      expect(state.slotIds).not.toContain(plan!.nextMediaId)
      state = plan!.nextState
      expect(new Set(state.slotIds).size).toBe(FEATURED_SLOT_COUNT)
      seenNewIds.push(plan!.nextMediaId)
    }
    // First 6 swaps cycle through unseen items 10..15 before wrapping around
    expect(seenNewIds.slice(0, 6)).toEqual([10, 11, 12, 13, 14, 15])
  })

  it('returns null when pool has no spare photos beyond visible slots', () => {
    const smallPool = [1, 2, 3, 4, 5]
    const state = initFeaturedRotation(smallPool)
    expect(planNextSingleRotation(state, smallPool)).toBeNull()
    expect(advanceFeaturedBatch(state, smallPool)).toBe(state)
  })

  it('reconciles background dashboard refreshes without resetting already rotated slots', () => {
    const pool = Array.from({ length: 18 }, (_, i) => i + 1)
    let state = initFeaturedRotation(pool)
    state = advanceFeaturedBatch(state, pool)
    expect(state.slotIds).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18])

    // Same pool on 4s refresh -> preserves exact rotated slots
    const reconciled = reconcileFeaturedRotation(state, pool)
    expect(reconciled.slotIds).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18])

    // If photo #12 is excluded/removed from pool -> replaces only slot #12 with an unseen photo
    const poolWithout12 = pool.filter((id) => id !== 12)
    const afterRemoval = reconcileFeaturedRotation(state, poolWithout12)
    expect(afterRemoval.slotIds).toHaveLength(9)
    expect(afterRemoval.slotIds).not.toContain(12)
    expect(new Set(afterRemoval.slotIds).size).toBe(9)
  })

  it('advances a fresh batch of 9 unseen photos on manual shuffle and handles partial pools cleanly', () => {
    const pool18 = Array.from({ length: 18 }, (_, i) => i + 1)
    const s0 = initFeaturedRotation(pool18)
    const s1 = advanceFeaturedBatch(s0, pool18)
    expect(s1.slotIds).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18])

    // Partial pool (12 photos -> 3 unseen + 6 wrapped without duplicates)
    const pool12 = Array.from({ length: 12 }, (_, i) => i + 1)
    const p0 = initFeaturedRotation(pool12)
    const p1 = advanceFeaturedBatch(p0, pool12)
    expect(p1.slotIds).toHaveLength(9)
    expect(new Set(p1.slotIds).size).toBe(9)
    expect(p1.slotIds.slice(0, 3)).toEqual([10, 11, 12])
  })
})
