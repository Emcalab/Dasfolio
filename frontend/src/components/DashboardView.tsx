import { useEffect, useRef, useState } from 'react'
import {
  ArrowUpRight,
  Film,
  FolderOpen,
  HardDrive,
  Heart,
  RefreshCw,
} from 'lucide-react'
import { api, formatBytes, formatDuration } from '../api'
import type {
  DashboardPayload,
  IndexerStatus,
  MediaFilter,
  NavTab,
  StorageItem,
} from '../types'

interface Props {
  storages: StorageItem[]
  indexerStatus: IndexerStatus
  isLocalClient: boolean
  onNavigateTab: (tab: NavTab) => void
  onJumpWithFilter: (filter: MediaFilter, targetTab?: NavTab) => void
  onOpenDetail: (mediaId: number, featuredIds: number[]) => void
  onNotify: (msg: string) => void
}

function MinimalRing({
  percent,
  stroke,
  label,
  detail,
}: {
  percent: number
  stroke: string
  label: string
  detail: string
}) {
  const clamped = Math.max(0, Math.min(100, percent))
  const r = 30
  const c = 2 * Math.PI * r
  const offset = c - (clamped / 100) * c

  return (
    <div className="flex flex-col items-center text-center gap-2.5 py-2">
      <div className="relative w-[72px] h-[72px] flex items-center justify-center">
        <svg className="w-[72px] h-[72px] -rotate-90" viewBox="0 0 72 72">
          <circle
            cx="36"
            cy="36"
            r={r}
            fill="none"
            stroke="rgba(255,255,255,0.08)"
            strokeWidth="5"
          />
          <circle
            cx="36"
            cy="36"
            r={r}
            fill="none"
            stroke={stroke}
            strokeWidth="5"
            strokeLinecap="round"
            strokeDasharray={c}
            strokeDashoffset={offset}
            className="transition-all duration-700"
          />
        </svg>
        <span className="absolute text-[13px] font-semibold text-[#F5F5F7] tabular-nums">
          {clamped.toFixed(0)}%
        </span>
      </div>
      <div>
        <div className="text-xs font-medium text-[#F5F5F7]">{label}</div>
        <div className="text-[11px] text-[#636366] mt-0.5 tabular-nums">{detail}</div>
      </div>
    </div>
  )
}

export function DashboardView({
  storages,
  indexerStatus,
  isLocalClient,
  onNavigateTab,
  onJumpWithFilter,
  onOpenDetail,
  onNotify,
}: Props) {
  const [data, setData] = useState<DashboardPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [hoveredSlice, setHoveredSlice] = useState<string | null>(null)
  const hasDataRef = useRef(false)
  const inFlightRef = useRef(false)

  async function loadDashboard(silent = false) {
    if (inFlightRef.current) return
    inFlightRef.current = true
    if (!silent && !hasDataRef.current) setLoading(true)
    try {
      const res = await api.getDashboard()
      hasDataRef.current = true
      setData(res)
    } catch {
      // ignore
    } finally {
      inFlightRef.current = false
      if (!silent) setLoading(false)
    }
  }

  useEffect(() => {
    // Immediate fetch on mount; brief debounce on subsequent prop updates to avoid boot storms
    if (!hasDataRef.current) {
      void loadDashboard(false)
      return
    }
    const t = window.setTimeout(() => {
      void loadDashboard(true)
    }, 250)
    return () => window.clearTimeout(t)
  }, [indexerStatus.state, indexerStatus.total_library_items, storages.length])

  // Live refresh dashboard every 4s while indexing so app window and web browser stay in sync
  useEffect(() => {
    if (indexerStatus.state !== 'running') return
    const timer = window.setInterval(() => {
      loadDashboard(true)
    }, 4000)
    return () => window.clearInterval(timer)
  }, [indexerStatus.state])

  const ov = data?.overview
  const rates = data?.rates
  const total = ov?.total_items ?? 0
  const onlineCount = storages.filter((s) => s.status === 'online').length

  // Refined Studio Palette: Photo (Silver White), RAW (macOS System Blue), Video (Titanium Gray)
  const donutSegments = [
    {
      key: 'photo',
      label: '사진 (JPG · HEIC · PNG)',
      count: ov?.photo_count ?? 0,
      bytes: ov?.photo_bytes ?? 0,
      color: '#E5E5EA',
      dot: 'bg-[#E5E5EA]',
    },
    {
      key: 'raw',
      label: '카메라 RAW',
      count: ov?.raw_count ?? 0,
      bytes: ov?.raw_bytes ?? 0,
      color: '#0A84FF',
      dot: 'bg-[#0A84FF]',
    },
    {
      key: 'video',
      label: '동영상 (MP4 · MOV)',
      count: ov?.video_count ?? 0,
      bytes: ov?.video_bytes ?? 0,
      color: '#636366',
      dot: 'bg-[#636366]',
    },
  ]

  const donutR = 52
  const donutC = 2 * Math.PI * donutR
  let cumulativeFrac = 0
  const arcs = donutSegments.map((seg) => {
    const frac = total > 0 ? seg.count / total : 0
    const len = frac * donutC
    const dashOffset = -cumulativeFrac * donutC
    cumulativeFrac += frac
    return { ...seg, frac, len, dashOffset }
  })

  const maxYearTotal = Math.max(1, ...(data?.by_year.map((y) => y.total) ?? [1]))
  const maxPlaceCount = Math.max(1, ...(data?.top_places.map((p) => p.count) ?? [1]))
  const maxCameraCount = Math.max(1, ...(data?.top_cameras.map((c) => c.count) ?? [1]))
  const topLenses = data?.top_lenses ?? []
  const maxLensCount = Math.max(1, ...(topLenses.map((l) => l.count) ?? [1]))
  const featuredIds = (data?.featured ?? []).map((f) => f.id)

  const formatPlaceLabel = (country: string, admin1?: string | null, admin2?: string | null) => {
    const parts = [country, admin1, admin2].filter((v): v is string => Boolean(v && v.trim()))
    return parts.filter((v, idx) => idx === 0 || v !== parts[idx - 1]).join(' · ')
  }

  return (
    <div className="max-w-[1360px] mx-auto w-full px-7 py-6 pb-20 space-y-6">
      {/* Quiet macOS Page Header */}
      <header className="flex flex-wrap items-end justify-between gap-4 pb-2 border-b border-white/[0.07]">
        <div>
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[#F5F5F7]">
            라이브러리 개요
          </h1>
          <p className="text-xs text-[#98989D] mt-1 tabular-nums">
            연결된 DAS {onlineCount}/{storages.length} · 총 {total.toLocaleString()}항목 ·{' '}
            {formatBytes(ov?.total_bytes ?? 0)}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => onNavigateTab('timeline')}
            className="px-3 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white text-xs font-medium transition"
          >
            전체 사진 보기
          </button>
          <button
            onClick={() => onNavigateTab('raw')}
            className="px-3 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-[#F5F5F7] text-xs font-medium transition"
          >
            RAW 보관함
          </button>
          <button
            onClick={async () => {
              await loadDashboard()
              onNotify('개요 데이터를 새로고침했습니다.')
            }}
            className="p-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.11] text-[#98989D] hover:text-[#F5F5F7] transition"
            title="새로고침"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </header>

      {/* Empty Library Onboarding */}
      {storages.length === 0 && (
        <section className="rounded-xl border border-white/[0.08] bg-[#1C1C20] px-6 py-10 text-center space-y-3">
          <HardDrive className="w-7 h-7 text-[#98989D] mx-auto stroke-[1.5]" />
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-[#F5F5F7]">연결된 DAS 경로가 없습니다</h2>
            <p className="text-xs text-[#98989D] max-w-md mx-auto leading-relaxed">
              설정에서 사진·RAW·동영상이 저장된 최상단 폴더를 추가하면 메타데이터, 장소, 연도별 통계가 자동으로 구성됩니다.
            </p>
          </div>
          <button
            onClick={() => onNavigateTab('settings')}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white text-xs font-medium transition"
          >
            설정에서 경로 연결
          </button>
        </section>
      )}

      {/* Featured Photos First (Apple Photos Magazine Strip) */}
      {data && data.featured.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-[13px] font-semibold text-[#F5F5F7]">대표 사진</h2>
            <button
              onClick={() => onNavigateTab('timeline')}
              className="text-xs text-[#0A84FF] hover:underline inline-flex items-center gap-0.5"
            >
              모두 보기
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 auto-rows-[156px] gap-1.5">
            {data.featured.map((item, idx) => {
              const isHero = idx === 0 && data.featured.length >= 3
              return (
                <div
                  key={item.id}
                  onClick={() => onOpenDetail(item.id, featuredIds)}
                  className={`group relative overflow-hidden rounded-[6px] bg-[#1C1C20] cursor-pointer ${
                    isHero ? 'col-span-2 row-span-2' : 'col-span-1 row-span-1'
                  }`}
                >
                  <img
                    src={isHero && item.is_online ? item.preview_url : item.thumb_url}
                    alt={item.filename}
                    loading="lazy"
                    className="w-full h-full object-cover group-hover:scale-[1.03] transition duration-500 ease-out"
                  />

                  {/* Subtle top-right glass badge */}
                  <div className="absolute top-2 right-2 flex items-center gap-1">
                    {item.media_type === 'video' && (
                      <span className="px-1.5 py-0.5 rounded bg-black/55 backdrop-blur-md text-[10px] font-medium text-white/95 inline-flex items-center gap-1">
                        <Film className="w-2.5 h-2.5" />
                        {formatDuration(item.duration_sec)}
                      </span>
                    )}
                    {item.pair_group_id && (
                      <span className="px-1.5 py-0.5 rounded bg-black/55 backdrop-blur-md text-[10px] font-medium text-white/90">
                        RAW+JPG
                      </span>
                    )}
                    {item.media_type === 'raw' && !item.pair_group_id && (
                      <span className="px-1.5 py-0.5 rounded bg-black/55 backdrop-blur-md text-[10px] font-medium text-white/90">
                        {item.ext.replace('.', '').toUpperCase()}
                      </span>
                    )}
                  </div>

                  {/* Quiet hover overlay */}
                  <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/25 to-transparent p-2.5 pt-8 opacity-0 group-hover:opacity-100 transition duration-200 flex items-end justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-white truncate">
                        {item.place_admin2 || item.place_admin1 || item.filename}
                      </div>
                      <div className="text-[10px] text-white/70 mt-0.5 tabular-nums">
                        {item.captured_at ? item.captured_at.slice(0, 10) : ''}
                      </div>
                    </div>
                    {isLocalClient && item.is_online && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          api
                            .revealInFinder({ media_id: item.id, mode: 'reveal' })
                            .then(() => onNotify('Finder에서 파일을 열었습니다.'))
                            .catch((err) => onNotify(err.message))
                        }}
                        className="p-1.5 rounded-md bg-black/60 hover:bg-black/85 text-white transition shrink-0"
                        title="Finder에서 보기"
                      >
                        <FolderOpen className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  {/* Minimal persistent favorite heart */}
                  {item.favorite === 1 && (
                    <Heart className="w-3.5 h-3.5 fill-white text-white drop-shadow absolute bottom-2 left-2 group-hover:opacity-0 transition" />
                  )}
                </div>
              )
            })}
          </div>
        </section>
      )}

      {/* Quiet 4-Column KPI Strip */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <button
          onClick={() => onNavigateTab('timeline')}
          className="text-left rounded-xl border border-white/[0.07] bg-[#1B1B1F] hover:bg-[#202025] p-4 transition"
        >
          <div className="text-[11px] font-medium text-[#98989D]">전체 미디어</div>
          <div className="mt-1.5 text-[24px] font-semibold tracking-tight text-[#F5F5F7] tabular-nums">
            {total.toLocaleString()}
          </div>
          <div className="mt-1 text-[11px] text-[#636366] tabular-nums">
            원본 총 {formatBytes(ov?.total_bytes ?? 0)}
          </div>
        </button>

        <button
          onClick={() => onNavigateTab('raw')}
          className="text-left rounded-xl border border-white/[0.07] bg-[#1B1B1F] hover:bg-[#202025] p-4 transition"
        >
          <div className="text-[11px] font-medium text-[#98989D]">카메라 RAW</div>
          <div className="mt-1.5 text-[24px] font-semibold tracking-tight text-[#F5F5F7] tabular-nums">
            {(ov?.raw_count ?? 0).toLocaleString()}
            <span className="text-xs font-normal text-[#0A84FF] ml-1.5">
              {(rates?.raw_ratio ?? 0).toFixed(1)}%
            </span>
          </div>
          <div className="mt-1 text-[11px] text-[#636366] tabular-nums">
            {formatBytes(ov?.raw_bytes ?? 0)} · 쌍 {(ov?.raw_paired_count ?? 0).toLocaleString()}
          </div>
        </button>

        <button
          onClick={() => onNavigateTab('explore')}
          className="text-left rounded-xl border border-white/[0.07] bg-[#1B1B1F] hover:bg-[#202025] p-4 transition"
        >
          <div className="text-[11px] font-medium text-[#98989D]">장소 태깅</div>
          <div className="mt-1.5 text-[24px] font-semibold tracking-tight text-[#F5F5F7] tabular-nums">
            {(ov?.place_tagged ?? 0).toLocaleString()}
            <span className="text-xs font-normal text-[#98989D] ml-1.5">
              {(rates?.place_rate ?? 0).toFixed(0)}%
            </span>
          </div>
          <div className="mt-1 text-[11px] text-[#636366] tabular-nums">
            EXIF {(ov?.gps_exif_count ?? 0).toLocaleString()} · 시간{' '}
            {(ov?.gps_inferred_count ?? 0).toLocaleString()}
            {(ov?.gps_folder_count ?? 0) > 0 && (
              <> · 폴더 {(ov?.gps_folder_count ?? 0).toLocaleString()}</>
            )}
            {(ov?.gps_ai_estimated_count ?? 0) > 0 && (
              <> · AI {(ov?.gps_ai_estimated_count ?? 0).toLocaleString()}</>
            )}
          </div>
        </button>

        <button
          onClick={() => onJumpWithFilter({ favorite: true, stack_pairs: true }, 'timeline')}
          className="text-left rounded-xl border border-white/[0.07] bg-[#1B1B1F] hover:bg-[#202025] p-4 transition"
        >
          <div className="text-[11px] font-medium text-[#98989D]">분류 · 선별</div>
          <div className="mt-1.5 text-[24px] font-semibold tracking-tight text-[#F5F5F7] tabular-nums">
            {(ov?.curated_count ?? 0).toLocaleString()}
            <span className="text-xs font-normal text-[#98989D] ml-1.5">
              {(rates?.curated_rate ?? 0).toFixed(0)}%
            </span>
          </div>
          <div className="mt-1 text-[11px] text-[#636366] tabular-nums">
            즐겨찾기 {ov?.favorite_count ?? 0} · Pick {ov?.pick_count ?? 0} · 앨범{' '}
            {ov?.album_count ?? 0}
          </div>
        </button>
      </section>

      {/* Row 1: Category Ratio + Classification Rates */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Format Ratio Donut */}
        <div className="lg:col-span-6 rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-5 flex flex-col justify-between gap-4">
          <div className="flex items-center justify-between">
            <h2 className="text-[13px] font-semibold text-[#F5F5F7]">카테고리 · 포맷 비율</h2>
            <span className="text-[11px] text-[#636366] tabular-nums">
              {formatBytes(ov?.total_bytes ?? 0)}
            </span>
          </div>

          <div className="flex flex-col sm:flex-row items-center gap-6">
            <div className="relative w-32 h-32 shrink-0 flex items-center justify-center">
              <svg viewBox="0 0 132 132" className="w-32 h-32 -rotate-90">
                <circle
                  cx="66"
                  cy="66"
                  r={donutR}
                  fill="none"
                  stroke="rgba(255,255,255,0.06)"
                  strokeWidth="12"
                />
                {arcs.map((arc) =>
                  arc.count > 0 ? (
                    <circle
                      key={arc.key}
                      cx="66"
                      cy="66"
                      r={donutR}
                      fill="none"
                      stroke={arc.color}
                      strokeWidth={hoveredSlice === arc.key ? '15' : '12'}
                      strokeDasharray={`${arc.len} ${donutC}`}
                      strokeDashoffset={arc.dashOffset}
                      className="cursor-pointer transition-all duration-200"
                      onMouseEnter={() => setHoveredSlice(arc.key)}
                      onMouseLeave={() => setHoveredSlice(null)}
                      onClick={() =>
                        onJumpWithFilter(
                          {
                            media_type: arc.key as 'photo' | 'raw' | 'video',
                            stack_pairs: arc.key !== 'raw',
                          },
                          arc.key === 'raw' ? 'raw' : 'timeline',
                        )
                      }
                    />
                  ) : null,
                )}
              </svg>
              <div className="absolute text-center pointer-events-none">
                <div className="text-base font-semibold text-[#F5F5F7] tabular-nums">
                  {hoveredSlice
                    ? `${(
                        (arcs.find((a) => a.key === hoveredSlice)?.frac ?? 0) * 100
                      ).toFixed(1)}%`
                    : total.toLocaleString()}
                </div>
                <div className="text-[10px] text-[#636366]">
                  {hoveredSlice ? hoveredSlice.toUpperCase() : '전체'}
                </div>
              </div>
            </div>

            <div className="flex-1 w-full divide-y divide-white/[0.06]">
              {arcs.map((arc) => (
                <button
                  key={arc.key}
                  onMouseEnter={() => setHoveredSlice(arc.key)}
                  onMouseLeave={() => setHoveredSlice(null)}
                  onClick={() =>
                    onJumpWithFilter(
                      {
                        media_type: arc.key as 'photo' | 'raw' | 'video',
                        stack_pairs: arc.key !== 'raw',
                      },
                      arc.key === 'raw' ? 'raw' : 'timeline',
                    )
                  }
                  className="w-full py-2.5 px-1.5 hover:bg-white/[0.03] flex items-center justify-between text-xs transition"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <span className={`w-2 h-2 rounded-full shrink-0 ${arc.dot}`} />
                    <span className="text-[#F5F5F7] truncate">{arc.label}</span>
                  </span>
                  <span className="flex items-center gap-3 shrink-0 tabular-nums">
                    <span className="font-medium text-[#F5F5F7]">{arc.count.toLocaleString()}</span>
                    <span className="text-[#98989D] w-10 text-right">
                      {(arc.frac * 100).toFixed(1)}%
                    </span>
                    <span className="text-[11px] text-[#636366] hidden sm:inline w-16 text-right">
                      {formatBytes(arc.bytes)}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </div>

          {data && data.by_raw_ext.length > 0 && (
            <div className="pt-3 border-t border-white/[0.06] flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="text-[#636366] mr-1">RAW 세부</span>
              {data.by_raw_ext.map((e) => (
                <button
                  key={e.ext}
                  onClick={() => onJumpWithFilter({ media_type: 'raw', raw_ext: e.ext }, 'raw')}
                  className="px-2 py-0.5 rounded bg-white/[0.06] hover:bg-white/[0.11] text-[#E5E5EA] tabular-nums transition"
                >
                  {e.ext.replace('.', '').toUpperCase()} {e.count.toLocaleString()}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Archive Completion & Classification Rings */}
        <div className="lg:col-span-6 rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-5 flex flex-col justify-between gap-4">
          <div className="flex items-center justify-between">
            <h2 className="text-[13px] font-semibold text-[#F5F5F7]">분류율 · 정리 완성도</h2>
            <button
              onClick={() => onNavigateTab('audit')}
              className="text-xs text-[#0A84FF] hover:underline"
            >
              무결성 검사
            </button>
          </div>

          <div className="grid grid-cols-3 divide-x divide-white/[0.06]">
            <MinimalRing
              percent={rates?.indexed_rate ?? 0}
              stroke="#30D158"
              label="인덱싱 완료"
              detail={`${(ov?.indexed_ok ?? 0).toLocaleString()} / ${total.toLocaleString()}`}
            />
            <MinimalRing
              percent={rates?.place_rate ?? 0}
              stroke="#0A84FF"
              label="장소 태깅"
              detail={`${(ov?.place_tagged ?? 0).toLocaleString()}건`}
            />
            <MinimalRing
              percent={rates?.curated_rate ?? 0}
              stroke="#E5E5EA"
              label="사용자 분류"
              detail={`${(ov?.curated_count ?? 0).toLocaleString()}건`}
            />
          </div>

          <div className="grid grid-cols-4 gap-2 pt-3 border-t border-white/[0.06] text-center text-xs">
            <button
              onClick={() => onJumpWithFilter({ favorite: true, stack_pairs: true }, 'timeline')}
              className="rounded-lg bg-white/[0.04] hover:bg-white/[0.08] py-2 transition"
            >
              <div className="text-[#F5F5F7] font-semibold tabular-nums">
                {ov?.favorite_count ?? 0}
              </div>
              <div className="text-[10px] text-[#636366] mt-0.5">즐겨찾기</div>
            </button>
            <button
              onClick={() => onJumpWithFilter({ min_rating: 1, stack_pairs: true }, 'timeline')}
              className="rounded-lg bg-white/[0.04] hover:bg-white/[0.08] py-2 transition"
            >
              <div className="text-[#F5F5F7] font-semibold tabular-nums">{ov?.rated_count ?? 0}</div>
              <div className="text-[10px] text-[#636366] mt-0.5">별점</div>
            </button>
            <button
              onClick={() => onJumpWithFilter({ pick_flag: 'pick', stack_pairs: true }, 'timeline')}
              className="rounded-lg bg-white/[0.04] hover:bg-white/[0.08] py-2 transition"
            >
              <div className="text-[#F5F5F7] font-semibold tabular-nums">{ov?.pick_count ?? 0}</div>
              <div className="text-[10px] text-[#636366] mt-0.5">Pick</div>
            </button>
            <button
              onClick={() => onNavigateTab('albums')}
              className="rounded-lg bg-white/[0.04] hover:bg-white/[0.08] py-2 transition"
            >
              <div className="text-[#F5F5F7] font-semibold tabular-nums">
                {(ov?.album_count ?? 0) + (ov?.smart_category_count ?? 0)}
              </div>
              <div className="text-[10px] text-[#636366] mt-0.5">앨범</div>
            </button>
          </div>
        </div>
      </section>

      {/* Row 2: Yearly Stacked Bar Chart */}
      <section className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[13px] font-semibold text-[#F5F5F7]">연도별 아카이브</h2>
          <div className="flex items-center gap-3.5 text-[11px] text-[#98989D]">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-[#E5E5EA]" /> 사진
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-[#0A84FF]" /> RAW
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-[#636366]" /> 동영상
            </span>
          </div>
        </div>

        {!data || data.by_year.length === 0 ? (
          <div className="h-36 flex items-center justify-center text-xs text-[#636366]">
            연도별 통계가 아직 없습니다.
          </div>
        ) : (
          <div className="h-44 flex items-end gap-3 pt-5 px-2 overflow-x-auto border-b border-white/[0.06] pb-3">
            {data.by_year.map((y) => {
              const barPct = Math.max(8, (y.total / maxYearTotal) * 100)
              const photoPct = y.total > 0 ? (y.photo_count / y.total) * 100 : 0
              const rawPct = y.total > 0 ? (y.raw_count / y.total) * 100 : 0
              const vidPct = y.total > 0 ? (y.video_count / y.total) * 100 : 0

              return (
                <button
                  key={y.year}
                  onClick={() => onJumpWithFilter({ year: y.year, stack_pairs: true }, 'timeline')}
                  className="group flex-1 min-w-[40px] max-w-[84px] h-full flex flex-col items-center justify-end gap-1.5"
                  title={`${y.year}년: 총 ${y.total.toLocaleString()}건 · ${formatBytes(y.total_bytes)}`}
                >
                  <span className="text-[10px] text-[#636366] group-hover:text-[#F5F5F7] tabular-nums transition">
                    {y.total.toLocaleString()}
                  </span>
                  <div
                    className="w-full max-w-[34px] rounded-t-[4px] overflow-hidden flex flex-col-reverse bg-white/[0.05] group-hover:brightness-110 transition-all"
                    style={{ height: `${barPct}%` }}
                  >
                    {photoPct > 0 && (
                      <div style={{ height: `${photoPct}%` }} className="w-full bg-[#E5E5EA]/90" />
                    )}
                    {rawPct > 0 && (
                      <div style={{ height: `${rawPct}%` }} className="w-full bg-[#0A84FF]" />
                    )}
                    {vidPct > 0 && (
                      <div style={{ height: `${vidPct}%` }} className="w-full bg-[#636366]" />
                    )}
                  </div>
                  <span className="text-[11px] font-medium text-[#98989D] group-hover:text-white tabular-nums">
                    {y.year}
                  </span>
                </button>
              )
            })}
          </div>
        )}
      </section>

      {/* Row 3: Places, Cameras & Lenses */}
      <section className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-5 space-y-3.5">
          <div className="flex items-center justify-between">
            <h2 className="text-[13px] font-semibold text-[#F5F5F7]">주요 장소 (나라 · 시/구)</h2>
            <button
              onClick={() => onNavigateTab('explore')}
              className="text-xs text-[#98989D] hover:text-[#F5F5F7]"
            >
              전체
            </button>
          </div>
          {!data || data.top_places.length === 0 ? (
            <div className="text-xs text-[#636366] py-5 text-center">장소 정보가 없습니다.</div>
          ) : (
            <div className="space-y-2.5">
              {data.top_places.map((p) => {
                const w = Math.max(5, (p.count / maxPlaceCount) * 100)
                const label = formatPlaceLabel(p.country, p.admin1, p.admin2)
                return (
                  <button
                    key={`${p.country}-${p.admin1 || ''}-${p.admin2 || ''}`}
                    onClick={() =>
                      onJumpWithFilter(
                        {
                          place_country: p.country,
                          place_admin1: p.admin1 || undefined,
                          place_admin2: p.admin2 || undefined,
                          stack_pairs: true,
                        },
                        'timeline',
                      )
                    }
                    className="w-full group text-left space-y-1"
                  >
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-[#E5E5EA] group-hover:text-white truncate" title={label}>
                        {label}
                      </span>
                      <span className="text-[#636366] tabular-nums ml-2 shrink-0">
                        {p.count.toLocaleString()}
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full bg-white/[0.06] overflow-hidden">
                      <div
                        className="h-full rounded-full bg-[#0A84FF]/80 group-hover:bg-[#0A84FF] transition-all"
                        style={{ width: `${w}%` }}
                      />
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-5 space-y-3.5">
          <div className="flex items-center justify-between">
            <h2 className="text-[13px] font-semibold text-[#F5F5F7]">주요 카메라</h2>
            <button
              onClick={() => onNavigateTab('explore')}
              className="text-xs text-[#98989D] hover:text-[#F5F5F7]"
            >
              전체
            </button>
          </div>
          {!data || data.top_cameras.length === 0 ? (
            <div className="text-xs text-[#636366] py-5 text-center">카메라 정보가 없습니다.</div>
          ) : (
            <div className="space-y-2.5">
              {data.top_cameras.map((c) => {
                const w = Math.max(5, (c.count / maxCameraCount) * 100)
                return (
                  <button
                    key={c.camera_model}
                    onClick={() =>
                      onJumpWithFilter(
                        { camera_model: c.camera_model, stack_pairs: true },
                        'timeline',
                      )
                    }
                    className="w-full group text-left space-y-1"
                  >
                    <div className="flex items-center justify-between text-xs">
                      <span
                        className="text-[#E5E5EA] group-hover:text-white truncate"
                        title={c.camera_model}
                      >
                        {c.camera_model}
                      </span>
                      <span className="text-[#636366] tabular-nums ml-2 shrink-0">
                        {c.count.toLocaleString()}
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full bg-white/[0.06] overflow-hidden">
                      <div
                        className="h-full rounded-full bg-[#E5E5EA]/70 group-hover:bg-[#F5F5F7] transition-all"
                        style={{ width: `${w}%` }}
                      />
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-5 space-y-3.5">
          <div className="flex items-center justify-between">
            <h2 className="text-[13px] font-semibold text-[#F5F5F7]">주요 렌즈</h2>
            <button
              onClick={() => onNavigateTab('explore')}
              className="text-xs text-[#98989D] hover:text-[#F5F5F7]"
            >
              전체
            </button>
          </div>
          {topLenses.length === 0 ? (
            <div className="text-xs text-[#636366] py-5 text-center">렌즈 정보가 없습니다.</div>
          ) : (
            <div className="space-y-2.5">
              {topLenses.map((l) => {
                const w = Math.max(5, (l.count / maxLensCount) * 100)
                return (
                  <button
                    key={l.lens_model}
                    onClick={() =>
                      onJumpWithFilter(
                        { lens_model: l.lens_model, stack_pairs: true },
                        'timeline',
                      )
                    }
                    className="w-full group text-left space-y-1"
                  >
                    <div className="flex items-center justify-between text-xs">
                      <span
                        className="text-[#E5E5EA] group-hover:text-white truncate"
                        title={l.lens_model}
                      >
                        {l.lens_model}
                      </span>
                      <span className="text-[#636366] tabular-nums ml-2 shrink-0">
                        {l.count.toLocaleString()}
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full bg-white/[0.06] overflow-hidden">
                      <div
                        className="h-full rounded-full bg-[#BF5AF2]/80 group-hover:bg-[#BF5AF2] transition-all"
                        style={{ width: `${w}%` }}
                      />
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </section>

      {data && data.top_user_tags.length > 0 && (
        <section className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-4 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-semibold text-[#98989D] mr-1.5">주요 태그</span>
          {data.top_user_tags.map((t) => (
            <button
              key={t.id}
              onClick={() =>
                onJumpWithFilter({ tag_ids: [t.id], stack_pairs: true }, 'timeline')
              }
              className="px-2.5 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.11] text-[#E5E5EA] text-xs transition"
            >
              #{t.name} <span className="text-[#636366] ml-0.5">{t.count}</span>
            </button>
          ))}
        </section>
      )}
    </div>
  )
}
