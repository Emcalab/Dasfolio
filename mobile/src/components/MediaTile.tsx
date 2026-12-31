import React from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { Image } from 'expo-image'
import { Check, Cloud, CloudCheck, CloudOff, Flag, Heart, Layers } from 'lucide-react-native'
import type { MobileMediaItem, MobileWorkspaceMode } from '@contracts/types'
import { formatDuration } from '@contracts/types'
import { buildMediaImageSource } from '@/api/client'
import { useBackupBadgeStore } from '@/store/backupBadgeStore'
import { useBackupStore } from '@/store/backupStore'
import { useSessionStore } from '@/store/sessionStore'
import { useTheme } from '@/theme/ThemeProvider'
import { TABULAR_NUMS } from '@/theme/tokens'

export const MediaTile = React.memo(function MediaTile({
  item,
  size,
  selected,
  selectionMode,
  workspace = 'shared',
  onPress,
  onLongPress,
}: {
  item: MobileMediaItem
  size: number
  selected?: boolean
  selectionMode?: boolean
  workspace?: MobileWorkspaceMode
  onPress: () => void
  onLongPress?: () => void
}) {
  const { colors } = useTheme()
  const meta = useSessionStore((s) => s.meta)
  const isOwner = meta?.preset === 'owner'
  const showBackupBadge = useBackupStore((s) => s.prefs.showBackedUpBadge)
  // Per-media_id granular selector: only this tile re-renders if its own badge changes!
  const backupBadge = useBackupBadgeStore((s) => s.badgesByMediaId[item.id])

  const source = buildMediaImageSource('thumb', item.id, item.updated_at, workspace, meta?.roleId)
  const durationLabel = item.media_type === 'video' ? formatDuration(item.duration_sec) : ''
  const rawLabel =
    item.media_type === 'raw'
      ? (item.ext || 'RAW').replace(/^\./, '').toUpperCase()
      : item.pair_group_id
        ? 'RAW+JPG'
        : ''

  const badgeMatchesWorkspace =
    !meta?.debugImpersonating &&
    ((workspace === 'shared' && isOwner && !meta?.roleId) ||
      (workspace === 'personal' && Boolean(meta?.roleId)))
  const showBadgePill =
    badgeMatchesWorkspace && showBackupBadge && backupBadge && backupBadge.kind !== 'none'
  const compactTile = size < 108

  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      delayLongPress={260}
      style={[
        styles.wrap,
        {
          width: size,
          height: size,
          backgroundColor: colors.surfaceElevated,
        },
      ]}
    >
      <Image
        source={source}
        style={styles.img}
        contentFit="cover"
        transition={120}
        recyclingKey={`${workspace}:${meta?.roleId || 'owner'}:${item.id}`}
      />

      {rawLabel || (item.stack_count ?? 0) > 1 ? (
        <View style={styles.topRightRow}>
          {rawLabel ? (
            <View style={[styles.cornerBadge, { backgroundColor: colors.badgeBg }]}>
              <Text style={[styles.badgeText, { color: colors.badgeText }]}>{rawLabel}</Text>
            </View>
          ) : null}
          {(item.stack_count ?? 0) > 1 ? (
            <View
              accessibilityLabel={`사진 ${item.stack_count}장 묶음`}
              style={[
                styles.cornerBadge,
                { backgroundColor: 'rgba(0,0,0,0.72)', flexDirection: 'row', alignItems: 'center', gap: 2 },
              ]}
            >
              <Layers color="#fff" size={11} />
              <Text style={[styles.badgeText, TABULAR_NUMS, { color: '#fff' }]}>{item.stack_count}장</Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {durationLabel || item.favorite || item.pick_flag === 'pick' ? (
        <View style={styles.bottomRightRow}>
          {item.favorite ? <Heart size={11} color="#FFFFFF" fill="#FFFFFF" /> : null}
          {item.pick_flag === 'pick' ? <Flag size={10} color={colors.positive} fill={colors.positive} /> : null}
          {durationLabel ? (
            <View style={[styles.cornerBadge, { backgroundColor: colors.badgeBg }]}>
              <Text style={[styles.badgeText, TABULAR_NUMS, { color: colors.badgeText }]}>
                {durationLabel}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {showBadgePill ? (
        <View style={styles.bottomLeftRow}>
          <View
            accessibilityLabel={
              backupBadge.kind === 'backed_up'
                ? '이 기기에서 백업됨'
                : backupBadge.label || '백업 상태'
            }
            style={[
              styles.backupPill,
              backupBadge.kind === 'backed_up'
                ? styles.backupPillOk
                : backupBadge.kind === 'partial'
                  ? styles.backupPillPartial
                  : styles.backupPillOffline,
            ]}
          >
            {backupBadge.kind === 'backed_up' ? (
              <CloudCheck size={10} color="#FFFFFF" strokeWidth={2.4} />
            ) : backupBadge.kind === 'partial' ? (
              <Cloud size={10} color="#FFFFFF" strokeWidth={2.3} />
            ) : (
              <CloudOff size={10} color="#E5E7EB" strokeWidth={2.2} />
            )}
            {!compactTile ? (
              <Text style={[styles.backupPillText, TABULAR_NUMS]} numberOfLines={1}>
                {backupBadge.kind === 'backed_up'
                  ? '백업됨'
                  : backupBadge.label || (backupBadge.kind === 'partial' ? '부분' : '미확인')}
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}

      {selectionMode ? (
        <View
          style={[
            styles.selectOverlay,
            selected ? { backgroundColor: 'rgba(10, 132, 255, 0.22)' } : null,
          ]}
        >
          <View
            style={[
              styles.checkCircle,
              selected
                ? { backgroundColor: colors.accent, borderColor: colors.accent }
                : { backgroundColor: 'rgba(0,0,0,0.4)', borderColor: 'rgba(255,255,255,0.75)' },
            ]}
          >
            {selected ? <Check size={12} color="#FFFFFF" strokeWidth={3} /> : null}
          </View>
        </View>
      ) : null}
    </Pressable>
  )
})

const styles = StyleSheet.create({
  wrap: {
    overflow: 'hidden',
    position: 'relative',
  },
  img: {
    width: '100%',
    height: '100%',
  },
  topRightRow: {
    position: 'absolute',
    top: 5,
    right: 5,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  bottomRightRow: {
    position: 'absolute',
    bottom: 5,
    right: 5,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  cornerBadge: {
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 4,
  },
  badgeText: {
    fontSize: 9,
    fontWeight: '600',
    letterSpacing: 0.2,
  },
  bottomLeftRow: {
    position: 'absolute',
    bottom: 5,
    left: 5,
    flexDirection: 'row',
    alignItems: 'center',
    maxWidth: '58%',
  },
  backupPill: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 1,
    gap: 3,
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 999,
  },
  backupPillOk: {
    backgroundColor: 'rgba(16, 145, 92, 0.88)',
  },
  backupPillPartial: {
    backgroundColor: 'rgba(217, 119, 6, 0.90)',
  },
  backupPillOffline: {
    backgroundColor: 'rgba(17, 24, 39, 0.78)',
  },
  backupPillText: {
    color: '#FFFFFF',
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: -0.1,
  },
  selectOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    padding: 6,
    alignItems: 'flex-start',
    justifyContent: 'flex-start',
  },
  checkCircle: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
