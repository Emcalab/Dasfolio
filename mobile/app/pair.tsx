import React, { useEffect, useState } from 'react'
import {
  ActivityIndicator,
  BackHandler,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { CameraView, useCameraPermissions } from 'expo-camera'
import Constants from 'expo-constants'
import { KeyRound, QrCode, ShieldCheck, Smartphone, X } from 'lucide-react-native'
import { mobileApi, MobileApiError } from '@/api/client'
import { useSessionStore } from '@/store/sessionStore'
import { useTheme } from '@/theme/ThemeProvider'
import { RADII, SPACING, TABULAR_NUMS } from '@/theme/tokens'

type Step = 'entry' | 'pending'

export default function PairScreen() {
  const { colors } = useTheme()
  const completePairing = useSessionStore((s) => s.completePairing)
  const enterDemoMode = useSessionStore((s) => s.enterDemoMode)
  const revokedBanner = useSessionStore((s) => s.revokedBanner)

  const [step, setStep] = useState<Step>('entry')
  const [origin, setOrigin] = useState('')
  const [pairId, setPairId] = useState<string | null>(null)
  const [codeOrSecret, setCodeOrSecret] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [deviceName, setDeviceName] = useState(
    Platform.OS === 'ios' ? '내 iPhone' : Platform.OS === 'android' ? '내 Android' : '내 모바일',
  )
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [pendingPairId, setPendingPairId] = useState('')
  const [pollSecret, setPollSecret] = useState('')
  const [sasCode, setSasCode] = useState('')

  const [scannerOpen, setScannerOpen] = useState(false)
  const [camPerm, requestCamPerm] = useCameraPermissions()

  function tryParsePayload(raw: string): boolean {
    const trimmed = raw.trim()
    if (!trimmed.startsWith('{')) return false
    try {
      const parsed = JSON.parse(trimmed) as {
        origin?: string
        pair_id?: string
        secret?: string
      }
      if (parsed.origin) setOrigin(parsed.origin)
      if (parsed.pair_id) setPairId(parsed.pair_id)
      if (parsed.secret) setCodeOrSecret(parsed.secret)
      setError(null)
      return true
    } catch {
      return false
    }
  }

  async function openQrScanner() {
    if (!camPerm?.granted) {
      const next = await requestCamPerm()
      if (!next.granted) {
        setError('QR 스캔을 위해 카메라 권한이 필요합니다. 일회용 코드를 직접 입력할 수도 있습니다.')
        return
      }
    }
    setScannerOpen(true)
  }

  async function handleSubmit() {
    const cleanOrigin = origin.trim().replace(/\/+$/, '')
    if (!cleanOrigin.startsWith('https://')) {
      setError('Tailscale HTTPS 주소(https://...)를 입력해 주세요.')
      return
    }
    if (!codeOrSecret.trim()) {
      setError('Mac에서 발급받은 일회용 페어링 코드를 입력해 주세요.')
      return
    }
    if (passphrase.trim().length < 4) {
      setError('소유자에게 확인한 개인 비밀 암호문을 입력해 주세요.')
      return
    }

    setSubmitting(true)
    setError(null)
    try {
      const res = await mobileApi.submitPairing(cleanOrigin, {
        pair_id: pairId,
        secret_or_code: codeOrSecret.trim(),
        passphrase: passphrase.trim(),
        device_name: deviceName.trim() || 'Mobile',
        platform: Platform.OS,
        app_version: Constants.expoConfig?.version ?? '0.1.0',
      })
      setPendingPairId(res.pair_id)
      setPollSecret(res.poll_secret)
      setSasCode(res.sas_code)
      setStep('pending')
    } catch (e) {
      const msg = e instanceof MobileApiError ? e.message : '서버에 연결할 수 없습니다. Tailscale 연결을 확인해 주세요.'
      setError(msg)
    } finally {
      setSubmitting(false)
    }
  }

  useEffect(() => {
    if (step !== 'pending' || !pendingPairId || !pollSecret) return
    const cleanOrigin = origin.trim().replace(/\/+$/, '')
    let active = true

    const pollOnce = async () => {
      try {
        const res = await mobileApi.pollPairing(cleanOrigin, pendingPairId, pollSecret)
        if (!active) return
        if (res.status === 'approved' && res.token && res.device_id) {
          await completePairing(res.token, {
            origin: cleanOrigin,
            serverId: res.server_id || '',
            catalogEpoch: res.catalog_epoch || 1,
            deviceId: res.device_id,
            displayName: res.display_name || deviceName,
            preset: res.preset || 'friend_readonly',
            realPreset: res.preset || 'friend_readonly',
            scopes: res.scopes || [],
            expiresAt: res.expires_at || '',
            roleId: res.role_id ?? null,
            roleName: res.role_name ?? null,
            workspaceId: res.workspace_id ?? 'owner',
            pinnedBackupStorageId: res.pinned_backup_storage_id ?? null,
            pinnedBackupSubdir: res.pinned_backup_subdir ?? null,
          })
          return
        }
        if (res.status === 'rejected') {
          setStep('entry')
          setError('Mac에서 이 기기 연결 요청이 거절되었습니다.')
        } else if (res.status === 'expired') {
          setStep('entry')
          setError('승인 대기 시간이 만료되었습니다. Mac에서 코드를 다시 발급해 주세요.')
        }
      } catch {
        // transient network hiccup; keep polling
      }
    }

    const timer = setInterval(() => {
      void pollOnce()
    }, 2500)
    void pollOnce()

    return () => {
      active = false
      clearInterval(timer)
    }
  }, [step, pendingPairId, pollSecret, origin, deviceName, completePairing])

  useEffect(() => {
    if (!scannerOpen) return
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setScannerOpen(false)
      return true
    })
    return () => sub.remove()
  }, [scannerOpen])

  if (scannerOpen) {
    return (
      <SafeAreaView style={[styles.root, { backgroundColor: '#000000' }]}>
        <CameraView
          style={StyleSheet.absoluteFill}
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          onBarcodeScanned={({ data }) => {
            if (tryParsePayload(data)) {
              setScannerOpen(false)
            }
          }}
        />
        <View style={styles.scannerHeader}>
          <Text style={styles.scannerTitle}>Mac Dasfolio 초대 QR 스캔</Text>
          <Pressable onPress={() => setScannerOpen(false)} style={styles.scannerClose}>
            <X size={20} color="#FFFFFF" />
          </Pressable>
        </View>
      </SafeAreaView>
    )
  }

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: colors.bg }]}>
      <KeyboardAvoidingView
        style={styles.root}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          <View style={styles.brandBlock}>
            <View style={[styles.brandMark, { backgroundColor: colors.surfaceElevated, borderColor: colors.borderStrong }]}>
              <Smartphone size={22} color={colors.text} />
            </View>
            <Text style={[styles.title, { color: colors.text }]}>Dasfolio 연결</Text>
            <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
              초대 전용 사설 아카이브입니다. Tailscale 연결 후 소유자에게 직접 확인한 일회용 코드와 개인 암호문을 입력해 주세요.
            </Text>
          </View>

          {revokedBanner ? (
            <View style={[styles.alertBox, { backgroundColor: colors.dangerSubtle, borderColor: colors.danger }]}>
              <Text style={[styles.alertText, { color: colors.danger }]}>{revokedBanner}</Text>
            </View>
          ) : null}

          {error ? (
            <View style={[styles.alertBox, { backgroundColor: colors.dangerSubtle, borderColor: colors.danger }]}>
              <Text style={[styles.alertText, { color: colors.danger }]}>{error}</Text>
            </View>
          ) : null}

          {step === 'entry' ? (
            <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <Pressable
                onPress={openQrScanner}
                style={[styles.qrBtn, { backgroundColor: colors.surfaceElevated, borderColor: colors.borderStrong }]}
              >
                <QrCode size={16} color={colors.text} />
                <Text style={[styles.qrBtnText, { color: colors.text }]}>Mac 초대 QR 스캔</Text>
              </Pressable>

              <View style={styles.field}>
                <Text style={[styles.label, { color: colors.textSecondary }]}>Tailscale HTTPS 서버 주소</Text>
                <TextInput
                  value={origin}
                  onChangeText={(v) => {
                    if (!tryParsePayload(v)) setOrigin(v)
                  }}
                  placeholder="https://my-mac.tailnet.ts.net"
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  style={[
                    styles.input,
                    { backgroundColor: colors.surfaceElevated, borderColor: colors.border, color: colors.text },
                  ]}
                />
              </View>

              <View style={styles.field}>
                <Text style={[styles.label, { color: colors.textSecondary }]}>일회용 페어링 코드 (또는 초대 페이로드 붙여넣기)</Text>
                <TextInput
                  value={codeOrSecret}
                  onChangeText={(v) => {
                    if (!tryParsePayload(v)) {
                      setPairId(null)
                      setCodeOrSecret(v)
                    }
                  }}
                  placeholder="예: ABCD-1234"
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  style={[
                    styles.input,
                    TABULAR_NUMS,
                    { backgroundColor: colors.surfaceElevated, borderColor: colors.border, color: colors.text },
                  ]}
                />
              </View>

              <View style={styles.field}>
                <Text style={[styles.label, { color: colors.textSecondary }]}>
                  개인 비밀 암호문 (전화 확인 필수)
                </Text>
                <TextInput
                  value={passphrase}
                  onChangeText={setPassphrase}
                  placeholder="소유자에게 직접 확인한 비밀 암호문"
                  placeholderTextColor={colors.textMuted}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.input,
                    { backgroundColor: colors.surfaceElevated, borderColor: colors.border, color: colors.text },
                  ]}
                />
              </View>

              <View style={styles.field}>
                <Text style={[styles.label, { color: colors.textSecondary }]}>기기 이름</Text>
                <TextInput
                  value={deviceName}
                  onChangeText={setDeviceName}
                  placeholder={
                    Platform.OS === 'android' ? '예: 내 Galaxy S25' : '예: 내 iPhone 16 Pro'
                  }
                  placeholderTextColor={colors.textMuted}
                  style={[
                    styles.input,
                    { backgroundColor: colors.surfaceElevated, borderColor: colors.border, color: colors.text },
                  ]}
                />
              </View>

              <Pressable
                disabled={submitting}
                onPress={handleSubmit}
                style={[styles.primaryBtn, { backgroundColor: colors.text, opacity: submitting ? 0.5 : 1 }]}
              >
                {submitting ? (
                  <ActivityIndicator size="small" color={colors.bg} />
                ) : (
                  <>
                    <KeyRound size={15} color={colors.bg} />
                    <Text style={[styles.primaryBtnText, { color: colors.bg }]}>승인 요청 보내기</Text>
                  </>
                )}
              </Pressable>
            </View>
          ) : (
            <View style={[styles.card, styles.pendingCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <ShieldCheck size={28} color={colors.accent} />
              <Text style={[styles.pendingTitle, { color: colors.text }]}>Mac 소유자 승인 대기 중</Text>
              <Text style={[styles.pendingSub, { color: colors.textSecondary }]}>
                아래 6자리 확인 번호를 소유자와 전화로 대조하세요. Mac에서 승인 버튼을 누르면 자동으로 보관함이 열립니다.
              </Text>
              <View style={[styles.sasBox, { backgroundColor: colors.surfaceElevated, borderColor: colors.borderStrong }]}>
                <Text style={[styles.sasText, TABULAR_NUMS, { color: colors.text }]}>{sasCode}</Text>
              </View>
              <ActivityIndicator size="small" color={colors.textMuted} />
              <Pressable
                onPress={() => {
                  setStep('entry')
                  setPendingPairId('')
                  setPollSecret('')
                }}
                style={styles.cancelLink}
              >
                <Text style={[styles.cancelLinkText, { color: colors.textSecondary }]}>취소하고 다시 입력</Text>
              </Pressable>
            </View>
          )}

          {step === 'entry' && (
            <Pressable
              onPress={() => {
                void enterDemoMode()
              }}
              style={[
                styles.qrBtn,
                {
                  borderColor: colors.border,
                  backgroundColor: 'transparent',
                },
              ]}
            >
              <Text style={[styles.qrBtnText, { color: colors.textSecondary }]}>
                서버 없이 데모 모드로 체험하기
              </Text>
            </Pressable>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  scroll: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: SPACING.xl,
    gap: SPACING.lg,
  },
  brandBlock: {
    gap: SPACING.sm,
  },
  brandMark: {
    width: 48,
    height: 48,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  title: {
    fontSize: 26,
    fontWeight: '700',
    letterSpacing: -0.6,
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 20,
  },
  alertBox: {
    borderRadius: RADII.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: SPACING.md,
  },
  alertText: {
    fontSize: 12,
    lineHeight: 18,
  },
  card: {
    borderRadius: RADII.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: SPACING.lg,
    gap: SPACING.md,
  },
  qrBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 11,
    borderRadius: RADII.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  qrBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  field: {
    gap: 6,
  },
  label: {
    fontSize: 12,
    fontWeight: '500',
  },
  input: {
    borderRadius: RADII.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 14,
  },
  primaryBtn: {
    marginTop: 4,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 13,
    borderRadius: RADII.md,
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: '600',
  },
  pendingCard: {
    alignItems: 'center',
    paddingVertical: SPACING.xl,
  },
  pendingTitle: {
    fontSize: 18,
    fontWeight: '700',
  },
  pendingSub: {
    fontSize: 13,
    textAlign: 'center',
    lineHeight: 19,
  },
  sasBox: {
    paddingHorizontal: 28,
    paddingVertical: 14,
    borderRadius: RADII.md,
    borderWidth: StyleSheet.hairlineWidth,
    marginVertical: SPACING.sm,
  },
  sasText: {
    fontSize: 30,
    fontWeight: '700',
    letterSpacing: 4,
  },
  cancelLink: {
    marginTop: SPACING.sm,
    padding: 8,
  },
  cancelLinkText: {
    fontSize: 13,
  },
  scannerHeader: {
    position: 'absolute',
    top: 56,
    left: 16,
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: 'rgba(0,0,0,0.65)',
    borderRadius: RADII.md,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  scannerTitle: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  scannerClose: {
    padding: 4,
  },
})
