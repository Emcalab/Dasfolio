import React from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { MobileWorkspaceMode } from '@contracts/types'
import { useSessionStore } from '@/store/sessionStore'
import { useTheme } from '@/theme/ThemeProvider'
import { RADII, SPACING } from '@/theme/tokens'

export type WorkspaceSwitcherKind = 'albums' | 'photos' | 'people' | 'general'

const LABELS: Record<WorkspaceSwitcherKind, { shared: string; personalPrefix: string }> = {
  albums: { shared: '공유 앨범', personalPrefix: '내 앨범' },
  photos: { shared: '공유 사진', personalPrefix: '내 사진' },
  people: { shared: '공유 인물', personalPrefix: '내 인물' },
  general: { shared: '공유', personalPrefix: '내 보관함' },
}

export function formatPersonalWorkspaceLabel(
  kind: WorkspaceSwitcherKind,
  roleName?: string | null,
): string {
  const prefix = LABELS[kind].personalPrefix
  const clean = (roleName || '').trim()
  return clean ? `${prefix} (${clean})` : prefix
}

interface WorkspaceSwitcherProps {
  kind: WorkspaceSwitcherKind
  value: MobileWorkspaceMode
  onChange: (next: MobileWorkspaceMode) => void
}

export function WorkspaceSwitcher({ kind, value, onChange }: WorkspaceSwitcherProps) {
  const { colors } = useTheme()
  const meta = useSessionStore((s) => s.meta)
  if (!meta?.roleId) return null

  const sharedLabel = LABELS[kind].shared
  const personalLabel = formatPersonalWorkspaceLabel(kind, meta.roleName)

  return (
    <View
      style={[
        styles.bar,
        { backgroundColor: colors.surfaceElevated, borderColor: colors.border },
      ]}
      accessibilityRole="tablist"
    >
      <Pressable
        accessibilityRole="tab"
        accessibilityState={{ selected: value === 'shared' }}
        onPress={() => onChange('shared')}
        style={[
          styles.tab,
          value === 'shared' && { backgroundColor: colors.accent },
        ]}
      >
        <Text
          numberOfLines={1}
          style={[
            styles.tabText,
            { color: value === 'shared' ? '#FFFFFF' : colors.textSecondary },
          ]}
        >
          {sharedLabel}
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="tab"
        accessibilityState={{ selected: value === 'personal' }}
        onPress={() => onChange('personal')}
        style={[
          styles.tab,
          value === 'personal' && { backgroundColor: colors.accent },
        ]}
      >
        <Text
          numberOfLines={1}
          style={[
            styles.tabText,
            { color: value === 'personal' ? '#FFFFFF' : colors.textSecondary },
          ]}
        >
          {personalLabel}
        </Text>
      </Pressable>
    </View>
  )
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    borderRadius: RADII.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 3,
    marginHorizontal: SPACING.md,
    marginBottom: SPACING.sm,
    gap: 4,
  },
  tab: {
    flex: 1,
    paddingVertical: 7,
    paddingHorizontal: 10,
    borderRadius: RADII.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabText: {
    fontSize: 13,
    fontWeight: '600',
  },
})
