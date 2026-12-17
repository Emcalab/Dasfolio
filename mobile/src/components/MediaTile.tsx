import React from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { Image } from 'expo-image'
import { Check, Flag, Heart, Layers } from 'lucide-react-native'
import type { MobileMediaItem } from '@contracts/types'
import { formatDuration } from '@contracts/types'
import { buildMediaImageSource } from '@/api/client'
import { useTheme } from '@/theme/ThemeProvider'
import { TABULAR_NUMS } from '@/theme/tokens'

export function MediaTile({
  item,
  size,
  selected,
  selectionMode,
  onPress,
  onLongPress,
}: {
  item: MobileMediaItem
  size: number
  selected?: boolean
  selectionMode?: boolean
  onPress: () => void
  onLongPress?: () => void
}) {
  const { colors } = useTheme()
  const source = buildMediaImageSource('thumb', item.id, item.updated_at)
  const durationLabel = item.media_type === 'video' ? formatDuration(item.duration_sec) : ''
  const rawLabel =
    item.media_type === 'raw'
      ? (item.ext || 'RAW').replace(/^\./, '').toUpperCase()
      : item.pair_group_id
        ? 'RAW+JPG'
        : ''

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
        recyclingKey={String(item.id)}
      />

      {rawLabel ? (
        <View style={[styles.topRightBadge, { backgroundColor: colors.badgeBg }]}>
          <Text style={[styles.badgeText, { color: colors.badgeText }]}>{rawLabel}</Text>
        </View>
      ) : null}

      {(item.stack_count ?? 0) > 1 && (
        <View accessibilityLabel={`사진 ${item.stack_count}장 묶음`}
          style={[styles.bottomRightBadge, { backgroundColor: 'rgba(0,0,0,0.72)', flexDirection: 'row', alignItems: 'center', gap: 3 }]}>
          <Layers color="#fff" size={13} />
          <Text style={[styles.badgeText, TABULAR_NUMS, { color: '#fff' }]}>{item.stack_count}장</Text>
        </View>
      )}

      {durationLabel ? (
        <View style={[styles.bottomRightBadge, { backgroundColor: colors.badgeBg }]}>
          <Text style={[styles.badgeText, TABULAR_NUMS, { color: colors.badgeText }]}>
            {durationLabel}
          </Text>
        </View>
      ) : null}

      <View style={styles.bottomLeftRow}>
        {item.favorite ? <Heart size={12} color="#FFFFFF" fill="#FFFFFF" /> : null}
        {item.pick_flag === 'pick' ? <Flag size={11} color={colors.positive} fill={colors.positive} /> : null}
      </View>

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
}

const styles = StyleSheet.create({
  wrap: {
    overflow: 'hidden',
    position: 'relative',
  },
  img: {
    width: '100%',
    height: '100%',
  },
  topRightBadge: {
    position: 'absolute',
    top: 5,
    right: 5,
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 4,
  },
  bottomRightBadge: {
    position: 'absolute',
    bottom: 5,
    right: 5,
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
    bottom: 6,
    left: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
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
