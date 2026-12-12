import { useEffect, useState } from 'react'
import { CheckCircle2, FolderOpen, RefreshCw } from 'lucide-react'
import { api, formatBytes } from '../api'
import type { AuditReport } from '../types'

interface Props {
  isLocalClient: boolean
  onNotify: (msg: string) => void
  onRefreshGlobal: () => void
}

export function AuditView({ isLocalClient, onNotify, onRefreshGlobal }: Props) {
  const [report, setReport] = useState<AuditReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [verifySha, setVerifySha] = useState(true)

  async function runAudit() {
    setLoading(true)
    try {
      const data = await api.getAudit(undefined, verifySha)
      setReport(data)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '인덱싱 검사 실패')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    runAudit()
  }, [])

  const s = report?.summary

  return (
    <div className="max-w-5xl mx-auto w-full px-7 py-6 pb-20 space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3 pb-3 border-b border-white/[0.07]">
        <div>
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[#F5F5F7]">
            인덱싱 검사
          </h1>
          <p className="text-xs text-[#98989D] mt-1">
            누락 파일, 고아 레코드, 실패 항목, 깨진 썸네일, SHA-256 중복 파일을 점검합니다.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <label className="inline-flex items-center gap-1.5 text-xs text-[#98989D] cursor-pointer">
            <input
              type="checkbox"
              checked={verifySha}
              onChange={(e) => setVerifySha(e.target.checked)}
              className="accent-[#0A84FF]"
            />
            SHA-256 정밀 검증
          </label>
          <button
            onClick={runAudit}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-50 text-white text-xs font-medium"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {loading ? '검사 중' : '다시 검사'}
          </button>
        </div>
      </header>

      {s && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-4">
              <div className="text-[11px] text-[#98989D]">정상 인덱싱</div>
              <div className="text-2xl font-semibold text-[#F5F5F7] mt-1 tabular-nums">
                {s.total_indexed.toLocaleString()}
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-4">
              <div className="text-[11px] text-[#98989D]">디스크 신규</div>
              <div className="text-2xl font-semibold text-[#F5F5F7] mt-1 tabular-nums">
                {s.unindexed_on_disk.toLocaleString()}
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-4">
              <div className="text-[11px] text-[#98989D]">고아 · 실패 · 썸네일 누락</div>
              <div className="text-2xl font-semibold text-[#F5F5F7] mt-1 tabular-nums">
                {(s.missing_orphans + s.failed_items + s.missing_thumbs).toLocaleString()}
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-4">
              <div className="text-[11px] text-[#98989D]">중복 그룹</div>
              <div className="text-2xl font-semibold text-[#F5F5F7] mt-1 tabular-nums">
                {s.duplicate_groups.toLocaleString()}
              </div>
              <div className="text-[11px] text-[#636366] mt-0.5 tabular-nums">
                추가 용량 {formatBytes(s.duplicate_extra_bytes)}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            {s.unindexed_on_disk > 0 && (
              <button
                onClick={async () => {
                  await api.startIndexer(undefined, 'incremental')
                  onNotify('미인덱싱 파일 증분 스캔을 시작했습니다.')
                }}
                className="px-3 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white text-xs font-medium"
              >
                신규 {s.unindexed_on_disk}건 인덱싱
              </button>
            )}
            {s.missing_orphans > 0 && (
              <button
                onClick={async () => {
                  const res = await api.purgeOrphans()
                  onNotify(`고아 레코드 ${res.purged}건을 DB에서 정리했습니다.`)
                  await runAudit()
                  onRefreshGlobal()
                }}
                className="px-3 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7] text-xs"
              >
                고아 레코드 {s.missing_orphans}건 정리
              </button>
            )}
            {s.failed_items > 0 && (
              <button
                onClick={async () => {
                  await api.retryFailed()
                  onNotify(`실패 항목 ${s.failed_items}건 재인덱싱을 시작했습니다.`)
                }}
                className="px-3 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7] text-xs"
              >
                실패 {s.failed_items}건 재시도
              </button>
            )}
            {s.missing_thumbs > 0 && (
              <button
                onClick={async () => {
                  const res = await api.rebuildMissingThumbs()
                  onNotify(`누락 썸네일 ${res.queued}건 재생성을 시작했습니다.`)
                }}
                className="px-3 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7] text-xs"
              >
                누락 썸네일 {s.missing_thumbs}건 재생성
              </button>
            )}
          </div>

          {s.missing_orphans === 0 &&
            s.failed_items === 0 &&
            s.missing_thumbs === 0 &&
            s.unindexed_on_disk === 0 &&
            s.duplicate_groups === 0 && (
              <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-5 flex items-center gap-3 text-xs text-[#E5E5EA]">
                <CheckCircle2 className="w-4 h-4 text-[#30D158] shrink-0" />
                모든 인덱스와 썸네일이 정상입니다.
              </div>
            )}

          {report.failed.length > 0 && (
            <section className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] overflow-hidden">
              <div className="px-4 py-3 border-b border-white/[0.06] text-xs font-semibold text-[#F5F5F7]">
                인덱싱 실패 항목 ({report.failed.length})
              </div>
              <div className="divide-y divide-white/[0.06] text-xs">
                {report.failed.map((f) => (
                  <div key={f.id} className="px-4 py-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[#E5E5EA] font-mono truncate">
                        {f.storage_name} / {f.rel_path}
                      </div>
                      <div className="text-[#FF453A] text-[11px]">{f.error}</div>
                    </div>
                    {isLocalClient && (
                      <button
                        onClick={() => api.revealInFinder({ media_id: f.id, mode: 'reveal' })}
                        className="px-2.5 py-1 rounded-md bg-white/[0.07] hover:bg-white/[0.12] text-[#E5E5EA] shrink-0 inline-flex items-center gap-1"
                      >
                        <FolderOpen className="w-3 h-3" />
                        Finder
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {report.duplicates.length > 0 && (
            <section className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] overflow-hidden">
              <div className="px-4 py-3 border-b border-white/[0.06] text-xs font-semibold text-[#F5F5F7]">
                중복 파일 ({report.duplicates.length}그룹 · Finder에서 직접 정리)
              </div>
              <div className="divide-y divide-white/[0.06] text-xs">
                {report.duplicates.map((grp) => (
                  <div key={grp.fast_hash} className="p-4 space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] text-[#636366] tabular-nums">
                      <span>동일 파일 {grp.count}개</span>
                      <span>개당 {formatBytes(grp.file_size)}</span>
                    </div>
                    {grp.items.map((it) => (
                      <div key={it.id} className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[#E5E5EA] truncate">
                          {it.storage_name} / {it.rel_path}
                        </span>
                        {isLocalClient && (
                          <button
                            onClick={() => api.revealInFinder({ media_id: it.id, mode: 'reveal' })}
                            className="px-2 py-1 rounded-md bg-white/[0.07] hover:bg-white/[0.12] text-[#E5E5EA] shrink-0 inline-flex items-center gap-1"
                          >
                            <FolderOpen className="w-3 h-3" />
                            Finder
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  )
}
