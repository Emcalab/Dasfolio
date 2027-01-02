import React from 'react'
import { Modal, Pressable, ScrollView, Share, StyleSheet, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { AlertTriangle, RefreshCw, Share2, X } from 'lucide-react-native'
import { persistJsCrashReport } from '@/utils/crashReporter'
import { RADII, SPACING } from '@/theme/tokens'

interface CrashReportModalProps {
  visible: boolean
  report: string
  onDismiss: () => void
}

export function CrashReportModal({ visible, report, onDismiss }: CrashReportModalProps) {
  const handleShare = async () => {
    try {
      await Share.share({
        title: 'Dasfolio 오류 리포트',
        message: report,
      })
    } catch {
      // ignore cancelled share
    }
  }

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onDismiss}>
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <View style={styles.header}>
            <View style={styles.iconWrap}>
              <AlertTriangle size={20} color="#F59E0B" />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>이전 실행 중 비정상 종료가 감지되었습니다</Text>
              <Text style={styles.subtitle}>
                외부 서버로 전송되지 않으며, 아래 로그를 공유해 주시면 원인을 바로 수정할 수 있습니다.
              </Text>
            </View>
          </View>

          <ScrollView style={styles.logBox} contentContainerStyle={styles.logContent}>
            <Text selectable style={styles.logText}>
              {report}
            </Text>
          </ScrollView>

          <View style={styles.actions}>
            <Pressable onPress={onDismiss} style={[styles.btn, styles.btnSecondary]}>
              <X size={16} color="#E4E4E7" />
              <Text style={styles.btnSecondaryText}>닫기</Text>
            </Pressable>
            <Pressable onPress={() => void handleShare()} style={[styles.btn, styles.btnPrimary]}>
              <Share2 size={16} color="#09090B" />
              <Text style={styles.btnPrimaryText}>오류 내용 공유/복사</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  )
}

interface BoundaryProps {
  children: React.ReactNode
}

interface BoundaryState {
  errorReport: string | null
}

export class CrashErrorBoundary extends React.Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { errorReport: null }

  static getDerivedStateFromError(error: Error): BoundaryState {
    return {
      errorReport: `${error?.name || 'Error'}: ${error?.message || String(error)}\n\n${error?.stack || ''}`,
    }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    void persistJsCrashReport('React Render', error, info.componentStack || undefined).then(
      (formatted) => {
        this.setState({ errorReport: formatted })
      },
    )
  }

  render() {
    if (!this.state.errorReport) {
      return this.props.children
    }
    const report = this.state.errorReport
    return (
      <SafeAreaView style={styles.fallbackRoot}>
        <View style={styles.card}>
          <View style={styles.header}>
            <View style={styles.iconWrap}>
              <AlertTriangle size={20} color="#EF4444" />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>화면 표시 중 오류가 발생했습니다</Text>
              <Text style={styles.subtitle}>
                아래 오류 내용을 공유/복사해 주시면 바로 해결해 드리겠습니다.
              </Text>
            </View>
          </View>
          <ScrollView style={styles.logBox} contentContainerStyle={styles.logContent}>
            <Text selectable style={styles.logText}>
              {report}
            </Text>
          </ScrollView>
          <View style={styles.actions}>
            <Pressable
              onPress={() => this.setState({ errorReport: null })}
              style={[styles.btn, styles.btnSecondary]}
            >
              <RefreshCw size={16} color="#E4E4E7" />
              <Text style={styles.btnSecondaryText}>다시 시도</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                void Share.share({ title: 'Dasfolio 오류 리포트', message: report }).catch(
                  () => undefined,
                )
              }}
              style={[styles.btn, styles.btnPrimary]}
            >
              <Share2 size={16} color="#09090B" />
              <Text style={styles.btnPrimaryText}>오류 내용 공유/복사</Text>
            </Pressable>
          </View>
        </View>
      </SafeAreaView>
    )
  }
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.72)',
    justifyContent: 'center',
    padding: SPACING.md,
  },
  fallbackRoot: {
    flex: 1,
    backgroundColor: '#0A0A0C',
    justifyContent: 'center',
    padding: SPACING.md,
  },
  card: {
    backgroundColor: '#18181B',
    borderRadius: RADII.lg,
    borderWidth: 1,
    borderColor: '#27272A',
    padding: SPACING.md,
    maxHeight: '82%',
    gap: SPACING.sm,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: SPACING.sm,
  },
  iconWrap: {
    width: 36,
    height: 36,
    borderRadius: RADII.md,
    backgroundColor: '#27272A',
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    color: '#FAFAFA',
    fontSize: 15,
    fontWeight: '700',
  },
  subtitle: {
    color: '#A1A1AA',
    fontSize: 12,
    lineHeight: 17,
    marginTop: 3,
  },
  logBox: {
    backgroundColor: '#09090B',
    borderRadius: RADII.md,
    borderWidth: 1,
    borderColor: '#27272A',
    maxHeight: 280,
  },
  logContent: {
    padding: SPACING.sm,
  },
  logText: {
    color: '#D4D4D8',
    fontSize: 11,
    lineHeight: 16,
    fontFamily: 'monospace',
  },
  actions: {
    flexDirection: 'row',
    gap: SPACING.sm,
    marginTop: 4,
  },
  btn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 11,
    borderRadius: RADII.md,
  },
  btnSecondary: {
    backgroundColor: '#27272A',
  },
  btnSecondaryText: {
    color: '#E4E4E7',
    fontSize: 13,
    fontWeight: '600',
  },
  btnPrimary: {
    backgroundColor: '#FAFAFA',
  },
  btnPrimaryText: {
    color: '#09090B',
    fontSize: 13,
    fontWeight: '700',
  },
})
