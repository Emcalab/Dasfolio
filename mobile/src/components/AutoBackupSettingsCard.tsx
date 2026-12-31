import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native'
import {
  AlertTriangle,
  Check,
  CloudCheck,
  Folder,
  FolderPlus,
  FolderSync,
  HardDrive,
  RefreshCw,
  X,
} from 'lucide-react-native'
import * as MediaLibrary from 'expo-media-library/legacy'
import {
  formatBytes,
  type MobileBackupFolderEntry,
} from '@contracts/types'
import { mobileApi } from '@/api/client'
import { buildSelectiveBackupCompletionMessage } from '@/backup/selectiveBackup'
import { FilterPill, SectionCard } from '@/components/MinimalPrimitives'
import { SelectiveBackupPickerModal } from '@/components/SelectiveBackupPickerModal'
import { deriveBackupUiSummary, useBackupStore } from '@/store/backupStore'
import { useSessionStore } from '@/store/sessionStore'
import { useTheme } from '@/theme/ThemeProvider'
import { RADII, TABULAR_NUMS } from '@/theme/tokens'

const FORBIDDEN_NAME_RE = /[<>:"|?*\\/\x00-\x1f\x7f-\x9f]/
const RESERVED_SEGMENTS_LOWER = new Set(['@eadir', '#recycle'])
const WINDOWS_RESERVED_UPPER = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
])

function utf8ByteLength(str: string): number {
  const nfc = str.normalize('NFC')
  let bytes = 0
  for (let i = 0; i < nfc.length; i++) {
    const code = nfc.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4
      i += 1
    } else bytes += 3
  }
  return bytes
}

function validateNewFolderName(raw: string, baseRelPath: string): string | null {
  const name = raw.normalize('NFC').trim()
  if (!name) return '새 폴더 이름을 입력해 주세요.'
  const baseUpper = name.split('.', 1)[0].trim().toUpperCase()
  if (
    name === '.' ||
    name === '..' ||
    name.startsWith('.') ||
    name.endsWith('.') ||
    name.endsWith(' ') ||
    RESERVED_SEGMENTS_LOWER.has(name.toLowerCase()) ||
    WINDOWS_RESERVED_UPPER.has(baseUpper) ||
    FORBIDDEN_NAME_RE.test(name)
  ) {
    return `허용되지 않는 폴더 이름입니다: ${name}`
  }
  const fullPath = baseRelPath ? `${baseRelPath}/${name}` : name
  if (utf8ByteLength(fullPath) > 240) {
    return '폴더 경로가 너무 깁니다. (최대 240바이트)'
  }
  return null
}

export function AutoBackupSettingsCard() {
  const { colors } = useTheme()
  const meta = useSessionStore((s) => s.meta)
  const prefs = useBackupStore((s) => s.prefs)
  const permission = useBackupStore((s) => s.permission)
  const isWifi = useBackupStore((s) => s.isWifi)
  const targets = useBackupStore((s) => s.targets)
  const counts = useBackupStore((s) => s.counts)
  const progress = useBackupStore((s) => s.progress)
  const attentionItems = useBackupStore((s) => s.attentionItems)

  const updateBackupPrefs = useBackupStore((s) => s.updateBackupPrefs)
  const requestPhotoPermission = useBackupStore((s) => s.requestPhotoPermission)
  const refreshTargets = useBackupStore((s) => s.refreshTargets)
  const triggerSyncNow = useBackupStore((s) => s.triggerSyncNow)
  const triggerSelectedBackup = useBackupStore((s) => s.triggerSelectedBackup)
  const getBackedUpAssetIds = useBackupStore((s) => s.getBackedUpAssetIds)
  const abortCurrentSync = useBackupStore((s) => s.abortCurrentSync)
  const retryPendingOrFailed = useBackupStore((s) => s.retryPendingOrFailed)
  const loadAttentionItems = useBackupStore((s) => s.loadAttentionItems)

  const [selectiveModalOpen, setSelectiveModalOpen] = useState(false)
  const [preserveSelectiveSelection, setPreserveSelectiveSelection] = useState(false)
  const returnToSelectiveAfterFolderRef = useRef(false)

  // Destination Modal state (no folder browser: pick DAS storage + create/select 1-level folder under its web-configured base dir)
  const [folderModalOpen, setFolderModalOpen] = useState(false)
  const [loadingTargets, setLoadingTargets] = useState(false)
  const [draftStorageId, setDraftStorageId] = useState<number | null>(prefs.storageId)
  const [selectedRelPath, setSelectedRelPath] = useState<string>('')
  const [storageBaseDir, setStorageBaseDir] = useState<string | null>(null)
  const [baseConfigured, setBaseConfigured] = useState(true)
  const [baseFolders, setBaseFolders] = useState<MobileBackupFolderEntry[]>([])
  const [loadingFolders, setLoadingFolders] = useState(false)
  const [folderError, setFolderError] = useState<string | null>(null)
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const listAbortRef = useRef<AbortController | null>(null)
  const createAbortRef = useRef<AbortController | null>(null)
  const modalSessionRef = useRef(0)

  const [attentionModalOpen, setAttentionModalOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    return () => {
      modalSessionRef.current += 1
      listAbortRef.current?.abort()
      createAbortRef.current?.abort()
    }
  }, [])

  const summary = useMemo(
    () => deriveBackupUiSummary({ prefs, permission, isWifi, targets, counts, progress }),
    [prefs, permission, isWifi, targets, counts, progress],
  )

  const loadStorageFolders = useCallback(
    async (storageId: number, preserveRelPath?: string, sessionId?: number) => {
      const activeSession = sessionId ?? modalSessionRef.current
      listAbortRef.current?.abort()
      const ctrl = new AbortController()
      listAbortRef.current = ctrl
      setLoadingFolders(true)
      setFolderError(null)
      try {
        const res = await mobileApi.listBackupFolders(storageId, ctrl.signal)
        if (ctrl.signal.aborted || modalSessionRef.current !== activeSession) return
        setBaseConfigured(res.configured)
        setStorageBaseDir(res.base_dir)
        setBaseFolders(res.folders)
        // Re-sync targets in background if web settings changed the storage's base dir
        const cachedSt = useBackupStore.getState().targets?.storages.find((s) => s.id === storageId)
        if (cachedSt && (cachedSt.backup_base_dir ?? null) !== (res.base_dir ?? null)) {
          void refreshTargets()
        }
        if (!res.configured || !res.base_dir) {
          setSelectedRelPath('')
        } else if (preserveRelPath) {
          const match = res.folders.find(
            (f) => f.rel_path.toLowerCase() === preserveRelPath.toLowerCase(),
          )
          setSelectedRelPath(match ? match.rel_path : '')
        }
      } catch (err) {
        if (ctrl.signal.aborted || modalSessionRef.current !== activeSession) return
        setBaseFolders([])
        setSelectedRelPath('')
        setFolderError(err instanceof Error ? err.message : '폴더 목록을 불러오지 못했습니다.')
      } finally {
        if (listAbortRef.current === ctrl) {
          listAbortRef.current = null
          setLoadingFolders(false)
        }
      }
    },
    [refreshTargets],
  )

  const isOwner = meta?.preset === 'owner'
  const isPinnedCustomRole = Boolean(
    meta?.roleId && meta?.pinnedBackupStorageId && (meta?.scopes || []).includes('upload:append'),
  )
  if (!meta || (!isOwner && !isPinnedCustomRole)) {
    return null
  }
  if (meta.debugImpersonating) {
    return (
      <SectionCard style={styles.card}>
        <View style={styles.row}>
          <View style={styles.titleRow}>
            <CloudCheck size={18} color={colors.textMuted} />
            <Text style={[styles.heading, { color: colors.text }]}>사진 백업 (이 기기)</Text>
          </View>
          <View style={[styles.statusBadge, { borderColor: '#F59E0B' }]}>
            <Text style={[styles.statusBadgeText, { color: '#F59E0B' }]}>미리보기 잠금</Text>
          </View>
        </View>
        <Text style={[styles.detail, { color: colors.textSecondary }]}>
          {isPinnedCustomRole
            ? `서버 지정 개인 백업 폴더: ${meta.pinnedBackupSubdir}\n디버그 미리보기(읽기 전용) 중에는 백업과 동기화가 자동으로 중단됩니다.`
            : '디버그 미리보기(읽기 전용) 중에는 백업과 동기화가 자동으로 중단됩니다.'}
        </Text>
      </SectionCard>
    )
  }

  const toneColor =
    summary.tone === 'ok'
      ? colors.positive
      : summary.tone === 'danger'
        ? colors.danger
        : summary.tone === 'warn'
          ? '#F59E0B'
          : summary.tone === 'info'
            ? colors.accent
            : colors.textMuted

  const openFolderModal = async () => {
    const sessionId = ++modalSessionRef.current
    listAbortRef.current?.abort()
    createAbortRef.current?.abort()
    setNewFolderName('')
    setFolderError(null)
    setBaseFolders([])
    setSelectedRelPath('')
    setStorageBaseDir(null)
    setBaseConfigured(true)
    setLoadingFolders(false)
    setCreatingFolder(false)
    setFolderModalOpen(true)
    setLoadingTargets(true)
    try {
      const fresh = await refreshTargets()
      if (modalSessionRef.current !== sessionId) return
      const effectiveTargets = fresh ?? useBackupStore.getState().targets
      const existingChoice = effectiveTargets?.storages.find(
        (s) => s.id === prefs.storageId && s.status === 'online' && s.writable,
      )
      const firstWritable = effectiveTargets?.storages.find((s) => s.status === 'online' && s.writable)
      const firstOnline = effectiveTargets?.storages.find((s) => s.status === 'online')
      const chosen = existingChoice ?? firstWritable ?? firstOnline ?? null
      setDraftStorageId(chosen?.id ?? null)
      setStorageBaseDir(chosen?.backup_base_dir ?? null)
      setBaseConfigured(Boolean(chosen?.backup_base_dir))
      if (!fresh) {
        setFolderError('Mac 서버에서 최신 저장소 목록을 불러오지 못했습니다. 연결 상태를 확인해 주세요.')
      }
      if (chosen) {
        const preserve =
          chosen.id === prefs.storageId && prefs.targetSubdir ? prefs.targetSubdir : undefined
        await loadStorageFolders(chosen.id, preserve, sessionId)
      } else {
        setBaseFolders([])
      }
    } finally {
      if (modalSessionRef.current === sessionId) {
        setLoadingTargets(false)
      }
    }
  }

  const closeFolderModal = (opts?: { skipReturnToSelective?: boolean }) => {
    modalSessionRef.current += 1
    listAbortRef.current?.abort()
    listAbortRef.current = null
    createAbortRef.current?.abort()
    createAbortRef.current = null
    setFolderModalOpen(false)
    setLoadingTargets(false)
    setLoadingFolders(false)
    setCreatingFolder(false)
    setNewFolderName('')
    if (!opts?.skipReturnToSelective && returnToSelectiveAfterFolderRef.current) {
      returnToSelectiveAfterFolderRef.current = false
      setPreserveSelectiveSelection(true)
      setSelectiveModalOpen(true)
    }
  }

  const handleSelectStorage = (storageId: number) => {
    if (creatingFolder) return
    const sessionId = ++modalSessionRef.current
    const st = targets?.storages.find((s) => s.id === storageId)
    setDraftStorageId(storageId)
    setSelectedRelPath('')
    setStorageBaseDir(st?.backup_base_dir ?? null)
    setBaseConfigured(Boolean(st?.backup_base_dir))
    setBaseFolders([])
    setFolderError(null)
    setNewFolderName('')
    void loadStorageFolders(storageId, undefined, sessionId)
  }

  const handleCreateFolder = async () => {
    if (!draftStorageId || creatingFolder || !canCreateFolder || !storageBaseDir) return
    const err = validateNewFolderName(newFolderName, storageBaseDir)
    if (err) {
      Alert.alert('폴더 이름 확인', err)
      return
    }
    const sessionId = modalSessionRef.current
    const targetStorageId = draftStorageId
    const folderTitle = newFolderName.normalize('NFC').trim()
    createAbortRef.current?.abort()
    const ctrl = new AbortController()
    createAbortRef.current = ctrl
    setCreatingFolder(true)
    try {
      const created = await mobileApi.createBackupFolder(
        {
          storage_id: targetStorageId,
          folder_name: folderTitle,
        },
        ctrl.signal,
      )
      if (ctrl.signal.aborted || modalSessionRef.current !== sessionId) return
      setNewFolderName('')
      setSelectedRelPath(created.rel_path)
      await loadStorageFolders(targetStorageId, created.rel_path, sessionId)
    } catch (e) {
      if (ctrl.signal.aborted || modalSessionRef.current !== sessionId) return
      Alert.alert('폴더 생성 실패', e instanceof Error ? e.message : '폴더를 생성하지 못했습니다.')
    } finally {
      if (createAbortRef.current === ctrl) {
        createAbortRef.current = null
        setCreatingFolder(false)
      }
    }
  }

  const saveFolderSelection = async () => {
    if (!draftStorageId || !targets) {
      Alert.alert('저장소 선택', '온라인 DAS 저장소를 먼저 선택해 주세요.')
      return
    }
    if (loadingFolders || creatingFolder || folderError) {
      Alert.alert('폴더 확인 필요', '폴더 목록을 정상적으로 불러온 뒤 지정해 주세요.')
      return
    }
    const chosen = targets.storages.find((s) => s.id === draftStorageId)
    if (!chosen || chosen.status !== 'online' || !chosen.backup_base_dir || !chosen.writable) {
      Alert.alert(
        '저장소 확인 필요',
        !chosen?.backup_base_dir
          ? '웹 설정(DAS 저장소)에서 이 저장소의 모바일 백업 기준 폴더를 먼저 지정해 주세요.'
          : chosen.publish_mode === 'unsupported'
            ? '안전한 파일 게시를 지원하지 않는 볼륨은 백업 대상으로 선택할 수 없습니다.'
            : '현재 쓰기가 허용되지 않는 저장소입니다. 읽기 전용 설정이나 외장 볼륨 연결을 확인해 주세요.',
      )
      return
    }
    if (!selectedRelPath) {
      Alert.alert('폴더 선택', '새 폴더를 생성하거나 기존 폴더 중 하나를 선택해 주세요.')
      return
    }
    await updateBackupPrefs({
      storageId: draftStorageId,
      storageName: chosen.name || prefs.storageName || `DAS #${draftStorageId}`,
      targetSubdir: selectedRelPath,
    })
    const wasFromSelective = returnToSelectiveAfterFolderRef.current
    closeFolderModal({ skipReturnToSelective: true })
    if (wasFromSelective) {
      returnToSelectiveAfterFolderRef.current = false
      setPreserveSelectiveSelection(true)
      setSelectiveModalOpen(true)
      return
    }
    if (useBackupStore.getState().prefs.enabled) {
      void triggerSyncNow()
    }
  }

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    if (busy) return
    setBusy(true)
    try {
      if (nextEnabled) {
        const perm =
          permission === 'granted' || permission === 'limited'
            ? permission
            : await requestPhotoPermission()
        if (perm === 'denied') {
          Alert.alert(
            '사진 접근 권한 필요',
            '기기 설정에서 Dasfolio의 사진 접근 권한을 허용해 주세요.',
            [
              { text: '취소', style: 'cancel' },
              { text: '설정 열기', onPress: () => void Linking.openSettings() },
            ],
          )
          return
        }
        await updateBackupPrefs({ enabled: true })
        if (!prefs.storageId || !prefs.targetSubdir.trim()) {
          await openFolderModal()
        } else {
          void triggerSyncNow()
        }
      } else {
        await updateBackupPrefs({ enabled: false })
      }
    } finally {
      setBusy(false)
    }
  }

  const openAttentionModal = async () => {
    await loadAttentionItems()
    setAttentionModalOpen(true)
  }

  const openSelectiveModal = async () => {
    if (progress.running) return
    if (targets && (targets.readonly_blocked || targets.can_upload === false)) {
      Alert.alert(
        '업로드 불가',
        targets.readonly_blocked
          ? 'Mac 설정에서 DAS 읽기 전용 모드가 켜져 있습니다.'
          : '이 기기의 백업 업로드 권한(upload:append)이 비활성화되어 있습니다.',
      )
      return
    }
    const perm =
      permission === 'granted' || permission === 'limited'
        ? permission
        : await requestPhotoPermission()
    if (perm === 'denied') {
      Alert.alert(
        '사진 접근 권한 필요',
        '원하는 사진을 선택해 백업하려면 기기 설정에서 사진 접근 권한을 허용해 주세요.',
        [
          { text: '취소', style: 'cancel' },
          { text: '설정 열기', onPress: () => void Linking.openSettings() },
        ],
      )
      return
    }
    if (!prefs.storageId || !prefs.targetSubdir.trim()) {
      Alert.alert(
        '백업 폴더 지정 필요',
        '선택한 사진을 저장할 DAS 백업 폴더를 먼저 지정해 주세요.',
        [
          { text: '취소', style: 'cancel' },
          { text: '폴더 선택', onPress: () => void openFolderModal() },
        ],
      )
      return
    }
    setPreserveSelectiveSelection(false)
    setSelectiveModalOpen(true)
  }

  const handleConfirmSelectiveBackup = async (selectedAssets: MediaLibrary.Asset[]) => {
    setSelectiveModalOpen(false)
    setPreserveSelectiveSelection(false)
    if (selectedAssets.length === 0) return
    const result = await triggerSelectedBackup(selectedAssets)
    const msg = buildSelectiveBackupCompletionMessage({
      status: result.status,
      total: selectedAssets.length,
      uploaded: result.uploaded,
      skipped: result.skipped,
      failed: result.failed,
      lastError: result.error,
    })
    const isSuccess = result.status === 'completed' && result.failed === 0
    Alert.alert(isSuccess ? '선택 백업 완료' : '선택 백업 안내', msg)
  }

  const attentionCount = counts.failed + counts.verificationPending + counts.icloudOnly
  const chosenStorage = targets?.storages.find((s) => s.id === prefs.storageId)
  const draftStorage = targets?.storages.find((s) => s.id === draftStorageId)
  const effectiveBaseDir = baseConfigured
    ? (storageBaseDir ?? draftStorage?.backup_base_dir ?? null)
    : null
  const canCreateFolder = Boolean(
    draftStorage &&
      draftStorage.status === 'online' &&
      effectiveBaseDir &&
      draftStorage.writable &&
      !targets?.readonly_blocked &&
      targets?.can_upload !== false &&
      !loadingFolders &&
      !creatingFolder &&
      !folderError,
  )
  const canConfirmFolder = Boolean(
    draftStorageId &&
      draftStorage &&
      draftStorage.status === 'online' &&
      effectiveBaseDir &&
      draftStorage.writable &&
      selectedRelPath &&
      !targets?.readonly_blocked &&
      targets?.can_upload !== false &&
      !loadingFolders &&
      !creatingFolder &&
      !folderError,
  )
  const pct =
    progress.currentBytesTotal > 0
      ? Math.min(100, Math.round((progress.currentBytesSent / progress.currentBytesTotal) * 100))
      : 0

  return (
    <>
      <SectionCard style={styles.card}>
        <View style={styles.row}>
          <View style={styles.titleRow}>
            <CloudCheck size={18} color={toneColor} />
            <Text style={[styles.heading, { color: colors.text }]}>사진 백업 (이 기기)</Text>
          </View>
          <View style={[styles.statusBadge, { borderColor: toneColor }]}>
            <Text style={[styles.statusBadgeText, { color: toneColor }]}>{summary.label}</Text>
          </View>
        </View>

        <Text style={[styles.detail, { color: colors.textSecondary }]}>{summary.detail}</Text>

        {progress.running ? (
          <View style={[styles.progressBox, { backgroundColor: colors.surfaceElevated, borderColor: colors.accent }]}>
            <View style={styles.row}>
              <View style={styles.titleRow}>
                <ActivityIndicator size="small" color={colors.accent} />
                <Text style={[styles.progressText, { color: colors.text }]} numberOfLines={1}>
                  {progress.currentFilename
                    ? `업로드 중: ${progress.currentFilename} (${pct}%)`
                    : progress.phaseLabel || '동기화 중...'}
                </Text>
              </View>
              {progress.currentBytesTotal > 0 ? (
                <Text style={[styles.detailSmall, TABULAR_NUMS, { color: colors.textMuted }]}>
                  {formatBytes(progress.currentBytesSent)} / {formatBytes(progress.currentBytesTotal)}
                </Text>
              ) : null}
            </View>
            <Text style={[styles.detailSmall, TABULAR_NUMS, { color: colors.textSecondary }]}>
              {progress.totalAssets != null && progress.totalAssets > 0
                ? `${progress.scannedAssets.toLocaleString()} / ${progress.totalAssets.toLocaleString()}장`
                : `스캔 ${progress.scannedAssets.toLocaleString()}건`}{' '}
              · 업로드 {progress.uploadedThisRun.toLocaleString()}건 · 중복 건너뜀 {progress.skippedThisRun.toLocaleString()}건
            </Text>
            {progress.currentBytesTotal > 0 ? (
              <View style={[styles.progressTrack, { backgroundColor: colors.borderStrong }]}>
                <View
                  style={[
                    styles.progressFill,
                    { width: `${pct}%`, backgroundColor: colors.accent },
                  ]}
                />
              </View>
            ) : null}
            <View style={styles.actionsRow}>
              <FilterPill
                label="백업 중지"
                active
                onPress={() => void abortCurrentSync()}
              />
            </View>
          </View>
        ) : null}

        {/* Tier 1: Shared Destination Folder (used by both Selective & Auto Backup) */}
        <Pressable
          disabled={isPinnedCustomRole}
          onPress={() => {
            if (!isPinnedCustomRole) void openFolderModal()
          }}
          style={[styles.destBox, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }]}
        >
          <View style={styles.row}>
            <View style={styles.titleRow}>
              <FolderSync size={15} color={colors.textSecondary} />
              <Text style={[styles.label, { color: colors.text, fontWeight: '600' }]}>
                {isPinnedCustomRole ? '백업 대상 폴더 (서버 지정)' : '백업 대상 폴더 (공통)'}
              </Text>
            </View>
            <Text style={[styles.linkText, { color: isPinnedCustomRole ? colors.textMuted : colors.accent }]}>
              {isPinnedCustomRole
                ? '변경 불가'
                : prefs.storageId && prefs.targetSubdir
                  ? '폴더 변경'
                  : '폴더 선택'}
            </Text>
          </View>
          <Text style={[styles.detail, { color: colors.textSecondary }]} numberOfLines={2}>
            {isPinnedCustomRole
              ? `${meta.roleName ? `${meta.roleName} 독립 보관함` : '개인 보관함'} · ${meta.pinnedBackupSubdir}`
              : prefs.storageId && prefs.targetSubdir
                ? `${chosenStorage?.name || prefs.storageName || `DAS #${prefs.storageId}`} / ${prefs.targetSubdir}`
                : '아직 지정되지 않았습니다. 탭하여 DAS 저장소와 백업 폴더를 지정하세요.'}
          </Text>
        </Pressable>

        {/* Tier 2: Backup Modes (Selective Manual vs Automatic Full) */}
        <View style={[styles.sectionBlock, styles.divider, { borderTopColor: colors.borderStrong }]}>
          <Text style={[styles.sectionLabel, { color: colors.textMuted }]}>백업 실행</Text>

          {/* 2-A. Selective Manual Backup */}
          <View style={[styles.modeBox, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }]}>
            <View style={styles.modeHeader}>
              <Text style={[styles.label, { color: colors.text, fontWeight: '600' }]}>
                선택 사진 백업
              </Text>
              <Text style={[styles.detailSmall, { color: colors.textSecondary }]}>
                자동 백업과 별개로 원하는 사진·동영상만 골라 바로 업로드합니다.
              </Text>
            </View>
            <View style={styles.actionsRow}>
              <FilterPill
                label="사진 골라 백업하기"
                active={!progress.running}
                onPress={() => {
                  if (!progress.running) void openSelectiveModal()
                }}
              />
            </View>
          </View>

          {/* 2-B. Automatic Full Backup */}
          <View style={[styles.modeBox, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }]}>
            <View style={styles.row}>
              <View style={styles.modeHeader}>
                <Text style={[styles.label, { color: colors.text, fontWeight: '600' }]}>
                  자동 전체 백업
                </Text>
                <Text style={[styles.detailSmall, { color: colors.textSecondary }]}>
                  새 사진을 감지해 지정된 폴더로 자동 백업합니다.
                </Text>
              </View>
              <Switch
                accessibilityLabel="자동 전체 백업"
                value={prefs.enabled}
                disabled={busy}
                thumbColor="#FFFFFF"
                ios_backgroundColor="#3A3A3C"
                trackColor={{ false: '#3A3A3C', true: colors.positive }}
                onValueChange={(v) => void handleToggleEnabled(v)}
              />
            </View>

            {prefs.enabled ? (
              <View style={[styles.subSection, { borderTopColor: colors.border }]}>
                <View style={styles.row}>
                  <Text style={[styles.label, { color: colors.text }]}>동영상 포함</Text>
                  <Switch
                    accessibilityLabel="동영상 포함"
                    value={prefs.includeVideos}
                    thumbColor="#FFFFFF"
                    ios_backgroundColor="#3A3A3C"
                    trackColor={{ false: '#3A3A3C', true: colors.positive }}
                    onValueChange={(v) => void updateBackupPrefs({ includeVideos: v })}
                  />
                </View>
                {!progress.running ? (
                  <View style={styles.actionsRow}>
                    <FilterPill
                      label="지금 전체 백업"
                      active
                      onPress={() => void triggerSyncNow()}
                    />
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        </View>

        {/* Tier 3: Shared Options & Status */}
        <View style={[styles.sectionBlock, styles.divider, { borderTopColor: colors.borderStrong }]}>
          <Text style={[styles.sectionLabel, { color: colors.textMuted }]}>공통 옵션</Text>

          <View style={styles.row}>
            <Text style={[styles.label, { color: colors.text }]}>Wi-Fi에서만 백업</Text>
            <Switch
              accessibilityLabel="Wi-Fi에서만 백업"
              value={prefs.wifiOnly}
              thumbColor="#FFFFFF"
              ios_backgroundColor="#3A3A3C"
              trackColor={{ false: '#3A3A3C', true: colors.positive }}
              onValueChange={(v) => void updateBackupPrefs({ wifiOnly: v })}
            />
          </View>

          <View style={styles.row}>
            <Text style={[styles.label, { color: colors.text }]}>사진 탭 ‘백업됨’ 배지 표시</Text>
            <Switch
              accessibilityLabel="사진 탭 백업됨 배지 표시"
              value={prefs.showBackedUpBadge}
              thumbColor="#FFFFFF"
              ios_backgroundColor="#3A3A3C"
              trackColor={{ false: '#3A3A3C', true: colors.positive }}
              onValueChange={(v) => void updateBackupPrefs({ showBackedUpBadge: v })}
            />
          </View>
        </View>

        {/* Server SHA Backfill Progress */}
        {targets && targets.sha_backfill.total_files > 0 && targets.sha_backfill.percent < 100 ? (
          <Text style={[styles.detailSmall, TABULAR_NUMS, { color: colors.textMuted }]}>
            전체 DAS 기존 파일 해시 색인 중: {targets.sha_backfill.percent.toFixed(1)}% (
            {targets.sha_backfill.hashed_files.toLocaleString()} /{' '}
            {targets.sha_backfill.total_files.toLocaleString()})
          </Text>
        ) : null}

        {/* Local Counts */}
        {counts.totalLocal > 0 ? (
          <Text style={[styles.detailSmall, TABULAR_NUMS, { color: colors.textSecondary }]}>
            백업됨 {counts.backedUp.toLocaleString()}건 (업로드 {counts.uploaded.toLocaleString()} · 기존 중복{' '}
            {counts.verifiedExisting.toLocaleString()})
            {counts.pendingUpload > 0 ? ` · 업로드 대기 ${counts.pendingUpload.toLocaleString()}건` : ''}
            {counts.verificationPending > 0 ? ` · 확인 대기 ${counts.verificationPending.toLocaleString()}건` : ''}
            {counts.icloudOnly > 0 ? ` · iCloud 전용 ${counts.icloudOnly}건` : ''}
            {counts.failed > 0 ? ` · 실패 ${counts.failed}건` : ''}
          </Text>
        ) : null}

        {/* Status / Permission Utility Pills */}
        {attentionCount > 0 || permission === 'denied' || permission === 'limited' ? (
          <View style={styles.actionsRow}>
            {attentionCount > 0 ? (
              <FilterPill
                label={`대기·실패 (${attentionCount})`}
                onPress={() => void openAttentionModal()}
              />
            ) : null}

            {permission === 'denied' || permission === 'limited' ? (
              <FilterPill
                label={permission === 'denied' ? '사진 권한 허용' : '허용 사진 변경'}
                onPress={() => void Linking.openSettings()}
              />
            ) : null}
          </View>
        ) : null}

        <Text style={[styles.footnote, { color: colors.textMuted }]}>
          이 설정은 이 기기에만 저장됩니다. 핸드폰에서 사진을 삭제해도 DAS 원본은 삭제되지 않으며,
          전체 DAS에 이미 존재하는 사진은 중복 업로드하지 않고 건너뜁니다.
        </Text>
      </SectionCard>

      {/* Backup Destination Modal (DAS storage + create/select 1-level folder under web-configured base dir) */}
      <Modal
        visible={folderModalOpen}
        transparent
        animationType="slide"
        onRequestClose={() => closeFolderModal()}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.modalBackdrop}
        >
          <View style={[styles.modalSheet, { backgroundColor: colors.surface, borderColor: colors.borderStrong }]}>
            <View style={styles.row}>
              <Text style={[styles.heading, { color: colors.text }]}>백업 폴더 지정</Text>
              <Pressable onPress={() => closeFolderModal()} style={styles.closeBtn}>
                <X size={18} color={colors.text} />
              </Pressable>
            </View>

            {/* 1. Storage Picker */}
            <Text style={[styles.detailSmall, { color: colors.textSecondary }]}>
              1. DAS 저장소 선택
            </Text>
            {loadingTargets ? (
              <View style={styles.inlineLoading}>
                <ActivityIndicator size="small" color={colors.accent} />
                <Text style={[styles.detailSmall, { color: colors.textMuted }]}>
                  저장소 목록 불러오는 중...
                </Text>
              </View>
            ) : (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.storageChipRow}
              >
                {(targets?.storages ?? []).map((st) => {
                  const selected = draftStorageId === st.id
                  const disabled = creatingFolder || st.status !== 'online'
                  const suffix =
                    st.status !== 'online'
                      ? ' (오프라인)'
                      : !st.backup_base_dir
                        ? ' (기준 폴더 미지정)'
                        : st.publish_mode === 'unsupported'
                          ? ' (미지원)'
                          : !st.writable
                            ? ' (쓰기 불가)'
                            : ''
                  return (
                    <Pressable
                      key={st.id}
                      disabled={disabled}
                      onPress={() => handleSelectStorage(st.id)}
                      style={[
                        styles.storageChip,
                        {
                          backgroundColor: selected ? colors.text : colors.surfaceElevated,
                          borderColor: selected ? colors.text : colors.borderStrong,
                          opacity: disabled || !st.writable ? 0.55 : 1,
                        },
                      ]}
                    >
                      <HardDrive size={13} color={selected ? colors.bg : colors.textSecondary} />
                      <Text
                        style={[
                          styles.detailSmall,
                          {
                            color: selected ? colors.bg : colors.text,
                            fontWeight: selected ? '700' : '500',
                          },
                        ]}
                      >
                        {st.name}
                        {suffix}
                      </Text>
                    </Pressable>
                  )
                })}
                {!targets || targets.storages.length === 0 ? (
                  <Text style={[styles.detailSmall, { color: colors.textMuted }]}>
                    연결된 DAS 저장소가 없습니다.
                  </Text>
                ) : null}
              </ScrollView>
            )}

            {folderError ? (
              <View style={[styles.noticeBox, { backgroundColor: colors.surfaceElevated, borderColor: colors.danger }]}>
                <Text style={[styles.detailSmall, { color: colors.danger }]}>{folderError}</Text>
              </View>
            ) : null}

            {targets?.can_upload === false ? (
              <Text style={[styles.footnote, { color: colors.danger }]}>
                이 기기의 백업 업로드 권한(upload:append)이 비활성화되어 있습니다.
              </Text>
            ) : draftStorage && draftStorage.status === 'online' && !effectiveBaseDir ? (
              <View style={[styles.noticeBox, { backgroundColor: colors.surfaceElevated, borderColor: colors.border, gap: 8 }]}>
                <Text style={[styles.detailSmall, { color: colors.textSecondary }]}>
                  이 저장소에 모바일 백업 기준 폴더가 아직 지정되지 않았습니다.{'\n'}
                  Mac 웹의 ‘설정 → DAS 저장소’에서 해당 저장소의 ‘기준 폴더 선택’을 먼저 지정한 뒤 아래 버튼을 눌러 주세요.
                </Text>
                <Pressable
                  disabled={loadingTargets || loadingFolders}
                  onPress={() => void openFolderModal()}
                  style={[styles.refreshInlineBtn, { borderColor: colors.borderStrong }]}
                >
                  <RefreshCw size={13} color={colors.accent} />
                  <Text style={[styles.detailSmall, { color: colors.accent, fontWeight: '600' }]}>
                    저장소 설정 다시 확인
                  </Text>
                </Pressable>
              </View>
            ) : draftStorage && draftStorage.status === 'online' && !draftStorage.writable ? (
              <Text style={[styles.footnote, { color: colors.danger }]}>
                {targets?.readonly_blocked
                  ? 'Mac 설정에서 DAS 읽기 전용 보호 모드가 켜져 있어 이 저장소에 백업할 수 없습니다.'
                  : draftStorage.publish_mode === 'unsupported'
                    ? '이 볼륨은 안전한 파일 게시를 지원하지 않아 백업 대상으로 사용할 수 없습니다.'
                    : '이 저장소는 현재 쓰기가 제한되어 있습니다(외장 볼륨 UUID 확인 필요).'}
              </Text>
            ) : null}

            {/* 2. Create or Select 1-level folder under the storage's configured base dir */}
            {draftStorage && draftStorage.status === 'online' && effectiveBaseDir ? (
              <>
                <View style={styles.row}>
                  <Text style={[styles.detailSmall, { color: colors.textSecondary }]}>
                    2. 백업 폴더 생성 또는 선택
                  </Text>
                  <Pressable
                    disabled={loadingFolders || creatingFolder}
                    onPress={() => void loadStorageFolders(draftStorage.id, selectedRelPath || undefined)}
                    style={styles.upBtn}
                  >
                    <RefreshCw size={14} color={colors.textSecondary} />
                  </Pressable>
                </View>

                {canCreateFolder ? (
                  <View style={styles.newFolderRow}>
                    <TextInput
                      value={newFolderName}
                      onChangeText={setNewFolderName}
                      placeholder="새 폴더 이름 입력 (예: 내아이폰)"
                      placeholderTextColor={colors.textMuted}
                      autoCapitalize="none"
                      autoCorrect={false}
                      style={[
                        styles.input,
                        {
                          flex: 1,
                          color: colors.text,
                          backgroundColor: colors.surfaceElevated,
                          borderColor: colors.borderStrong,
                        },
                      ]}
                      onSubmitEditing={() => void handleCreateFolder()}
                    />
                    <Pressable
                      disabled={creatingFolder || !newFolderName.trim()}
                      onPress={() => void handleCreateFolder()}
                      style={[
                        styles.createBtn,
                        {
                          backgroundColor: colors.accent,
                          opacity: creatingFolder || !newFolderName.trim() ? 0.45 : 1,
                        },
                      ]}
                    >
                      {creatingFolder ? (
                        <ActivityIndicator size="small" color="#FFFFFF" />
                      ) : (
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                          <FolderPlus size={14} color="#FFFFFF" />
                          <Text style={styles.createBtnText}>생성</Text>
                        </View>
                      )}
                    </Pressable>
                  </View>
                ) : null}

                <ScrollView
                  style={[
                    styles.folderList,
                    { backgroundColor: colors.surfaceElevated, borderColor: colors.border },
                  ]}
                  contentContainerStyle={styles.folderListContent}
                >
                  {loadingFolders ? (
                    <View style={styles.emptyAttention}>
                      <ActivityIndicator size="small" color={colors.accent} />
                      <Text style={[styles.detailSmall, { color: colors.textMuted }]}>
                        폴더 목록 불러오는 중...
                      </Text>
                    </View>
                  ) : baseFolders.length === 0 ? (
                    <View style={styles.emptyAttention}>
                      <Folder size={20} color={colors.textMuted} />
                      <Text style={[styles.detailSmall, { color: colors.textMuted, textAlign: 'center' }]}>
                        {canCreateFolder
                          ? '아직 생성된 백업 폴더가 없습니다.\n위 입력란에 폴더 이름을 입력해 생성해 주세요.'
                          : '표시할 백업 폴더가 없습니다. 저장소 쓰기 권한을 확인해 주세요.'}
                      </Text>
                    </View>
                  ) : (
                    baseFolders.map((folder, idx) => {
                      const isSelected =
                        selectedRelPath.toLowerCase() === folder.rel_path.toLowerCase()
                      return (
                        <Pressable
                          key={`${folder.rel_path}-${idx}`}
                          disabled={creatingFolder}
                          onPress={() => setSelectedRelPath(folder.rel_path)}
                          style={[
                            styles.folderRow,
                            {
                              borderBottomColor: colors.border,
                              backgroundColor: isSelected ? colors.surface : 'transparent',
                            },
                          ]}
                        >
                          <View style={styles.titleRow}>
                            <Folder
                              size={17}
                              color={isSelected ? colors.accent : colors.textSecondary}
                            />
                            <Text
                              style={[
                                styles.label,
                                {
                                  color: colors.text,
                                  fontWeight: isSelected ? '700' : '400',
                                  flex: 1,
                                },
                              ]}
                              numberOfLines={1}
                            >
                              {folder.name}
                            </Text>
                          </View>
                          {isSelected ? <Check size={17} color={colors.accent} /> : null}
                        </Pressable>
                      )
                    })
                  )}
                </ScrollView>
              </>
            ) : null}

            {/* Selected Target Summary */}
            {draftStorage && draftStorage.status === 'online' && effectiveBaseDir ? (
              <View style={styles.targetPreview}>
                <Text style={[styles.detailSmall, { color: colors.textSecondary }]} numberOfLines={2}>
                  지정 경로:{' '}
                  {selectedRelPath
                    ? `${draftStorage.name} / ${selectedRelPath}`
                    : '위에서 폴더를 선택하거나 새로 생성해 주세요.'}
                </Text>
                <Text style={[styles.footnote, { color: colors.textMuted }]}>
                  다른 내용의 동일 파일명이 있으면 원본을 덮어쓰지 않고 파일명 뒤에 _YYMMDD를 붙여 보존합니다.
                </Text>
              </View>
            ) : null}

            <View style={styles.modalActions}>
              <Pressable
                onPress={() => closeFolderModal()}
                style={[styles.modalBtn, { backgroundColor: colors.surfaceElevated }]}
              >
                <Text style={[styles.label, { color: colors.text }]}>취소</Text>
              </Pressable>
              <Pressable
                disabled={!canConfirmFolder}
                onPress={() => void saveFolderSelection()}
                style={[
                  styles.modalBtn,
                  { backgroundColor: colors.text, opacity: canConfirmFolder ? 1 : 0.45 },
                ]}
              >
                <Text style={[styles.label, { color: colors.bg, fontWeight: '600' }]}>
                  이 폴더로 지정
                </Text>
              </Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Pending / Failed / iCloud Attention Modal */}
      <Modal
        visible={attentionModalOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setAttentionModalOpen(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalSheet, { backgroundColor: colors.surface, borderColor: colors.borderStrong }]}>
            <View style={styles.row}>
              <View style={styles.titleRow}>
                <AlertTriangle size={17} color="#F59E0B" />
                <Text style={[styles.heading, { color: colors.text }]}>백업 대기 · 실패 항목</Text>
              </View>
              <Pressable onPress={() => setAttentionModalOpen(false)} style={styles.closeBtn}>
                <X size={18} color={colors.text} />
              </Pressable>
            </View>

            <View style={styles.actionsRow}>
              <FilterPill
                label="대기·실패 전체 재확인"
                onPress={() => {
                  setAttentionModalOpen(false)
                  void retryPendingOrFailed(['failed', 'verification_pending', 'icloud_only'])
                }}
              />
              {counts.failed > 0 ? (
                <FilterPill
                  label="실패만 재시도"
                  onPress={() => {
                    setAttentionModalOpen(false)
                    void retryPendingOrFailed(['failed'])
                  }}
                />
              ) : null}
            </View>

            <ScrollView style={styles.attentionList} contentContainerStyle={{ gap: 8 }}>
              {attentionItems.length === 0 ? (
                <View style={styles.emptyAttention}>
                  <RefreshCw size={18} color={colors.textMuted} />
                  <Text style={[styles.detail, { color: colors.textMuted }]}>
                    대기 중이거나 실패한 항목이 없습니다.
                  </Text>
                </View>
              ) : (
                attentionItems.map((it) => (
                  <View
                    key={`${it.asset_id}-${it.resource_type}`}
                    style={[
                      styles.attentionRow,
                      { backgroundColor: colors.surfaceElevated, borderColor: colors.border },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.label, { color: colors.text, flex: 1 }]} numberOfLines={1}>
                        {it.filename || it.asset_id}
                      </Text>
                      <Text
                        style={[
                          styles.detailSmall,
                          {
                            color:
                              it.state === 'failed'
                                ? colors.danger
                                : it.state === 'icloud_only'
                                  ? colors.accent
                                  : '#F59E0B',
                          },
                        ]}
                      >
                        {it.state === 'failed'
                          ? '실패'
                          : it.state === 'icloud_only'
                            ? 'iCloud 전용'
                            : '중복 확인 대기'}
                      </Text>
                    </View>
                    <Text style={[styles.detailSmall, { color: colors.textMuted }]} numberOfLines={2}>
                      {it.error_message ||
                        (it.pending_reason === 'offline_storage_unverified'
                          ? '오프라인 DAS가 연결되면 중복 확인 후 처리됩니다.'
                          : it.pending_reason === 'incomplete_inventory'
                            ? 'DAS 스캔이 완료되면 중복 확인 후 처리됩니다.'
                            : it.state === 'icloud_only'
                              ? '기기에 원본 파일이 다운로드되어 있지 않아 건너뛰었습니다.'
                              : it.pending_reason || '재시도 대기 중')}
                    </Text>
                  </View>
                ))
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>

      <SelectiveBackupPickerModal
        visible={selectiveModalOpen}
        preserveSelectionOnReopen={preserveSelectiveSelection}
        destinationLabel={
          prefs.storageId && prefs.targetSubdir
            ? `${chosenStorage?.name || prefs.storageName || `DAS #${prefs.storageId}`} / ${prefs.targetSubdir}`
            : null
        }
        onChangeDestination={() => {
          returnToSelectiveAfterFolderRef.current = true
          setSelectiveModalOpen(false)
          void openFolderModal()
        }}
        getBackedUpAssetIds={getBackedUpAssetIds}
        onClose={() => {
          setPreserveSelectiveSelection(false)
          setSelectiveModalOpen(false)
        }}
        onConfirm={(selected) => void handleConfirmSelectiveBackup(selected)}
      />
    </>
  )
}

const styles = StyleSheet.create({
  card: { gap: 12 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 7, flex: 1 },
  heading: { fontSize: 16, fontWeight: '600' },
  label: { fontSize: 14 },
  detail: { fontSize: 13, lineHeight: 19 },
  detailSmall: { fontSize: 12, lineHeight: 17 },
  footnote: { fontSize: 11, lineHeight: 16 },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 12 },
  statusBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  statusBadgeText: { fontSize: 11, fontWeight: '700' },
  destBox: {
    borderRadius: RADII.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 4,
  },
  sectionBlock: { gap: 10 },
  sectionLabel: { fontSize: 12, fontWeight: '700', letterSpacing: 0.2 },
  modeBox: {
    borderRadius: RADII.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 10,
  },
  modeHeader: { flex: 1, gap: 2 },
  subSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
    gap: 10,
  },
  linkText: { fontSize: 13, fontWeight: '600' },
  progressBox: {
    borderRadius: RADII.md,
    borderWidth: 1,
    padding: 10,
    gap: 6,
  },
  progressText: { fontSize: 12, fontWeight: '500', flex: 1 },
  progressTrack: { height: 4, borderRadius: 2, overflow: 'hidden' },
  progressFill: { height: 4, borderRadius: 2 },
  actionsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.58)',
    justifyContent: 'flex-end',
  },
  modalSheet: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 10,
    maxHeight: '86%',
  },
  closeBtn: { padding: 4 },
  inlineLoading: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6 },
  storageChipRow: { gap: 8, paddingVertical: 2 },
  storageChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  noticeBox: {
    borderRadius: RADII.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
  },
  refreshInlineBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 6,
    borderWidth: 1,
    borderRadius: RADII.sm,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  upBtn: { padding: 4 },
  newFolderRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: {
    borderWidth: 1,
    borderRadius: RADII.md,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
  },
  createBtn: {
    borderRadius: RADII.md,
    paddingHorizontal: 16,
    paddingVertical: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  createBtnText: { color: '#FFFFFF', fontSize: 13, fontWeight: '700' },
  folderList: {
    maxHeight: 240,
    minHeight: 140,
    borderRadius: RADII.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  folderListContent: { paddingVertical: 2 },
  folderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  targetPreview: { gap: 3 },
  modalActions: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 4,
  },
  modalBtn: {
    flex: 1,
    borderRadius: RADII.md,
    paddingVertical: 12,
    alignItems: 'center',
  },
  attentionList: { maxHeight: 360 },
  attentionRow: {
    borderRadius: RADII.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
    gap: 4,
  },
  emptyAttention: {
    paddingVertical: 28,
    paddingHorizontal: 16,
    alignItems: 'center',
    gap: 8,
  },
})
