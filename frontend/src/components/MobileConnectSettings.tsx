import { useCallback, useEffect, useRef, useState } from 'react'
import QRCode from 'qrcode'
import {
  ArrowUpRight,
  Check,
  Copy,
  FolderOpen,
  KeyRound,
  Lock,
  QrCode,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react'
import { api } from '../api'
import type {
  MobileAdminStatus,
  MobileCustomRole,
  MobileDeviceBackupSummary,
  MobileDeviceItem,
  MobilePairingCreated,
  MobilePreset,
  StorageItem,
} from '../types'
import type { SettingsSectionId } from '../utils/settingsTree'
import { useConfirmDialog } from './ConfirmDialog'

interface Props {
  isLocalClient: boolean
  storagesProp?: StorageItem[]
  onNotify: (msg: string) => void
  onReloadSettings: () => void
  onNavigateSection?: (section: SettingsSectionId) => void
}

const PRESET_LABEL: Record<MobilePreset, string> = {
  owner: '소유자 (내 폰 · 전체 기능)',
  friend_curate: '지인 (열람 + 앨범·선별)',
  friend_readonly: '지인 (열람 전용)',
}

const SCOPE_BADGES: Array<{ scope: string; label: string }> = [
  { scope: 'library:read', label: '공유 열람' },
  { scope: 'curate:write', label: '앨범·선별 편집' },
  { scope: 'people:review', label: '인물 검토' },
  { scope: 'search:folders', label: '폴더 탐색' },
  { scope: 'upload:append', label: '사진 백업' },
  { scope: 'original:read', label: '원본 다운로드' },
  { scope: 'metadata:write', label: '원본 회전·수정' },
]

export function MobileConnectSettings({
  isLocalClient,
  storagesProp,
  onNotify,
  onReloadSettings,
  onNavigateSection,
}: Props) {
  const [status, setStatus] = useState<MobileAdminStatus | null>(null)
  const { confirmAction, dialog: confirmDialog } = useConfirmDialog()
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [originInput, setOriginInput] = useState('')
  const [portInput, setPortInput] = useState('8766')
  const [savingGateway, setSavingGateway] = useState(false)

  const [passphrase, setPassphrase] = useState('')
  const [passHint, setPassHint] = useState('')
  const [savingPass, setSavingPass] = useState(false)

  const [pairPreset, setPairPreset] = useState<string>('owner')
  const [pairLabel, setPairLabel] = useState('')
  const [allowMetadata, setAllowMetadata] = useState(false)
  const [allowOriginal, setAllowOriginal] = useState(false)
  const [creatingPair, setCreatingPair] = useState(false)
  const [activeInvite, setActiveInvite] = useState<MobilePairingCreated | null>(null)
  const [activeInviteRoleLabel, setActiveInviteRoleLabel] = useState<string | null>(null)
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  const [storages, setStorages] = useState<StorageItem[]>(storagesProp || [])
  const [roleName, setRoleName] = useState('')
  const [roleBasePreset, setRoleBasePreset] = useState<'friend_readonly' | 'friend_curate'>('friend_readonly')
  const [roleAllowBackup, setRoleAllowBackup] = useState(true)
  const [roleStorageId, setRoleStorageId] = useState<string>(
    storagesProp?.[0] ? String(storagesProp[0].id) : '',
  )
  const [roleSubdir, setRoleSubdir] = useState('')
  const [savingRole, setSavingRole] = useState(false)
  const [assigningRoleId, setAssigningRoleId] = useState<string | null>(null)

  const passphraseInputRef = useRef<HTMLInputElement | null>(null)
  const inviteSectionRef = useRef<HTMLDivElement | null>(null)
  const loadSeqRef = useRef(0)

  useEffect(() => {
    if (!storagesProp) return
    setStorages(storagesProp)
    setRoleStorageId((prev) =>
      storagesProp.some((s) => String(s.id) === prev)
        ? prev
        : storagesProp[0]
          ? String(storagesProp[0].id)
          : '',
    )
  }, [storagesProp])

  useEffect(() => {
    if (!activeInvite?.qr_payload) {
      setQrDataUrl(null)
      return
    }
    let cancelled = false
    QRCode.toDataURL(JSON.stringify(activeInvite.qr_payload), {
      width: 220,
      margin: 2,
      color: { dark: '#000000', light: '#FFFFFF' },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url)
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl(null)
      })
    return () => {
      cancelled = true
    }
  }, [activeInvite])

  const loadStatus = useCallback(async (syncInputs = false) => {
    if (!isLocalClient) return
    const reqSeq = ++loadSeqRef.current
    setLoading(true)
    try {
      const [data, stList] = await Promise.all([
        api.getMobileAdminStatus(),
        typeof api.listStorages === 'function'
          ? api.listStorages().catch(() => ({ storages: [] as StorageItem[] }))
          : Promise.resolve({ storages: [] as StorageItem[] }),
      ])
      if (reqSeq !== loadSeqRef.current) return
      setStatus(data)
      const list = stList?.storages || []
      setStorages(list)
      setRoleStorageId((prev) =>
        list.some((s) => String(s.id) === prev) ? prev : list[0] ? String(list[0].id) : '',
      )
      setLoadError(null)
      if (syncInputs) {
        setPortInput(String(data.mobile_port || 8766))
        setOriginInput(data.mobile_tailscale_origin || data.tailscale.recommended_origin || '')
      } else {
        setPortInput((prev) => prev || String(data.mobile_port || 8766))
        setOriginInput((prev) => prev || data.mobile_tailscale_origin || data.tailscale.recommended_origin || '')
      }
      if (data.passphrase_hint) {
        setPassHint((prev) => prev || data.passphrase_hint)
      }
    } catch (e) {
      if (reqSeq !== loadSeqRef.current) return
      const msg = e instanceof Error ? e.message : '상태를 불러올 수 없습니다.'
      setLoadError(msg)
    } finally {
      if (reqSeq === loadSeqRef.current) {
        setLoading(false)
      }
    }
  }, [isLocalClient])

  useEffect(() => {
    loadStatus(true)
  }, [loadStatus])

  // Auto-clear expired invite so 4s polling stops cleanly
  useEffect(() => {
    if (!activeInvite?.expires_at) return
    const msLeft = new Date(activeInvite.expires_at).getTime() - Date.now()
    if (msLeft <= 0) {
      setActiveInvite(null)
      return
    }
    const timer = window.setTimeout(() => {
      setActiveInvite(null)
    }, msLeft + 250)
    return () => window.clearTimeout(timer)
  }, [activeInvite])

  // Auto-refresh every 4s while there is an open invite or pending approval
  useEffect(() => {
    if (!isLocalClient) return
    const hasLivePairing =
      Boolean(activeInvite) ||
      Boolean(status?.pairings.some((p) => p.status === 'open' || p.status === 'pending_approval'))
    if (!hasLivePairing) return
    const timer = window.setInterval(() => {
      loadStatus(false)
    }, 4000)
    return () => window.clearInterval(timer)
  }, [isLocalClient, activeInvite, status?.pairings, loadStatus])

  if (!isLocalClient) {
    return null
  }

  async function copyText(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800)
    } catch {
      onNotify('클립보드 복사에 실패했습니다.')
    }
  }

  async function saveGateway(nextEnabled: boolean) {
    setSavingGateway(true)
    try {
      const port = Number(portInput) || 8766
      const res = await api.patchBootstrapSettings({
        mobile_enabled: nextEnabled,
        mobile_port: port,
        mobile_tailscale_origin: originInput.trim(),
      })
      onNotify(
        res.restart_required
          ? '모바일 게이트웨이 설정을 저장했습니다. 메뉴바에서 서버를 재시작하면 적용됩니다.'
          : '모바일 게이트웨이 설정을 저장했습니다.',
      )
      await loadStatus(true)
      onReloadSettings()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '모바일 게이트웨이 설정 실패')
    } finally {
      setSavingGateway(false)
    }
  }

  async function handleSavePassphrase() {
    if (passphrase.trim().length < 4) {
      onNotify('개인 비밀 암호문은 최소 4자 이상 입력해 주세요.')
      return
    }
    setSavingPass(true)
    try {
      await api.setMobilePassphrase(passphrase.trim(), passHint.trim())
      setPassphrase('')
      onNotify('전화 확인용 개인 비밀 암호문을 안전하게 저장했습니다.')
      await loadStatus()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '암호문 저장 실패')
    } finally {
      setSavingPass(false)
    }
  }

  const selectedRoleStorageId = storages.some((s) => String(s.id) === roleStorageId)
    ? roleStorageId
    : storages[0]
      ? String(storages[0].id)
      : ''

  async function handleCreateRole() {
    const cleanName = roleName.trim()
    if (!cleanName) {
      onNotify('권한 이름을 입력해 주세요.')
      return
    }
    const cleanSubdir = roleSubdir.trim() || `MobileBackup/${cleanName}`
    if (roleAllowBackup && !selectedRoleStorageId) {
      onNotify('백업 대상 DAS 저장소를 선택해 주세요.')
      return
    }
    setSavingRole(true)
    try {
      await api.createMobileCustomRole({
        name: cleanName,
        base_preset: roleBasePreset,
        allow_backup: roleAllowBackup,
        backup_storage_id: roleAllowBackup ? Number(selectedRoleStorageId) : null,
        backup_target_subdir: roleAllowBackup ? cleanSubdir : null,
      })
      setRoleName('')
      setRoleSubdir('')
      onNotify(`'${cleanName}' 커스텀 권한(독립 보관함)을 생성했습니다.`)
      await loadStatus()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '커스텀 권한 생성 실패')
    } finally {
      setSavingRole(false)
    }
  }

  async function handleDeleteRole(role: MobileCustomRole) {
    const ok = await confirmAction({
      title: '커스텀 권한 삭제',
      message: `'${role.name}' 권한을 삭제할까요? 연결된 기기는 열람 전용으로 전환되며, 기존 백업 폴더는 소유자 라이브러리에 합쳐지지 않고 안전하게 유지됩니다.`,
      confirmLabel: '삭제',
      destructive: true,
    })
    if (!ok) return
    try {
      await api.deleteMobileCustomRole(role.id)
      // Fail-safe least-privilege fallback: never escalate silently to 'owner'
      setPairPreset((prev) => (prev === `role:${role.id}` ? 'friend_readonly' : prev))
      setActiveInvite((prev) => (prev?.role_id === role.id ? null : prev))
      onNotify(`'${role.name}' 권한을 삭제했습니다.`)
      await loadStatus()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '권한 삭제 실패')
    }
  }

  function describeInvitePreset(rawPreset: string): string {
    if (rawPreset.startsWith('role:')) {
      const rid = rawPreset.slice(5)
      const matched = status?.custom_roles?.find((r) => r.id === rid)
      return matched ? `[독립 보관함] ${matched.name}` : '커스텀 독립 보관함'
    }
    return PRESET_LABEL[rawPreset as MobilePreset] || rawPreset
  }

  async function handleCreatePairing(overridePreset?: string, overrideLabel?: string) {
    const targetPreset = overridePreset ?? pairPreset
    const targetLabel = (overrideLabel ?? pairLabel).trim()
    setCreatingPair(true)
    try {
      const isCustomRole = targetPreset.startsWith('role:')
      const roleId = isCustomRole ? targetPreset.slice(5) : null
      const presetVal: MobilePreset = isCustomRole ? 'friend_readonly' : (targetPreset as MobilePreset)
      const extra_scopes = presetVal === 'owner' && !isCustomRole ? [
        ...(allowOriginal ? ['original:read'] : []),
        ...(allowMetadata ? ['metadata:write'] : []),
      ] : []
      const created = await api.createMobilePairing({
        preset: presetVal,
        role_id: roleId,
        extra_scopes,
        label: targetLabel,
        ttl_seconds: 120,
      })
      setPairPreset(targetPreset)
      setActiveInvite(created)
      setActiveInviteRoleLabel(describeInvitePreset(targetPreset))
      setAllowMetadata(false)
      setPairLabel('')
      onNotify(
        isCustomRole
          ? `'${describeInvitePreset(targetPreset)}' 전용 초대 QR·코드를 발급했습니다. (120초 유효)`
          : '120초 유효 1회용 페어링 코드를 발급했습니다.',
      )
      inviteSectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
      await loadStatus()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '페어링 코드 발급 실패')
    } finally {
      setCreatingPair(false)
    }
  }

  async function handleQuickInviteForRole(role: MobileCustomRole) {
    setPairPreset(`role:${role.id}`)
    setPairLabel((prev) => prev.trim() || `${role.name} 기기`)
    if (!status?.passphrase_configured) {
      onNotify('먼저 위의 전화 확인용 개인 비밀 암호문을 저장한 뒤 초대 QR을 발급해 주세요.')
      passphraseInputRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
      passphraseInputRef.current?.focus()
      return
    }
    await handleCreatePairing(`role:${role.id}`, `${role.name} 기기`)
  }

  async function handleAssignExistingDeviceToRole(role: MobileCustomRole, deviceId: string) {
    if (!deviceId || assigningRoleId !== null) return
    setAssigningRoleId(role.id)
    try {
      await api.updateMobileDevice(deviceId, { role_id: role.id })
      const dev = activeDevices.find((d) => d.id === deviceId)
      onNotify(`'${dev?.display_name || '선택한 기기'}'에 '${role.name}' 독립 보관함 권한을 배정했습니다.`)
      await loadStatus()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '기기 권한 배정 실패')
    } finally {
      setAssigningRoleId(null)
    }
  }

  async function handleApprove(pairId: string) {
    try {
      const res = await api.approveMobilePairing(pairId)
      onNotify(`'${res.display_name}' 기기를 승인했습니다.`)
      setActiveInvite((prev) => (prev?.pair_id === pairId ? null : prev))
      await loadStatus()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '기기 승인 실패')
    }
  }

  async function handleReject(pairId: string) {
    try {
      await api.rejectMobilePairing(pairId)
      onNotify('페어링 요청을 거절했습니다.')
      setActiveInvite((prev) => (prev?.pair_id === pairId ? null : prev))
      await loadStatus()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '페어링 거절 실패')
    }
  }

  async function handlePresetChange(deviceId: string, rawValue: string) {
    if (assigningRoleId !== null) return
    setAssigningRoleId(deviceId)
    try {
      if (rawValue.startsWith('role:')) {
        await api.updateMobileDevice(deviceId, { role_id: rawValue.slice(5) })
      } else {
        await api.updateMobileDevice(deviceId, { preset: rawValue as MobilePreset, role_id: '' })
      }
      onNotify('기기 권한을 변경했습니다.')
      await loadStatus()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '권한 변경 실패')
    } finally {
      setAssigningRoleId(null)
    }
  }

  async function handleToggleOwnerScope(
    dev: MobileDeviceItem,
    scope: 'original:read' | 'metadata:write',
  ) {
    if (assigningRoleId !== null || dev.preset !== 'owner' || dev.role_id) return
    const hasScope = dev.scopes.includes(scope)
    const label = scope === 'original:read' ? '원본 다운로드' : '원본 회전 · 촬영일/장소 수정'
    setAssigningRoleId(dev.id)
    try {
      await api.updateMobileDevice(dev.id, {
        toggle_scope: scope,
        toggle_enabled: !hasScope,
      })
      onNotify(`'${dev.display_name}'의 '${label}' 권한을 ${hasScope ? '해제' : '허용'}했습니다.`)
      await loadStatus()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '기기 세부 권한 변경 실패')
      await loadStatus()
    } finally {
      setAssigningRoleId(null)
    }
  }

  function resolveDeviceBackupSummary(dev: MobileDeviceItem): MobileDeviceBackupSummary {
    if (dev.backup_summary) return dev.backup_summary
    const fallbackBases = storages
      .filter((s) => Boolean(s.mobile_backup_base_rel_path))
      .map((s) => ({
        storage_id: s.id,
        storage_name: s.name,
        base_rel_path: s.mobile_backup_base_rel_path as string,
        status: s.status,
      }))
    if (dev.role_id) {
      const role = status?.custom_roles?.find((r) => r.id === dev.role_id)
      const allowBackup = dev.role_allow_backup ?? Boolean(role?.allow_backup)
      if (allowBackup) {
        const sid = dev.role_backup_storage_id ?? role?.backup_storage_id ?? null
        const subdir = dev.role_backup_subdir ?? role?.backup_target_subdir ?? null
        const stName = storages.find((s) => s.id === sid)?.name ?? null
        return {
          mode: 'isolated_role',
          configured: Boolean(sid !== null && subdir),
          storage_id: sid,
          storage_name: stName,
          target_subdir: subdir,
          device_uploaded_count: 0,
          folder_uploaded_count: 0,
          last_backup_at: null,
          available_base_storages: [],
        }
      }
      return {
        mode: 'disabled',
        configured: false,
        storage_id: null,
        storage_name: null,
        target_subdir: null,
        device_uploaded_count: 0,
        folder_uploaded_count: 0,
        last_backup_at: null,
        available_base_storages: [],
      }
    }
    if (dev.preset === 'owner') {
      return {
        mode: 'owner_shared',
        configured: false,
        storage_id: null,
        storage_name: null,
        target_subdir: null,
        device_uploaded_count: 0,
        folder_uploaded_count: 0,
        last_backup_at: null,
        available_base_storages: fallbackBases,
      }
    }
    return {
      mode: 'disabled',
      configured: false,
      storage_id: null,
      storage_name: null,
      target_subdir: null,
      device_uploaded_count: 0,
      folder_uploaded_count: 0,
      last_backup_at: null,
      available_base_storages: [],
    }
  }

  async function handleRevoke(deviceId: string, name: string) {
    const ok = await confirmAction({
      title: '기기 연결 해제',
      message: `'${name}' 기기의 연결을 즉시 해제하고 토큰을 폐기할까요?`,
      confirmLabel: '연결 해제',
      destructive: true,
    })
    if (!ok) return
    try {
      await api.revokeMobileDevice(deviceId)
      onNotify(`'${name}' 기기 연결을 즉시 차단했습니다.`)
      await loadStatus()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '기기 해제 실패')
    }
  }

  const pendingApprovals = (status?.pairings || []).filter((p) => p.status === 'pending_approval')
  const activeDevices = (status?.devices || []).filter((d) => !d.revoked_at)

  return (
    <section className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-5 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Smartphone className="w-4 h-4 text-[#0A84FF]" />
          <div>
            <h2 className="text-sm font-semibold text-[#F5F5F7]">
              모바일 앱 원격 연결 (Tailscale · 3요소 보안)
            </h2>
            <p className="text-[11px] text-[#8E8E93] mt-0.5">
              공유기 포트포워딩 없이 전용 포트({status?.mobile_port ?? 8766})와 Tailscale 사설망으로만 연결합니다.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => loadStatus(true)}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.11] text-[11px] text-[#D1D1D6] transition"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          새로고침
        </button>
      </div>

      {loadError && (
        <div className="rounded-lg border border-[#FF9F0A]/40 bg-[#FF9F0A]/[0.08] px-3.5 py-2.5 text-xs text-[#FFD60A] space-y-1">
          <div className="font-semibold">
            모바일 관리 API에 연결할 수 없습니다 ({loadError})
          </div>
          <p className="text-[11px] text-[#FFE599]/90">
            실행 중인 Dasfolio 서버가 이전 버전일 수 있습니다. Mac 메뉴바의 Dasfolio 아이콘에서 서버를 재시작(또는 앱을 종료 후 다시 실행)한 뒤 새로고침해 주세요.
          </p>
        </div>
      )}

      {/* 1. Gateway Toggle & Tailscale Serve */}
      <div className="rounded-lg border border-white/[0.07] bg-[#111113]/80 p-3.5 space-y-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full ${
                status?.mobile_enabled ? 'bg-[#30D158]' : 'bg-[#636366]'
              }`}
            />
            <span className="font-medium text-[#F5F5F7]">
              전용 모바일 게이트웨이 ({status?.mobile_host ?? '127.0.0.1'}:{status?.mobile_port ?? 8766})
            </span>
            <span className="text-[11px] text-[#8E8E93]">
              {status?.mobile_enabled ? '활성화됨' : '비활성 (기본값)'}
            </span>
          </div>
          <button
            type="button"
            disabled={savingGateway || !status}
            onClick={() => saveGateway(!status?.mobile_enabled)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition ${
              status?.mobile_enabled
                ? 'bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7]'
                : 'bg-[#0A84FF] hover:bg-[#0071E3] text-white'
            }`}
          >
            {status?.mobile_enabled ? '모바일 게이트웨이 끄기' : '모바일 게이트웨이 켜기'}
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          <label className="space-y-1">
            <span className="text-[11px] text-[#8E8E93]">모바일 전용 포트 (로컬 전용)</span>
            <input
              type="number"
              value={portInput}
              onChange={(e) => setPortInput(e.target.value)}
              className="w-full rounded-lg bg-[#1C1C1E] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7] tabular-nums"
            />
          </label>
          <label className="space-y-1 md:col-span-2">
            <span className="text-[11px] text-[#8E8E93]">Tailscale HTTPS 주소 (`*.ts.net`)</span>
            <div className="flex gap-2">
              <input
                type="text"
                value={originInput}
                onChange={(e) => setOriginInput(e.target.value)}
                placeholder="https://my-mac.tailnet.ts.net"
                className="flex-1 rounded-lg bg-[#1C1C1E] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
              />
              <button
                type="button"
                disabled={savingGateway || !status}
                onClick={() => saveGateway(Boolean(status?.mobile_enabled))}
                className="px-3 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7] shrink-0"
              >
                주소 저장
              </button>
            </div>
          </label>
        </div>

        {status?.tailscale && (
          <div className="pt-2 border-t border-white/[0.06] space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span className="text-[#AEAEB2]">
                Tailscale 상태:{' '}
                <strong className={status.tailscale.connected ? 'text-[#30D158]' : 'text-[#FF9F0A]'}>
                  {status.tailscale.connected
                    ? `연결됨 (${status.tailscale.dns_name || 'tailnet'})`
                    : status.tailscale.installed
                      ? '설치됨 (로그인/연결 필요)'
                      : '미설치'}
                </strong>
              </span>
              <span className="text-[#8E8E93]">공개 Funnel 금지 · 사설 Tailnet/Node Sharing 전용</span>
            </div>
            <div className="flex items-center gap-2 rounded-lg bg-black/40 border border-white/[0.07] px-2.5 py-1.5 font-mono text-[11px] text-[#D1D1D6]">
              <code className="flex-1 truncate">{status.tailscale.serve_command}</code>
              <button
                type="button"
                onClick={() => copyText('ts_cmd', status.tailscale.serve_command)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-white/[0.07] hover:bg-white/[0.13] text-[#F5F5F7] shrink-0"
              >
                {copiedKey === 'ts_cmd' ? <Check className="w-3 h-3 text-[#30D158]" /> : <Copy className="w-3 h-3" />}
                복사
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 2. Personal Out-of-Band Passphrase */}
      <div className="rounded-lg border border-white/[0.07] bg-[#111113]/80 p-3.5 space-y-2.5 text-xs">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-medium text-[#F5F5F7]">
            <KeyRound className="w-3.5 h-3.5 text-[#FF9F0A]" />
            <span>전화 확인용 개인 비밀 암호문 (필수 2차 인증)</span>
          </div>
          <span
            className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
              status?.passphrase_configured
                ? 'bg-[#30D158]/15 text-[#30D158]'
                : 'bg-[#FF9F0A]/15 text-[#FF9F0A]'
            }`}
          >
            {status?.passphrase_configured ? '설정 완료' : '미설정 (초대 불가)'}
          </span>
        </div>
        <p className="text-[11px] text-[#8E8E93]">
          새 기기를 연결할 때 일회용 코드 외에 소유자에게 직접 전화해서 물어봐야만 알 수 있는 암호문을 함께 검증합니다.
        </p>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
          <input
            ref={passphraseInputRef}
            type="password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder={status?.passphrase_configured ? '새 개인 암호문으로 변경…' : '개인 비밀 암호문 (4자 이상)'}
            className="rounded-lg bg-[#1C1C1E] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
          />
          <input
            type="text"
            value={passHint}
            onChange={(e) => setPassHint(e.target.value)}
            placeholder="질문 힌트 (예: 우리 강아지 이름 · 답 적지 마세요)"
            className="rounded-lg bg-[#1C1C1E] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
          />
          <button
            type="button"
            disabled={savingPass || passphrase.trim().length < 4}
            onClick={handleSavePassphrase}
            className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-40 text-white font-medium transition"
          >
            <Lock className="w-3.5 h-3.5" />
            {savingPass ? '저장 중…' : status?.passphrase_configured ? '암호문 변경' : '암호문 저장'}
          </button>
        </div>
      </div>

      {/* 3. Pending Approvals (6-digit SAS verification) */}
      {pendingApprovals.length > 0 && (
        <div className="rounded-lg border border-[#FF9F0A]/40 bg-[#FF9F0A]/[0.08] p-3.5 space-y-3 text-xs">
          <div className="flex items-center gap-2 text-[#FFD60A] font-semibold">
            <ShieldAlert className="w-4 h-4" />
            <span>승인 대기 중인 새 기기 ({pendingApprovals.length}) — 전화로 6자리 번호를 대조하세요</span>
          </div>
          <div className="space-y-2">
            {pendingApprovals.map((p) => (
              <div
                key={p.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-[#111113]/90 border border-white/[0.09] p-3"
              >
                <div className="space-y-0.5">
                  <div className="font-medium text-[#F5F5F7]">
                    {p.device_name || p.label || '새 모바일 기기'}{' '}
                    <span className="text-[11px] text-[#8E8E93]">({p.platform || 'unknown'})</span>
                  </div>
                  <div className="text-[11px] text-[#AEAEB2]">
                    권한: {PRESET_LABEL[p.preset]}
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <div className="px-3 py-1 rounded-lg bg-[#0A84FF]/15 border border-[#0A84FF]/40 font-mono text-base font-bold tracking-widest text-[#64D2FF] tabular-nums">
                    {p.sas_code}
                  </div>
                  <button
                    type="button"
                    onClick={() => handleApprove(p.id)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[#30D158] hover:bg-[#28B84C] text-black font-semibold transition"
                  >
                    <Check className="w-3.5 h-3.5" />
                    승인
                  </button>
                  <button
                    type="button"
                    onClick={() => handleReject(p.id)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/[0.08] hover:bg-red-500/20 text-[#D1D1D6] hover:text-red-300 transition"
                  >
                    <X className="w-3.5 h-3.5" />
                    거절
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 3.5. Custom Isolated Backup Roles */}
      <div className="rounded-lg border border-white/[0.07] bg-[#111113]/80 p-3.5 space-y-3 text-xs">
        <div>
          <div className="font-medium text-[#F5F5F7]">커스텀 개인 백업 권한 (독립 보관함)</div>
          <p className="text-[11px] text-[#8E8E93] mt-0.5">
            가족·지인별 독립 보관함을 만들면 백업 사진·앨범·인물 Re-ID가 소유자 라이브러리와 완전히 격리됩니다.
          </p>
        </div>

        {(status?.custom_roles?.length ?? 0) > 0 && (
          <div className="space-y-2">
            {(status?.custom_roles || []).map((role) => {
              const stName = storages.find((s) => s.id === role.backup_storage_id)?.name
              const assignedDevices = activeDevices.filter((d) => d.role_id === role.id)
              const assignableDevices = activeDevices.filter((d) => d.role_id !== role.id)
              return (
                <div
                  key={role.id}
                  className="rounded-lg border border-white/[0.08] bg-[#1C1C1E]/85 p-3 space-y-2.5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-0.5 min-w-0">
                      <div className="font-medium text-[#F5F5F7]">
                        {role.name}{' '}
                        <span className="text-[11px] text-[#64D2FF] font-normal">
                          ({role.base_preset === 'friend_curate' ? '공유 편집' : '공유 열람'} · 기기 {role.device_count}대)
                        </span>
                      </div>
                      <div className="text-[11px] text-[#8E8E93] truncate">
                        {role.allow_backup
                          ? `개인 백업 폴더: ${stName ? `${stName} / ` : ''}${role.backup_target_subdir}`
                          : '개인 백업 비활성화'}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={creatingPair}
                        onClick={() => void handleQuickInviteForRole(role)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#0A84FF]/20 hover:bg-[#0A84FF]/30 border border-[#0A84FF]/40 text-[#64D2FF] text-[11px] font-medium transition disabled:opacity-45"
                      >
                        <QrCode className="w-3 h-3" />
                        이 권한으로 QR 초대
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteRole(role)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-red-500/15 hover:bg-red-500/25 text-red-300 text-[11px] transition"
                      >
                        <Trash2 className="w-3 h-3" />
                        삭제
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/[0.06]">
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span className="text-[#8E8E93]">배정된 기기:</span>
                      {assignedDevices.length === 0 ? (
                        <span className="text-[#636366]">아직 없음 (위 ‘QR 초대’로 새 기기 연결 또는 기존 기기 배정)</span>
                      ) : (
                        assignedDevices.map((d) => (
                          <span
                            key={d.id}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#30D158]/15 border border-[#30D158]/30 text-[#30D158]"
                          >
                            <Smartphone className="w-2.5 h-2.5" />
                            {d.display_name}
                          </span>
                        ))
                      )}
                    </div>
                    {assignableDevices.length > 0 && (
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-[#AEAEB2]">
                        <UserPlus className="w-3 h-3 text-[#64D2FF]" />
                        <select
                          aria-label={`${role.name} 권한에 기존 기기 배정`}
                          value=""
                          disabled={assigningRoleId !== null}
                          onChange={(e) => void handleAssignExistingDeviceToRole(role, e.target.value)}
                          className="rounded-md bg-[#111113] border border-white/[0.1] px-2 py-1 text-[11px] text-[#F5F5F7]"
                        >
                          <option value="">기존 기기에 바로 배정…</option>
                          {assignableDevices.map((d) => (
                            <option key={d.id} value={d.id}>
                              {d.display_name} ({d.platform})
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-2 pt-1">
          <input
            type="text"
            value={roleName}
            onChange={(e) => {
              const v = e.target.value
              setRoleName(v)
              if (!roleSubdir || roleSubdir.startsWith('MobileBackup/')) {
                setRoleSubdir(v.trim() ? `MobileBackup/${v.trim()}` : '')
              }
            }}
            placeholder="권한 이름 (예: 엄마, 아내, 동생)"
            className="rounded-lg bg-[#1C1C1E] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
          />
          <select
            value={roleBasePreset}
            onChange={(e) => setRoleBasePreset(e.target.value as 'friend_readonly' | 'friend_curate')}
            className="rounded-lg bg-[#1C1C1E] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
          >
            <option value="friend_readonly">공유 라이브러리: 열람 전용</option>
            <option value="friend_curate">공유 라이브러리: 열람 + 앨범·선별</option>
          </select>
        </div>

        <label className="inline-flex items-center gap-2 text-[11px] text-[#AEAEB2] cursor-pointer">
          <input
            type="checkbox"
            checked={roleAllowBackup}
            onChange={(e) => setRoleAllowBackup(e.target.checked)}
            className="accent-[#0A84FF]"
          />
          독립 개인 백업 폴더 허용 (소유자 인덱싱·Re-ID와 완전 격리)
        </label>

        {roleAllowBackup && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            <select
              value={selectedRoleStorageId}
              onChange={(e) => setRoleStorageId(e.target.value)}
              className="rounded-lg bg-[#1C1C1E] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
            >
              {storages.length === 0 && <option value="">등록된 DAS 저장소 없음</option>}
              {storages.map((st) => (
                <option key={st.id} value={String(st.id)}>
                  {st.name} ({st.status === 'online' ? '온라인' : '오프라인'})
                </option>
              ))}
            </select>
            <input
              type="text"
              value={roleSubdir}
              onChange={(e) => setRoleSubdir(e.target.value)}
              placeholder="대상 폴더 (예: MobileBackup/엄마)"
              className="rounded-lg bg-[#1C1C1E] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
            />
          </div>
        )}

        <div>
          <button
            type="button"
            disabled={savingRole || !roleName.trim() || (roleAllowBackup && !selectedRoleStorageId)}
            onClick={handleCreateRole}
            className="px-3 py-1.5 rounded-lg bg-[#30D158]/20 hover:bg-[#30D158]/30 border border-[#30D158]/40 disabled:opacity-40 text-[#30D158] font-medium transition"
          >
            {savingRole ? '생성 중…' : '+ 커스텀 권한 추가'}
          </button>
        </div>
      </div>

      {/* 4. Create One-Time Pairing Invite */}
      <div
        ref={inviteSectionRef}
        className="rounded-lg border border-white/[0.07] bg-[#111113]/80 p-3.5 space-y-3 text-xs"
      >
        <div className="font-medium text-[#F5F5F7]">새 기기 초대 발급 (120초 만료 · 1회용)</div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
          <select
            value={pairPreset}
            onChange={(e) => setPairPreset(e.target.value)}
            className="rounded-lg bg-[#1C1C1E] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
          >
            <option value="owner">{PRESET_LABEL.owner}</option>
            <option value="friend_curate">{PRESET_LABEL.friend_curate}</option>
            <option value="friend_readonly">{PRESET_LABEL.friend_readonly}</option>
            {(status?.custom_roles || []).map((role) => (
              <option key={role.id} value={`role:${role.id}`}>
                [독립 보관함] {role.name}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={pairLabel}
            onChange={(e) => setPairLabel(e.target.value)}
            placeholder="기기 별칭 (예: 내 iPhone, 가족 iPad)"
            className="rounded-lg bg-[#1C1C1E] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
          />
          <button
            type="button"
            disabled={creatingPair || !status?.passphrase_configured}
            onClick={() => void handleCreatePairing()}
            className="px-3 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-40 text-white font-medium transition"
          >
            {creatingPair ? '발급 중…' : '일회용 초대 코드 발급'}
          </button>
        </div>

        {status && !status.passphrase_configured && (
          <p className="text-[11px] text-[#FF9F0A]">
            먼저 위의 &lsquo;전화 확인용 개인 비밀 암호문&rsquo;을 저장해야 일회용 초대 코드를 발급할 수 있습니다.
          </p>
        )}

        {pairPreset === 'owner' && (
          <label className="inline-flex items-center gap-2 text-[11px] text-[#AEAEB2] cursor-pointer">
            <input
              type="checkbox"
              checked={allowOriginal}
              onChange={(e) => setAllowOriginal(e.target.checked)}
              className="accent-[#0A84FF]"
            />
            원본 RAW/JPG 다운로드 권한(`original:read`) 함께 허용
          </label>
        )}

        {pairPreset === 'owner' && (
          <label className="flex items-center gap-2 text-[11px] text-[#AEAEB2] cursor-pointer">
            <input type="checkbox" checked={allowMetadata} onChange={(e) => setAllowMetadata(e.target.checked)} />
            JPEG 원본의 촬영일·장소명 수정 허용 (변경 전 파일 백업)
          </label>
        )}

        {activeInvite && (
          <div className="rounded-lg border border-[#0A84FF]/35 bg-[#0A84FF]/[0.07] p-3.5 space-y-3">
            {activeInviteRoleLabel && (
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#0A84FF]/20 border border-[#0A84FF]/40 text-[11px] text-[#64D2FF] font-medium">
                <QrCode className="w-3 h-3" />
                발급된 권한: {activeInviteRoleLabel}
              </div>
            )}
            <div className="flex flex-col sm:flex-row items-center gap-4">
              {qrDataUrl && (
                <div className="rounded-xl bg-white p-2 shadow-md shrink-0">
                  <img
                    src={qrDataUrl}
                    alt="모바일 초대 QR 코드"
                    className="w-40 h-40 block"
                  />
                </div>
              )}
              <div className="flex-1 space-y-2.5 w-full">
                <div>
                  <div className="text-[11px] text-[#8E8E93]">전화 전달용 일회용 코드 (120초 유효)</div>
                  <div className="font-mono text-lg font-bold tracking-[0.2em] text-[#F5F5F7] mt-0.5 tabular-nums">
                    {activeInvite.code}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => copyText('pair_code', activeInvite.code)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7]"
                  >
                    {copiedKey === 'pair_code' ? <Check className="w-3.5 h-3.5 text-[#30D158]" /> : <Copy className="w-3.5 h-3.5" />}
                    코드 복사
                  </button>
                  <button
                    type="button"
                    onClick={() => copyText('pair_json', JSON.stringify(activeInvite.qr_payload))}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7]"
                  >
                    {copiedKey === 'pair_json' ? <Check className="w-3.5 h-3.5 text-[#30D158]" /> : <Copy className="w-3.5 h-3.5" />}
                    전체 초대 페이로드 복사
                  </button>
                </div>
                <div className="text-[11px] text-[#AEAEB2]">
                  모바일 앱에서 <strong>QR 스캔</strong>으로 위 코드를 찍고 개인 비밀 암호문을 입력하면 위 <strong>승인 대기</strong> 영역에 6자리 확인 번호가 나타납니다.
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 5. Connected Devices */}
      <div className="space-y-2 text-xs">
        <div className="flex items-center justify-between">
          <span className="font-medium text-[#F5F5F7] inline-flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-[#30D158]" />
            연결된 모바일 기기 ({activeDevices.length})
          </span>
          <span className="text-[11px] text-[#636366] tabular-nums">
            카탈로그 에포크 #{status?.catalog_epoch ?? 1} · 활성 스트림 {status?.active_mobile_reads ?? 0}
          </span>
        </div>

        {activeDevices.length === 0 ? (
          <div className="rounded-lg border border-dashed border-white/[0.08] p-4 text-center text-[11px] text-[#636366]">
            아직 승인된 모바일 기기가 없습니다.
          </div>
        ) : (
          <div className="space-y-2.5">
            {activeDevices.map((dev) => {
              const bsum = resolveDeviceBackupSummary(dev)
              const isOwnerDevice = dev.preset === 'owner' && !dev.role_id
              const capabilityLabels = SCOPE_BADGES.filter((b) => dev.scopes.includes(b.scope))
              return (
                <div
                  key={dev.id}
                  className="rounded-lg border border-white/[0.08] bg-[#111113]/80 overflow-hidden"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                    <div className="space-y-0.5 min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5 font-medium text-[#F5F5F7]">
                        <span className="truncate">{dev.display_name}</span>
                        <span className="text-[11px] text-[#8E8E93] font-normal">
                          ({dev.platform}
                          {dev.app_version ? ` · v${dev.app_version}` : ''})
                        </span>
                      </div>
                      <div className="text-[11px] text-[#636366] tabular-nums">
                        마지막 접속: {dev.last_seen_at ? new Date(dev.last_seen_at).toLocaleString('ko-KR') : '-'}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <select
                        aria-label={`${dev.display_name} 권한 선택`}
                        value={dev.role_id ? `role:${dev.role_id}` : dev.preset}
                        disabled={assigningRoleId !== null}
                        onChange={(e) => void handlePresetChange(dev.id, e.target.value)}
                        className="rounded-md bg-[#1C1C1E] border border-white/[0.09] px-2 py-1 text-[11px] text-[#F5F5F7] disabled:opacity-45"
                      >
                        <option value="owner">소유자</option>
                        <option value="friend_curate">지인 (편집)</option>
                        <option value="friend_readonly">지인 (열람)</option>
                        {(status?.custom_roles || []).map((role) => (
                          <option key={role.id} value={`role:${role.id}`}>
                            [독립] {role.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => handleRevoke(dev.id, dev.display_name)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-red-500/15 hover:bg-red-500/25 text-red-300 text-[11px] transition"
                      >
                        <Trash2 className="w-3 h-3" />
                        연결 해제
                      </button>
                    </div>
                  </div>

                  {/* Per-device mobile settings & backup summary */}
                  <div className="border-t border-white/[0.06] bg-[#16161A]/85 px-3 py-2.5 space-y-2 text-[11px]">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <FolderOpen className="w-3.5 h-3.5 text-[#64D2FF] shrink-0" />
                          <span className="text-[#98989D]">모바일 백업:</span>
                          {bsum.mode === 'owner_shared' && (
                            <span className="px-1.5 py-0.5 rounded bg-[#0A84FF]/15 border border-[#0A84FF]/30 text-[10px] text-[#64D2FF]">
                              공유 라이브러리 통합
                            </span>
                          )}
                          {bsum.mode === 'isolated_role' && (
                            <span className="px-1.5 py-0.5 rounded bg-[#30D158]/15 border border-[#30D158]/30 text-[10px] text-[#30D158]">
                              독립 보관함 · 완전 격리
                            </span>
                          )}
                          {bsum.mode === 'disabled' && (
                            <span className="px-1.5 py-0.5 rounded bg-white/[0.06] text-[10px] text-[#8E8E93]">
                              백업 비활성화 (공유 전용)
                            </span>
                          )}
                        </div>

                        {bsum.mode === 'owner_shared' && bsum.target_subdir && (
                          <div className="pl-5 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-[#E5E5EA] break-all">
                                {bsum.storage_name ? `${bsum.storage_name} / ` : ''}
                                {bsum.target_subdir}
                              </span>
                              {bsum.destination_status === 'base_changed' && (
                                <span className="px-1.5 py-0.5 rounded bg-[#FF9F0A]/15 border border-[#FF9F0A]/30 text-[10px] text-[#FFD60A]">
                                  이전 백업 기록 · 기준 폴더 변경됨
                                </span>
                              )}
                              {bsum.destination_status === 'offline' && (
                                <span className="px-1.5 py-0.5 rounded bg-white/[0.08] text-[10px] text-[#AEAEB2]">
                                  저장소 오프라인
                                </span>
                              )}
                              {bsum.destination_status === 'storage_removed' && (
                                <span className="px-1.5 py-0.5 rounded bg-red-500/15 text-[10px] text-red-300">
                                  저장소 등록 해제됨
                                </span>
                              )}
                            </div>
                            <div className="text-[#8E8E93] tabular-nums">
                              이 기기 {bsum.device_uploaded_count.toLocaleString()}건
                              {bsum.folder_uploaded_count > bsum.device_uploaded_count
                                ? ` · 폴더 누적 ${bsum.folder_uploaded_count.toLocaleString()}건`
                                : ''}
                              {bsum.last_backup_at
                                ? ` · 최근 백업 ${new Date(bsum.last_backup_at).toLocaleString('ko-KR')}`
                                : bsum.folder_last_backup_at
                                  ? ` · 폴더 최근 백업 ${new Date(bsum.folder_last_backup_at).toLocaleString('ko-KR')}`
                                  : ''}
                            </div>
                          </div>
                        )}

                        {bsum.mode === 'owner_shared' && !bsum.target_subdir && (() => {
                          const onlineBases = bsum.available_base_storages.filter((s) => s.status === 'online')
                          const offlineBases = bsum.available_base_storages.filter((s) => s.status !== 'online')
                          return (
                            <div className="pl-5 text-[#8E8E93] space-y-0.5">
                              {onlineBases.length > 0 ? (
                                <div>
                                  아직 백업 기록 없음 · 모바일 앱 선택 가능 기준 폴더:{' '}
                                  <span className="font-mono text-[#D1D1D6]">
                                    {onlineBases
                                      .map((s) => `${s.storage_name} / ${s.base_rel_path}`)
                                      .join(', ')}
                                  </span>
                                </div>
                              ) : offlineBases.length > 0 ? (
                                <div>
                                  기준 폴더 저장소가 현재 오프라인입니다:{' '}
                                  <span className="font-mono text-[#AEAEB2]">
                                    {offlineBases
                                      .map((s) => `${s.storage_name} / ${s.base_rel_path} (오프라인)`)
                                      .join(', ')}
                                  </span>
                                </div>
                              ) : (
                                <div>
                                  백업 기준 폴더가 미지정 상태입니다. DAS 라이브러리에서 기준 폴더를 먼저 선택해 주세요.
                                </div>
                              )}
                            </div>
                          )
                        })()}

                        {bsum.mode === 'isolated_role' && (
                          <div className="pl-5 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-[#E5E5EA] break-all">
                                {dev.role_name ? `[${dev.role_name}] ` : ''}
                                {bsum.storage_name ? `${bsum.storage_name} / ` : ''}
                                {bsum.target_subdir || '미지정'}
                              </span>
                              {bsum.destination_status === 'offline' && (
                                <span className="px-1.5 py-0.5 rounded bg-white/[0.08] text-[10px] text-[#AEAEB2]">
                                  저장소 오프라인
                                </span>
                              )}
                              {bsum.destination_status === 'storage_removed' && (
                                <span className="px-1.5 py-0.5 rounded bg-red-500/15 text-[10px] text-red-300">
                                  저장소 등록 해제됨
                                </span>
                              )}
                            </div>
                            <div className="text-[#8E8E93] tabular-nums">
                              {bsum.stats_unavailable ? (
                                <span className="text-[#FFD60A]">
                                  개인 보관함 통계를 일시적으로 읽을 수 없습니다 (잠시 후 새로고침)
                                </span>
                              ) : bsum.folder_uploaded_count > 0 ? (
                                <>
                                  개인 보관함 {bsum.folder_uploaded_count.toLocaleString()}건
                                  {bsum.device_uploaded_count !== bsum.folder_uploaded_count
                                    ? ` (이 기기 ${bsum.device_uploaded_count.toLocaleString()}건)`
                                    : ''}
                                  {bsum.last_backup_at
                                    ? ` · 이 기기 최근 백업 ${new Date(bsum.last_backup_at).toLocaleString('ko-KR')}`
                                    : bsum.folder_last_backup_at
                                      ? ` · 보관함 최근 백업 ${new Date(bsum.folder_last_backup_at).toLocaleString('ko-KR')}`
                                      : ''}
                                </>
                              ) : (
                                '아직 백업된 사진 없음 · 업로드 시 모바일 ‘내 보관함’ 사진·앨범으로 격리 저장'
                              )}
                            </div>
                          </div>
                        )}
                      </div>

                      {bsum.mode === 'owner_shared' && onNavigateSection && (
                        <button
                          type="button"
                          onClick={() => onNavigateSection('das')}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.12] text-[#D1D1D6] shrink-0 transition"
                        >
                          기준 폴더 설정
                          <ArrowUpRight className="w-3 h-3" />
                        </button>
                      )}
                    </div>

                    {/* Applied capability chips */}
                    {capabilityLabels.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-white/[0.05]">
                        <span className="text-[#8E8E93]">허용 기능:</span>
                        {capabilityLabels.map((item) => (
                          <span
                            key={item.scope}
                            className="px-1.5 py-0.5 rounded bg-white/[0.05] border border-white/[0.07] text-[10px] text-[#D1D1D6]"
                          >
                            {item.label}
                          </span>
                        ))}
                      </div>
                    )}

                    {/* Owner-only inline toggles for optional high-privilege scopes */}
                    {isOwnerDevice && (
                      <div className="flex flex-wrap items-center gap-4 pt-1 border-t border-white/[0.05] text-[#AEAEB2]">
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            aria-label={`${dev.display_name} 원본 다운로드 허용`}
                            checked={dev.scopes.includes('original:read')}
                            disabled={assigningRoleId !== null}
                            onChange={() => void handleToggleOwnerScope(dev, 'original:read')}
                            className="accent-[#0A84FF]"
                          />
                          원본 RAW/JPG 다운로드
                        </label>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            aria-label={`${dev.display_name} 원본 회전 및 메타데이터 수정 허용`}
                            checked={dev.scopes.includes('metadata:write')}
                            disabled={assigningRoleId !== null}
                            onChange={() => void handleToggleOwnerScope(dev, 'metadata:write')}
                            className="accent-[#0A84FF]"
                          />
                          원본 회전 · 촬영일/장소 수정
                        </label>
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
      {confirmDialog}
    </section>
  )
}
