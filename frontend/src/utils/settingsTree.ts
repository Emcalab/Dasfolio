export type SettingsSectionId =
  | 'all'
  | 'das'
  | 'paths'
  | 'indexing'
  | 'auto-tags'
  | 'ai'
  | 'mobile'
  | 'public-share'
  | 'network'
  | 'diagnostics'

export type SettingsGroupId = 'storage' | 'organize' | 'connect' | 'system'

export interface SettingsTreeItem {
  id: Exclude<SettingsSectionId, 'all'>
  label: string
  description: string
  keywords: string[]
}

export interface SettingsTreeGroup {
  id: SettingsGroupId
  label: string
  items: SettingsTreeItem[]
}

export const SETTINGS_TREE_GROUPS: readonly SettingsTreeGroup[] = [
  {
    id: 'storage',
    label: '저장소 & 데이터',
    items: [
      {
        id: 'das',
        label: 'DAS 라이브러리',
        description: '외장 DAS 경로 등록·스캔·모바일 백업 기준 폴더',
        keywords: ['das', '저장소', '외장하드', '마운트', '스캔', '썸네일', '기준 폴더', '라이브러리'],
      },
      {
        id: 'paths',
        label: '저장 경로 · 백업',
        description: '읽기 전용 모드·3계층 캐시 경로·전체 DB 백업/복원',
        keywords: ['읽기 전용', '회전', '캐시', '프리뷰', 'db', '백업', '복원', '스냅샷', '3계층'],
      },
    ],
  },
  {
    id: 'organize',
    label: '정리 & 로컬 AI',
    items: [
      {
        id: 'indexing',
        label: '인덱싱 · 날짜 · GPS',
        description: '자동 확인 주기·워커 수·RAW+JPG 묶기·GPS 시간 보간',
        keywords: ['인덱싱', '워커', '배치', '저부하', 'raw', 'jpg', 'gps', '보간', '날짜', '제외'],
      },
      {
        id: 'auto-tags',
        label: '폴더 자동 태그',
        description: '상위 폴더명 기반 자동 태그 규칙 및 일괄 적용',
        keywords: ['태그', '규칙', '상속', '폴더명', '키워드', '자동 태그'],
      },
      {
        id: 'ai',
        label: '로컬 AI 모델 · 임계값',
        description: '얼굴 Re-ID·반려동물(고양이·강아지)·SigLIP 2·GeoCLIP 모델 설치 및 기준',
        keywords: ['ai', '얼굴', '인물', 're-id', 'reid', 'siglip', 'geoclip', '모델', '임계값', '유사도', '반려동물', '고양이', '강아지', '펫', 'pet', 'cat', 'dog', 'dinov2'],
      },
    ],
  },
  {
    id: 'connect',
    label: '연결 & 공유',
    items: [
      {
        id: 'mobile',
        label: '모바일 연결 · 권한',
        description: 'Tailscale 게이트웨이·암호문·커스텀 독립 보관함·QR 초대·기기 관리',
        keywords: ['모바일', '아이폰', '안드로이드', 'tailscale', 'qr', '초대', '커스텀', '권한', '독립 보관함', '기기', '암호문'],
      },
      {
        id: 'public-share',
        label: '외부 링크 공유',
        description: 'Cloudflare R2 + Worker(BYOC) 만료형 링크 공유 설정',
        keywords: ['공유', '링크', 'cloudflare', 'r2', 'worker', '만료', 'byoc', '외부'],
      },
    ],
  },
  {
    id: 'system',
    label: '시스템',
    items: [
      {
        id: 'network',
        label: '네트워크 · 앱 · Finder',
        description: '호스트·포트·앱 창 모드·인증·Finder 연동·외부 도구 상태',
        keywords: ['네트워크', '호스트', '포트', '창 모드', 'finder', '인증', '비밀번호', '토큰', 'exiftool', 'ffmpeg'],
      },
      {
        id: 'diagnostics',
        label: '시스템 자가진단',
        description: 'DB·WAL·스토리지 잠김·백그라운드 워커 진단 및 자동 복구',
        keywords: ['진단', '복구', '멈춤', 'self-diagnostic', 'wal', '헬스', '자가진단'],
      },
    ],
  },
] as const

export const ALL_SETTINGS_ITEMS: readonly SettingsTreeItem[] = SETTINGS_TREE_GROUPS.flatMap(
  (g) => g.items,
)

export function filterSettingsTree(query: string): SettingsTreeGroup[] {
  const q = query.trim().toLowerCase()
  if (!q) return SETTINGS_TREE_GROUPS.map((g) => ({ ...g, items: [...g.items] }))
  const result: SettingsTreeGroup[] = []
  for (const group of SETTINGS_TREE_GROUPS) {
    const groupHit = group.label.toLowerCase().includes(q)
    const matched = groupHit
      ? [...group.items]
      : group.items.filter(
          (item) =>
            item.label.toLowerCase().includes(q) ||
            item.description.toLowerCase().includes(q) ||
            item.keywords.some((kw) => kw.toLowerCase().includes(q)),
        )
    if (matched.length > 0) {
      result.push({ ...group, items: matched })
    }
  }
  return result
}

export function findSettingsItem(id: SettingsSectionId): SettingsTreeItem | null {
  if (id === 'all') return null
  return ALL_SETTINGS_ITEMS.find((item) => item.id === id) ?? null
}
