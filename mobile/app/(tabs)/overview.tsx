import React, { useCallback, useState } from 'react'
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, Switch, View, useWindowDimensions } from 'react-native'
import { Image } from 'expo-image'
import { router, useFocusEffect } from 'expo-router'
import { SafeAreaView } from 'react-native-safe-area-context'
import { buildMediaImageSource, mobileApi } from '@/api/client'
import { AutoBackupSettingsCard } from '@/components/AutoBackupSettingsCard'
import { EmptyState, FilterPill, ScreenHeader, SectionCard } from '@/components/MinimalPrimitives'
import { useBackupStore } from '@/store/backupStore'
import { useSessionStore } from '@/store/sessionStore'
import { useViewerStore } from '@/store/viewerStore'
import { canEnableAppLock } from '@/security/biometricLabel'
import { useTheme } from '@/theme/ThemeProvider'
import { TABULAR_NUMS } from '@/theme/tokens'
import { formatBytes, type MobileDashboardPayload, type MobileDebugRoleOption, type MobileStatusPayload, type MobileAuditSummaryPayload } from '@contracts/types'
import { clearAllClientCaches } from '../_layout'
import { getBiometricCapability } from '@/security/biometricGate'

const themes = [['dark', '다크'], ['light', '라이트'], ['system', '시스템']] as const
const controls = [
  ['일시 정지', mobileApi.pauseIndexer],
  ['재개', mobileApi.resumeIndexer],
  ['동기화', mobileApi.syncIndexer],
] as const
const states: Record<string, string> = {
  idle: '대기', running: '진행 중', paused: '일시 정지', error: '오류', completed: '완료', stopped: '중지',
}

export default function Overview() {
  const { colors, preference, setPreference } = useTheme()
  const {
    meta,
    realMeta,
    debugRoleOverride,
    isDemoMode,
    prefs,
    updatePrefs,
    hasScope,
    signOut,
    enterDebugPreview,
    exitDebugPreview,
  } = useSessionStore()
  const isRealOwner = !isDemoMode && ((realMeta || meta)?.realPreset || (realMeta || meta)?.preset) === 'owner'
  const [debugRoles, setDebugRoles] = useState<MobileDebugRoleOption[]>([])
  const [switchingDebug, setSwitchingDebug] = useState(false)
  const refreshBackupTargets = useBackupStore((s) => s.refreshTargets)
  const refreshBackupNet = useBackupStore((s) => s.refreshNetworkAndPermission)
  const canAudit = hasScope('audit:read')
  const setIds = useViewerStore(s => s.setIds)
  const { width } = useWindowDimensions()
  const [dashboard, setDashboard] = useState<MobileDashboardPayload>()
  const [status, setStatus] = useState<MobileStatusPayload>()
  const [audit, setAudit] = useState<MobileAuditSummaryPayload>()
  const [picked, setPicked] = useState<number>()
  const [refreshing, setRefreshing] = useState(false)
  const [failed, setFailed] = useState(false)
  const [revision, reload] = React.useReducer(n => n + 1, 0)
  const [offline, setOffline] = useState(false)
  const [pending, setPending] = useState(false)
  const text = { color: colors.text, ...TABULAR_NUMS }
  const detail = { color: colors.textSecondary, fontSize: 13, lineHeight: 19, ...TABULAR_NUMS }
  const heading = { ...text, fontSize: 17, fontWeight: '600' as const }
  const divider = { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.borderStrong, paddingTop: 12 }

  useFocusEffect(useCallback(() => {
    let active = true
    setRefreshing(true)
    setFailed(false)
    const requests = [
      mobileApi.getDashboard().then(value => { if (active) setDashboard(value) }),
      mobileApi.queryMedia({ pick_flag: 'pick' }, 1, 0, false).then(value => { if (active) setPicked(value.total) }),
    ]
    if (canAudit) requests.push(mobileApi.getAuditSummary().then(value => { if (active) setAudit(value) }))
    if ((meta?.preset === 'owner' || meta?.roleId) && !meta?.debugImpersonating) {
      requests.push(refreshBackupTargets().then(() => undefined))
      requests.push(refreshBackupNet())
    }
    if (isRealOwner) {
      requests.push(
        mobileApi.getDebugRoles().then((r) => {
          if (active) setDebugRoles(r.roles || [])
        }),
      )
    }
    Promise.allSettled(requests).then(results => {
      if (!active) return
      setFailed(results.some(result => result.status === 'rejected'))
      setRefreshing(false)
    })
    return () => { active = false }
  }, [canAudit, revision, meta?.preset, refreshBackupTargets, refreshBackupNet]))

  useFocusEffect(useCallback(() => {
    if (pending) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const next = await mobileApi.getStatus()
        if (active) { setStatus(next); setOffline(false) }
      } catch {
        if (active) { setStatus(undefined); setOffline(true) }
      }
      if (active) timer = setTimeout(poll, 5000)
    }
    void poll()
    return () => { active = false; clearTimeout(timer) }
  }, [pending, revision]))

  async function run(action: () => Promise<void>) {
    if (pending) return
    setPending(true)
    try {
      await action()
    } catch {
      Alert.alert('요청을 완료하지 못했습니다', '잠시 후 다시 시도해 주세요.')
    } finally {
      setPending(false)
    }
  }

  function stat(label: string, value: string, caption: string) {
    return (
      <SectionCard style={{ width: '49%', gap: 6, padding: 12 }}>
        <Text style={detail}>{label}</Text>
        <Text adjustsFontSizeToFit numberOfLines={1} style={[text, { fontSize: 24, fontWeight: '600' }]}>{value}</Text>
        <Text style={detail}>{caption}</Text>
      </SectionCard>
    )
  }

  function toggle(label: string, key: 'biometricLockEnabled' | 'strictBiometricOnly') {
    const strict = key === 'strictBiometricOnly'
    return (
      <View style={styles.row}>
        <Text style={text}>{label}</Text>
        <Switch accessibilityLabel={label} value={prefs[key]}
          disabled={pending || (strict && !prefs.biometricLockEnabled && !prefs.strictBiometricOnly)}
          thumbColor={colors.bg} trackColor={{ false: colors.textMuted, true: colors.text }}
          onValueChange={value => run(async () => {
            if (value && (strict || prefs.strictBiometricOnly) && !(await getBiometricCapability()).available) {
              Alert.alert('기기에 생체 인증을 먼저 등록해 주세요.')
              return
            }
            await updatePrefs({ [key]: value })
          })} />
      </View>
    )
  }

  const d = dashboard
  const summary = audit?.summary
  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
      <ScreenHeader title="개요" />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 14, paddingBottom: 36 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={reload} tintColor={colors.text} />}>
        {failed && <EmptyState title="일부 정보를 불러오지 못했습니다" actionLabel="다시 시도" onAction={reload} />}
        {d && <>
          {d.featured.length > 0 && <ScrollView horizontal showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 8 }}>
            {d.featured.map(item => (
              <Pressable key={item.id} accessibilityLabel={item.filename} onPress={() => {
                setIds(d.featured.map(media => media.id))
                router.push(`/viewer/${item.id}`)
              }}>
                <Image source={buildMediaImageSource('preview', item.id, item.updated_at)}
                  style={{ width: width * 0.79, aspectRatio: 1.55, borderRadius: 10, backgroundColor: colors.surface }} />
              </Pressable>
            ))}
          </ScrollView>}
          <View style={styles.grid}>
            {stat('전체 미디어', d.total.toLocaleString(), formatBytes(d.total_bytes))}
            {stat('RAW', d.raws.toLocaleString(), `사진 ${d.photos} · 동영상 ${d.videos}`)}
            {stat('장소 태깅', d.place_tagged.toLocaleString(),
              `EXIF ${d.gps_exif_count} · 폴더 ${d.gps_folder_count}\nAI ${d.gps_ai_estimated_count} · 시간 ${d.gps_inferred_count}`)}
            {stat('즐겨찾기 / 선별', `${d.favorites.toLocaleString()} / ${picked?.toLocaleString() ?? '–'}`,
              `앨범 ${d.album_count} · 스마트 카테고리 ${d.smart_category_count}`)}
          </View>
        </>}
        <SectionCard style={styles.card}>
          <Text style={heading}>작업 상태</Text>
          {status ? <>
            {([['색인', status.indexer], ['AI', status.ai]] as const).map(([label, task]) => (
              <View key={label} style={styles.row}>
                <Text style={[text, { flex: 1 }]}>{label} · {states[task.state] ?? task.state} {task.stage_label}</Text>
                <Text style={text}>{Math.round(task.percent)}%</Text>
              </View>
            ))}
            <Text style={detail}>색인 {status.indexer.processed} / {status.indexer.total} · 얼굴 확인 {status.ai.needs_review_count}건</Text>
          </> : <Text style={detail}>{offline ? '서버 연결 재시도 중' : '서버 상태 확인 중'}</Text>}
          {hasScope('indexer:control') && <View style={[styles.choices, divider]}>
            {controls.map(([label, action]) => <FilterPill key={label} label={label}
              onPress={() => run(async () => setStatus(await action()))} />)}
          </View>}
        </SectionCard>
        {canAudit && summary && <SectionCard style={styles.card}>
          <Text style={heading}>보관함 점검</Text>
          <Text style={detail}>색인 {summary.total_indexed} · 썸네일 누락 {summary.missing_thumbs} · 중복 파일 {summary.duplicate_files}</Text>
        </SectionCard>}
        <AutoBackupSettingsCard />
        {isRealOwner ? (
          <SectionCard style={styles.card}>
            <Text style={heading}>디버그 권한 미리보기 (읽기 전용)</Text>
            <Text style={detail}>
              소유자 전용 기능입니다. 선택한 권한의 화면과 독립 보관함을 읽기 전용으로 확인합니다. 미리보기 중에는 백업과 수정이 모두 잠깁니다.
            </Text>
            <View style={styles.choices}>
              <FilterPill
                label="소유자 (기본)"
                active={!debugRoleOverride}
                onPress={() => {
                  if (!debugRoleOverride || switchingDebug) return
                  setSwitchingDebug(true)
                  void (async () => {
                    try {
                      await clearAllClientCaches()
                      await exitDebugPreview()
                      reload()
                    } catch {
                      Alert.alert('소유자 복귀에 실패했습니다.')
                    } finally {
                      setSwitchingDebug(false)
                    }
                  })()
                }}
              />
              {debugRoles.map((opt) => (
                <FilterPill
                  key={opt.debug_role}
                  label={opt.kind === 'custom_role' ? `[독립] ${opt.label}` : opt.label}
                  active={debugRoleOverride?.debugRole === opt.debug_role}
                  onPress={() => {
                    if (debugRoleOverride?.debugRole === opt.debug_role || switchingDebug) return
                    setSwitchingDebug(true)
                    void (async () => {
                      try {
                        await clearAllClientCaches()
                        await enterDebugPreview(opt.debug_role, opt.label)
                        reload()
                      } catch {
                        Alert.alert('디버그 미리보기 전환에 실패했습니다.')
                      } finally {
                        setSwitchingDebug(false)
                      }
                    })()
                  }}
                />
              ))}
            </View>
          </SectionCard>
        ) : null}
        <SectionCard style={styles.card}>
          <Text style={heading}>연결 및 보안</Text>
          <Text selectable style={detail}>Tailscale HTTPS{'\n'}{meta?.origin}</Text>
          <Text style={text}>{meta?.displayName} · {meta && ({ owner: '소유자', friend_curate: '편집 가능', friend_readonly: '읽기 전용' })[meta.preset]}</Text>
          <Text style={detail}>카탈로그 세대 {status?.catalog_epoch ?? meta?.catalogEpoch}</Text>
          <View style={[divider, styles.card]}>
            <View style={styles.row}>
              <Text style={text}>앱 잠금 (생체 인증 · 기기 암호)</Text>
              <Switch
                value={prefs.biometricLockEnabled}
                onValueChange={(nextVal) =>
                  run(async () => {
                    if (nextVal) {
                      const cap = await getBiometricCapability()
                      const check = canEnableAppLock({
                        available: cap.available,
                        deviceHasLock: cap.deviceHasLock,
                        strictBiometricOnly: false,
                      })
                      if (!check.allowed) {
                        Alert.alert('앱 잠금 설정 불가', check.reason)
                        return
                      }
                      await updatePrefs({ biometricLockEnabled: true })
                    } else {
                      await updatePrefs({ biometricLockEnabled: false, strictBiometricOnly: false })
                    }
                  })
                }
                thumbColor="#FFFFFF"
                trackColor={{ false: colors.borderStrong, true: colors.accent }}
              />
            </View>
            {prefs.biometricLockEnabled ? (
              <View style={styles.row}>
                <Text style={text}>생체 인증만 허용 (기기 암호 제외)</Text>
                <Switch
                  value={prefs.strictBiometricOnly}
                  onValueChange={(nextVal) =>
                    run(async () => {
                      if (nextVal) {
                        const cap = await getBiometricCapability()
                        const check = canEnableAppLock({
                          available: cap.available,
                          deviceHasLock: cap.deviceHasLock,
                          strictBiometricOnly: true,
                        })
                        if (!check.allowed) {
                          Alert.alert('생체 인증 미등록', check.reason)
                          return
                        }
                      }
                      await updatePrefs({ strictBiometricOnly: nextVal })
                    })
                  }
                  thumbColor="#FFFFFF"
                  trackColor={{ false: colors.borderStrong, true: colors.accent }}
                />
              </View>
            ) : null}
          </View>
          <Text style={[detail, divider]}>화면 테마</Text>
          <View style={styles.choices}>
            {themes.map(([mode, label]) => <FilterPill key={mode} label={label} active={preference === mode}
              onPress={() => setPreference(mode)} />)}
          </View>
          <Text style={detail}>사진 격자</Text>
          <View style={styles.choices}>
            {([3, 4, 5] as const).map(gridColumns =>
              <Pressable key={gridColumns} onPress={() => run(() => updatePrefs({ gridColumns }))}
                style={[styles.choice, { borderColor: colors.borderStrong, backgroundColor: prefs.gridColumns === gridColumns ? colors.text : colors.surface }]}>
                <Text style={[text, { color: prefs.gridColumns === gridColumns ? colors.bg : colors.text }]}>{gridColumns}열</Text>
              </Pressable>)}
          </View>
          <Pressable style={divider} onPress={() => run(async () => {
            const cleared = await Promise.all([Image.clearMemoryCache(), Image.clearDiskCache()])
            Alert.alert(cleared.every(Boolean) ? '이미지 캐시를 비웠습니다.' : '일부 캐시를 비우지 못했습니다.')
          })}><Text style={text}>기기 이미지 캐시 비우기</Text></Pressable>
          {!debugRoleOverride ? (
            <Pressable style={divider} disabled={pending} onPress={() =>
              Alert.alert('기기 연결을 해제하시겠습니까?', '다시 사용하려면 기기를 연결해야 합니다.', [
                { text: '취소', style: 'cancel' },
                { text: '로그아웃', style: 'destructive', onPress: () => run(() => signOut()) },
              ])}>
              <Text style={[text, { fontWeight: '600' }]}>기기 연결 해제 / 로그아웃</Text>
            </Pressable>
          ) : null}
        </SectionCard>
      </ScrollView>
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  card: { gap: 12 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 8 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  choice: { borderRadius: 20, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, paddingVertical: 6 },
})
