import React, { useEffect, useRef, useState } from 'react'
import { Alert, AppState, AppStateStatus, Pressable, StyleSheet, Text, View } from 'react-native'
import { Stack, useRouter, useSegments } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Image } from 'expo-image'
import * as ScreenCapture from 'expo-screen-capture'
import * as Network from 'expo-network'
import { Lock, ShieldCheck } from 'lucide-react-native'
import { ThemeProvider, useTheme } from '@/theme/ThemeProvider'
import { useBackupStore } from '@/store/backupStore'
import { useSessionStore } from '@/store/sessionStore'
import { authenticateDeviceOwner, getBiometricCapability } from '@/security/biometricGate'
import { PermissionNoticeModal } from '@/components/PermissionNoticeModal'
import { CrashErrorBoundary, CrashReportModal } from '@/components/CrashReportModal'
import {
  type PendingCrashReport,
  clearPendingCrashReport,
  getPendingCrashReport,
  installGlobalJsCrashHandler,
} from '@/utils/crashReporter'
import { RADII, SPACING } from '@/theme/tokens'

installGlobalJsCrashHandler()

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: 1,
    },
  },
})

export async function clearAllClientCaches(): Promise<void> {
  await queryClient.cancelQueries().catch(() => undefined)
  queryClient.clear()
  await Image.clearMemoryCache().catch(() => undefined)
}

function BiometricLockOverlay() {
  const { colors } = useTheme()
  const prefs = useSessionStore((s) => s.prefs)
  const setUnlocked = useSessionStore((s) => s.setUnlocked)
  const signOut = useSessionStore((s) => s.signOut)
  const [label, setLabel] = useState('생체 인증')
  const [failed, setFailed] = useState(false)

  const triggerUnlock = async () => {
    setFailed(false)
    const ok = await authenticateDeviceOwner(prefs.strictBiometricOnly)
    if (ok) {
      setUnlocked()
    } else {
      setFailed(true)
    }
  }

  useEffect(() => {
    void getBiometricCapability().then((cap) => setLabel(cap.label))
    void triggerUnlock()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <SafeAreaView style={[styles.lockRoot, { backgroundColor: colors.bg }]}>
      <View style={styles.lockInner}>
        <View style={[styles.lockIcon, { backgroundColor: colors.surfaceElevated, borderColor: colors.borderStrong }]}>
          <Lock size={24} color={colors.text} />
        </View>
        <Text style={[styles.lockTitle, { color: colors.text }]}>Dasfolio 잠김</Text>
        <Text style={[styles.lockSub, { color: colors.textSecondary }]}>
          보관함을 열려면 {label}으로 본인 확인을 진행하세요.
        </Text>
        {failed ? (
          <Text style={[styles.lockError, { color: colors.danger }]}>
            인증이 취소되었거나 실패했습니다.
          </Text>
        ) : null}
        <Pressable
          onPress={triggerUnlock}
          style={[styles.unlockBtn, { backgroundColor: colors.text }]}
        >
          <ShieldCheck size={16} color={colors.bg} />
          <Text style={[styles.unlockBtnText, { color: colors.bg }]}>{label}으로 잠금 해제</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            Alert.alert(
              '기기 연결을 해제할까요?',
              '연결을 해제하면 Mac 소유자에게 다시 초대 QR 또는 일회용 코드를 받아 재연결해야 합니다.',
              [
                { text: '취소', style: 'cancel' },
                {
                  text: '연결 해제',
                  style: 'destructive',
                  onPress: () => {
                    void signOut()
                  },
                },
              ],
            )
          }}
          style={{ marginTop: 12, paddingVertical: 8, paddingHorizontal: 14 }}
        >
          <Text style={{ fontSize: 13, color: colors.textSecondary }}>
            기기 연결 해제 후 다시 연결
          </Text>
        </Pressable>
      </View>
    </SafeAreaView>
  )
}

function RootNavigator() {
  const { colors } = useTheme()
  const router = useRouter()
  const segments = useSegments()
  const phase = useSessionStore((s) => s.phase)
  const hydrate = useSessionStore((s) => s.hydrate)
  const lockNow = useSessionStore((s) => s.lockNow)
  const refreshSessionMeta = useSessionStore((s) => s.refreshSessionMeta)
  const [privacyShield, setPrivacyShield] = useState(false)
  const [pendingCrash, setPendingCrash] = useState<PendingCrashReport | null>(null)
  const sawBackgroundRef = useRef(false)
  const redirectedInitialTabRef = useRef(false)
  const lastAutoSyncRef = useRef<number>(0)

  const maybeResumeBackup = React.useCallback((forceImmediate = false) => {
    const sess = useSessionStore.getState()
    if (sess.phase !== 'ready' || sess.meta?.debugImpersonating) return
    const now = Date.now()
    const bk = useBackupStore.getState()
    const hasPending = bk.counts.pendingUpload > 0 || bk.counts.verificationPending > 0
    const cooldownMs = forceImmediate || hasPending ? 8_000 : 45_000
    if (now - lastAutoSyncRef.current < cooldownMs) return
    lastAutoSyncRef.current = now
    void bk.refreshNetworkAndPermission().then(() => {
      if (useSessionStore.getState().phase !== 'ready') return
      const latest = useBackupStore.getState()
      void latest.syncPresenceOnly()
      if (
        latest.prefs.enabled &&
        latest.prefs.storageId &&
        latest.prefs.targetSubdir &&
        !latest.progress.running
      ) {
        void latest.triggerSyncNow()
      }
    })
  }, [])

  useEffect(() => {
    void hydrate()
    void getPendingCrashReport().then((found) => {
      if (found) setPendingCrash(found)
    })
  }, [hydrate])

  const isDemoMode = useSessionStore((s) => s.isDemoMode)

  useEffect(() => {
    if (isDemoMode) {
      void ScreenCapture.allowScreenCaptureAsync().catch(() => undefined)
      return
    }
    void ScreenCapture.preventScreenCaptureAsync().catch(() => undefined)
    return () => {
      void ScreenCapture.allowScreenCaptureAsync().catch(() => undefined)
    }
  }, [isDemoMode])

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState: AppStateStatus) => {
      if (nextState === 'inactive' || nextState === 'background') {
        setPrivacyShield(true)
        if (nextState === 'background') {
          sawBackgroundRef.current = true
          lockNow()
        }
      } else if (nextState === 'active') {
        setPrivacyShield(false)
        if (sawBackgroundRef.current && useSessionStore.getState().phase === 'ready') {
          sawBackgroundRef.current = false
          void refreshSessionMeta()
          maybeResumeBackup(true)
        }
      }
    })
    return () => sub.remove()
  }, [lockNow, refreshSessionMeta, maybeResumeBackup])

  useEffect(() => {
    if (phase !== 'ready') return
    const sub = Network.addNetworkStateListener((ev) => {
      const sess = useSessionStore.getState()
      if (sess.phase !== 'ready' || sess.meta?.debugImpersonating) return
      const bk = useBackupStore.getState()
      void bk.refreshNetworkAndPermission().then(() => {
        if (useSessionStore.getState().phase !== 'ready') return
        const latest = useBackupStore.getState()
        if (latest.prefs.wifiOnly && !latest.isWifi) {
          void latest.abortCurrentSync()
          return
        }
        if (
          ev.isConnected &&
          latest.prefs.enabled &&
          latest.prefs.storageId &&
          latest.prefs.targetSubdir &&
          (!latest.prefs.wifiOnly || latest.isWifi)
        ) {
          void latest.triggerSyncNow()
        }
      })
    })
    return () => sub.remove()
  }, [phase])

  useEffect(() => {
    if (phase === 'booting') return
    const inPair = segments[0] === 'pair'
    if (phase === 'unpaired') {
      redirectedInitialTabRef.current = false
      if (!inPair) router.replace('/pair')
    } else if (phase === 'ready') {
      const seg1 = (segments as string[])[1]
      const onDefaultIndex = segments[0] === '(tabs)' && (!seg1 || seg1 === 'index')
      if (inPair || (!redirectedInitialTabRef.current && onDefaultIndex)) {
        redirectedInitialTabRef.current = true
        router.replace('/(tabs)/library')
      }
    }
  }, [phase, segments, router])

  useEffect(() => {
    if (phase === 'ready') {
      void refreshSessionMeta()
      if (sawBackgroundRef.current) {
        sawBackgroundRef.current = false
        maybeResumeBackup(true)
      }
    }
  }, [phase, refreshSessionMeta, maybeResumeBackup])

  const debugRoleOverride = useSessionStore((s) => s.debugRoleOverride)
  const exitDebugPreview = useSessionStore((s) => s.exitDebugPreview)

  return (
    <View style={[styles.root, { backgroundColor: colors.bg }]}>
      <StatusBar style={colors.mode === 'dark' ? 'light' : 'dark'} />
      {debugRoleOverride ? (
        <SafeAreaView edges={['top']} style={styles.debugBannerSafe}>
          <View style={styles.debugBanner}>
            <Text numberOfLines={1} style={styles.debugBannerText}>
              디버그 미리보기 (읽기 전용): {debugRoleOverride.label}
            </Text>
            <Pressable
              onPress={() => {
                void (async () => {
                  await clearAllClientCaches()
                  await exitDebugPreview()
                  router.replace('/(tabs)/overview')
                })()
              }}
              style={styles.debugBannerBtn}
            >
              <Text style={styles.debugBannerBtnText}>소유자로 복귀</Text>
            </Pressable>
          </View>
        </SafeAreaView>
      ) : null}
      {phase === 'booting' ? (
        <View style={[styles.booting, { backgroundColor: colors.bg }]} />
      ) : phase === 'locked' ? (
        <BiometricLockOverlay />
      ) : (
        <Stack
          screenOptions={{
            headerShown: false,
            gestureEnabled: true,
            animation: 'default',
            contentStyle: { backgroundColor: colors.bg },
          }}
        >
          <Stack.Screen name="(tabs)" options={{ gestureEnabled: false }} />
          <Stack.Screen name="pair" options={{ gestureEnabled: false }} />
          <Stack.Screen name="collection" options={{ gestureEnabled: true }} />
          <Stack.Screen
            name="viewer/[id]"
            options={{
              gestureEnabled: false,
              presentation: 'transparentModal',
              animation: 'fade',
              contentStyle: { backgroundColor: 'transparent' },
            }}
          />
        </Stack>
      )}
      {privacyShield ? (
        <View style={[styles.privacyCover, { backgroundColor: colors.bg }]}>
          <Lock size={28} color={colors.textMuted} />
        </View>
      ) : null}
      <PermissionNoticeModal />
      <CrashReportModal
        visible={pendingCrash !== null}
        report={pendingCrash?.report ?? ''}
        onDismiss={() => {
          const ts = pendingCrash?.exitTimestamp ?? 0
          setPendingCrash(null)
          void clearPendingCrashReport(ts)
        }}
      />
    </View>
  )
}

export default function RootLayout() {
  const prefs = useSessionStore((s) => s.prefs)
  const updatePrefs = useSessionStore((s) => s.updatePrefs)

  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider
            preference={prefs.themePreference}
            onChangePreference={(themePreference) => {
              void updatePrefs({ themePreference })
            }}
          >
            <CrashErrorBoundary>
              <RootNavigator />
            </CrashErrorBoundary>
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  )
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  booting: {
    flex: 1,
  },
  lockRoot: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: SPACING.xl,
  },
  lockInner: {
    width: '100%',
    maxWidth: 320,
    alignItems: 'center',
    gap: SPACING.md,
  },
  lockIcon: {
    width: 56,
    height: 56,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: SPACING.xs,
  },
  lockTitle: {
    fontSize: 20,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  lockSub: {
    fontSize: 13,
    textAlign: 'center',
    lineHeight: 19,
  },
  lockError: {
    fontSize: 12,
  },
  unlockBtn: {
    marginTop: SPACING.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderRadius: RADII.pill,
  },
  unlockBtnText: {
    fontSize: 14,
    fontWeight: '600',
  },
  privacyCover: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 999,
  },
  debugBannerSafe: {
    backgroundColor: '#B45309',
  },
  debugBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 7,
    gap: 8,
  },
  debugBannerText: {
    flex: 1,
    color: '#FFFBEB',
    fontSize: 12,
    fontWeight: '700',
  },
  debugBannerBtn: {
    backgroundColor: 'rgba(0,0,0,0.28)',
    borderRadius: RADII.sm,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  debugBannerBtnText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
})
