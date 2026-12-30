import React, { useEffect, useState } from 'react'
import { Modal, Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { Camera, Image as ImageIcon, ShieldCheck } from 'lucide-react-native'
import { useTheme } from '@/theme/ThemeProvider'
import { RADII, SPACING } from '@/theme/tokens'
import {
  PERMISSION_NOTICE_ITEMS,
  PERMISSION_NOTICE_STORAGE_KEY,
  shouldShowPermissionNotice,
} from '@/utils/permissionNotice'

export function PermissionNoticeModal() {
  const { colors } = useTheme()
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (Platform.OS !== 'android') return
    let cancelled = false
    void (async () => {
      try {
        const stored = await AsyncStorage.getItem(PERMISSION_NOTICE_STORAGE_KEY)
        if (cancelled) return
        if (shouldShowPermissionNotice({ platform: Platform.OS, acknowledged: stored === '1' })) {
          setVisible(true)
        }
      } catch {
        // fail-open: never block app usage if AsyncStorage fails
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const handleConfirm = () => {
    setVisible(false)
    void AsyncStorage.setItem(PERMISSION_NOTICE_STORAGE_KEY, '1').catch(() => {})
  }

  if (!visible) return null

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={handleConfirm}
    >
      <View style={styles.backdrop}>
        <View
          style={[
            styles.card,
            { backgroundColor: colors.surface, borderColor: colors.borderStrong },
          ]}
        >
          <View style={styles.header}>
            <View
              style={[
                styles.iconBadge,
                { backgroundColor: colors.surfaceElevated, borderColor: colors.border },
              ]}
            >
              <ShieldCheck size={22} color={colors.accent} />
            </View>
            <Text style={[styles.title, { color: colors.text }]}>앱 접근권한 안내</Text>
            <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
              Dasfolio는 서비스 이용에 필요한 경우에만 아래 권한을 요청합니다.
            </Text>
          </View>

          <View style={[styles.section, { borderTopColor: colors.border }]}>
            <Text style={[styles.sectionTitle, { color: colors.textSecondary }]}>
              필수 접근권한
            </Text>
            <Text style={[styles.noneText, { color: colors.textMuted }]}>없음</Text>
          </View>

          <View style={[styles.section, { borderTopColor: colors.border }]}>
            <Text style={[styles.sectionTitle, { color: colors.textSecondary }]}>
              선택 접근권한
            </Text>
            <View style={styles.itemList}>
              {PERMISSION_NOTICE_ITEMS.map((item) => (
                <View key={item.id} style={styles.itemRow}>
                  <View
                    style={[
                      styles.itemIcon,
                      { backgroundColor: colors.surfaceElevated },
                    ]}
                  >
                    {item.id === 'camera' ? (
                      <Camera size={16} color={colors.text} />
                    ) : (
                      <ImageIcon size={16} color={colors.text} />
                    )}
                  </View>
                  <View style={styles.itemText}>
                    <Text style={[styles.itemName, { color: colors.text }]}>{item.name}</Text>
                    <Text style={[styles.itemPurpose, { color: colors.textSecondary }]}>
                      {item.purpose}
                    </Text>
                  </View>
                </View>
              ))}
            </View>
          </View>

          <Text style={[styles.legalNote, { color: colors.textMuted }]}>
            선택 접근권한은 동의하지 않으셔도 앱의 기본 사진 열람·검색 기능을 이용하실 수
            있으며, 해당 기능을 처음 사용할 때 별도로 동의를 요청합니다. 권한은 기기 설정에서
            언제든 변경할 수 있습니다.
          </Text>

          <Pressable
            onPress={handleConfirm}
            accessibilityRole="button"
            accessibilityLabel="확인"
            style={[styles.confirmBtn, { backgroundColor: colors.accent }]}
          >
            <Text style={styles.confirmBtnText}>확인</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.62)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 20,
  },
  card: {
    width: '100%',
    maxWidth: 380,
    borderRadius: RADII.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 20,
    gap: 14,
  },
  header: {
    alignItems: 'center',
    gap: 6,
  },
  iconBadge: {
    width: 44,
    height: 44,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 2,
  },
  title: {
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 19,
    textAlign: 'center',
  },
  section: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 12,
    gap: 8,
  },
  sectionTitle: {
    fontSize: 12.5,
    fontWeight: '700',
  },
  noneText: {
    fontSize: 13,
  },
  itemList: {
    gap: 10,
  },
  itemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  itemIcon: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  itemText: {
    flex: 1,
    gap: 2,
  },
  itemName: {
    fontSize: 14,
    fontWeight: '600',
  },
  itemPurpose: {
    fontSize: 12.5,
    lineHeight: 17,
  },
  legalNote: {
    fontSize: 11.5,
    lineHeight: 17,
  },
  confirmBtn: {
    height: 44,
    borderRadius: RADII.md,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: SPACING.xs,
  },
  confirmBtnText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '700',
  },
})
