/**
 * Pure, React-Native-free helpers for Android first-launch app permission disclosure
 * (정보통신망법 제22조의2 및 방송통신위원회 스마트폰 앱 접근권한 안내서 준수).
 */

export const PERMISSION_NOTICE_STORAGE_KEY = 'dasfolio_android_permission_notice_v1'

export interface PermissionDisclosureItem {
  id: 'camera' | 'media'
  name: string
  purpose: string
  required: boolean
}

export const PERMISSION_NOTICE_ITEMS: readonly PermissionDisclosureItem[] = [
  {
    id: 'camera',
    name: '카메라',
    purpose: 'Mac Dasfolio 서버 연결용 초대 QR 코드 스캔',
    required: false,
  },
  {
    id: 'media',
    name: '사진 및 동영상',
    purpose: '보관함 사진 기기 저장 및 자동·선택 백업',
    required: false,
  },
] as const

export function shouldShowPermissionNotice(params: {
  platform: string
  acknowledged: boolean
}): boolean {
  return params.platform === 'android' && !params.acknowledged
}
