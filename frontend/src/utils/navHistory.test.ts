import { describe, expect, it } from 'vitest'
import {
  classifyNavTransition,
  createNavHistory,
  describeNavEntry,
  isBrowserNavPayload,
  jumpNavHistoryByEntryId,
  recordNavHistory,
  stepNavHistory,
  type NavSnapshot,
} from './navHistory'

const snap = (overrides: Partial<NavSnapshot> = {}): NavSnapshot => ({
  tab: 'dashboard',
  filter: { stack_pairs: true },
  albumInnerView: 'all',
  semanticMode: false,
  activePersonName: null,
  ...overrides,
})

describe('navHistory utilities', () => {
  it('classifies identical states as noop, toolbar tweaks as replace, and destination jumps as push', () => {
    const a = snap({ tab: 'timeline', filter: { stack_pairs: true, album_id: 7 } })
    expect(classifyNavTransition(a, snap({ tab: 'timeline', filter: { stack_pairs: true, album_id: 7 } }))).toBe(
      'noop',
    )
    // Fine-grained sort/favorite toggles replace in-place
    expect(
      classifyNavTransition(
        a,
        snap({ tab: 'timeline', filter: { stack_pairs: true, album_id: 7, favorite: true, sort: 'oldest' } }),
      ),
    ).toBe('replace')
    // Switching album inner view or album id pushes
    expect(
      classifyNavTransition(
        a,
        snap({ tab: 'timeline', filter: { stack_pairs: true, album_id: 7 }, albumInnerView: 'folders' }),
      ),
    ).toBe('push')
    expect(classifyNavTransition(a, snap({ tab: 'albums', filter: { stack_pairs: true, album_id: 7 } }))).toBe(
      'push',
    )
    // Search refinement ("바" -> "바다") replaces, entering/clearing pushes
    const search1 = snap({ tab: 'timeline', filter: { stack_pairs: true, q: '바' } })
    const search2 = snap({ tab: 'timeline', filter: { stack_pairs: true, q: '바다' } })
    const cleared = snap({ tab: 'timeline', filter: { stack_pairs: true } })
    expect(classifyNavTransition(cleared, search1)).toBe('push')
    expect(classifyNavTransition(search1, search2)).toBe('replace')
    expect(classifyNavTransition(search2, cleared)).toBe('push')
  })

  it('ignores irrelevant filter changes on non-media tabs', () => {
    const albumsA = snap({ tab: 'albums', filter: { stack_pairs: true } })
    const albumsB = snap({ tab: 'albums', filter: { stack_pairs: true, album_id: 12, q: 'foo' } })
    expect(classifyNavTransition(albumsA, albumsB)).toBe('noop')
  })

  it('records pushes, saves scrollTop, truncates forward history on branch, and caps max entries', () => {
    let h = createNavHistory(snap({ tab: 'dashboard' }))
    const r1 = recordNavHistory(h, snap({ tab: 'people' }), 120)
    expect(r1.kind).toBe('push')
    h = r1.state
    expect(h.entries[0].scrollTop).toBe(120)
    expect(h.index).toBe(1)

    const r2 = recordNavHistory(
      h,
      snap({ tab: 'timeline', filter: { person_id: 2 }, activePersonName: '울아부지' }),
      480,
    )
    h = r2.state
    expect(h.entries[1].scrollTop).toBe(480)
    expect(h.index).toBe(2)

    // Go back to people, preserving timeline scrollTop
    const back1 = stepNavHistory(h, -1, 310)
    expect(back1.target?.tab).toBe('people')
    expect(back1.target?.scrollTop).toBe(480)
    h = back1.state
    expect(h.entries[2].scrollTop).toBe(310)

    // Go forward restores timeline scrollTop
    const fwd1 = stepNavHistory(h, 1, 500)
    expect(fwd1.target?.tab).toBe('timeline')
    expect(fwd1.target?.scrollTop).toBe(310)
    expect(fwd1.target?.activePersonName).toBe('울아부지')
    h = fwd1.state

    // Back once then push a new destination discards forward branch
    h = stepNavHistory(h, -1, 100).state
    const branched = recordNavHistory(h, snap({ tab: 'settings' }), 500)
    expect(branched.state.entries.map((e) => e.tab)).toEqual(['dashboard', 'people', 'settings'])
    expect(branched.state.index).toBe(2)

    // Max entry cap
    let capped = createNavHistory(snap({ tab: 'dashboard' }))
    for (let i = 1; i <= 5; i += 1) {
      capped = recordNavHistory(
        capped,
        snap({ tab: 'timeline', filter: { album_id: i } }),
        i * 10,
        3,
      ).state
    }
    expect(capped.entries).toHaveLength(3)
    expect(capped.entries.map((e) => e.filter.album_id)).toEqual([3, 4, 5])
    expect(capped.index).toBe(2)
  })

  it('jumps accurately by entryId and validates browser payloads', () => {
    let h = createNavHistory(snap({ tab: 'dashboard' }))
    h = recordNavHistory(h, snap({ tab: 'albums' }), 0).state
    h = recordNavHistory(h, snap({ tab: 'settings' }), 200).state

    const targetId = h.entries[0].entryId
    const jumped = jumpNavHistoryByEntryId(h, targetId, 90)
    expect(jumped.changed).toBe(true)
    expect(jumped.target?.tab).toBe('dashboard')
    expect(jumped.state.entries[2].scrollTop).toBe(90)

    // Jumping to current entryId is a no-op
    const same = jumpNavHistoryByEntryId(jumped.state, targetId, 90)
    expect(same.changed).toBe(false)

    // Payload guard
    expect(isBrowserNavPayload({ __dasfolioNav: true, sessionToken: 'tok', entryId: 2 }, 'tok')).toBe(true)
    expect(isBrowserNavPayload({ __dasfolioNav: true, sessionToken: 'other', entryId: 2 }, 'tok')).toBe(false)
    expect(isBrowserNavPayload(null, 'tok')).toBe(false)
  })

  it('produces clear Korean descriptions for tooltips', () => {
    expect(describeNavEntry(snap({ tab: 'people' }))).toBe('인물 · AI')
    expect(
      describeNavEntry(
        snap({ tab: 'timeline', filter: { person_id: 2 }, activePersonName: '울아부지' }),
      ),
    ).toBe('인물: 울아부지')
    expect(
      describeNavEntry(
        snap({ tab: 'timeline', filter: { album_id: 5 }, albumInnerView: 'folders' }),
        { albums: [{ id: 5, name: '가족여행', description: '', cover_media_id: null, effective_cover_id: null, item_count: 10, created_at: '', updated_at: '' }] },
      ),
    ).toBe('앨범: 가족여행 (폴더별)')
    expect(
      describeNavEntry(snap({ tab: 'timeline', filter: { year: 2025, month: 11 } })),
    ).toBe('2025년 11월')
    expect(
      describeNavEntry(snap({ tab: 'timeline', filter: { q: '바다 노을' }, semanticMode: true })),
    ).toBe('AI 검색: 바다 노을')
    // Storage root dir_path: '' is preserved and formatted cleanly
    const rootHistory = recordNavHistory(
      createNavHistory(snap({ tab: 'directories' })),
      snap({ tab: 'timeline', filter: { storage_id: 3, dir_path: '', stack_pairs: true } }),
      0,
    )
    expect(rootHistory.activeEntry.filter.dir_path).toBe('')
    expect(
      describeNavEntry(rootHistory.activeEntry, {
        storages: [
          {
            id: 3,
            name: 'BackupHDD1',
            volume_uuid: null,
            volume_name: null,
            root_rel_path: '',
            last_mount_path: '/Volumes/BackupHDD1',
            root_abs_path: '/Volumes/BackupHDD1',
            preview_cache_dir: null,
            thumb_location: 'local',
            exclude_patterns: [],
            status: 'online',
            auto_sync_enabled: 1,
            last_seen_at: null,
            last_synced_at: null,
            last_backup_at: null,
            item_count: 10,
            raw_count: 0,
            total_bytes: 0,
          },
        ],
      }),
    ).toBe('폴더: BackupHDD1 (루트)')
  })
})
