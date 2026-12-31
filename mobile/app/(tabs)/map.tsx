import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { router } from 'expo-router'
import { Image } from 'expo-image'
import { useQuery } from '@tanstack/react-query'
import * as Haptics from 'expo-haptics'
import {
  Camera as CameraIcon,
  Globe,
  Maximize2,
  Navigation,
  X,
} from 'lucide-react-native'
import {
  Camera,
  type CameraRef,
  GeoJSONSource,
  Images,
  Layer,
  Map as MapLibreMap,
  type MapRef,
  type ViewStateChangeEvent,
} from '@maplibre/maplibre-react-native'
import type { MobileFilter, MobileMapCluster, MobileMapCountry } from '@contracts/types'
import { buildMediaImageSource, mobileApi } from '@/api/client'
import { WorkspaceSwitcher } from '@/components/WorkspaceSwitcher'
import { useSessionStore } from '@/store/sessionStore'
import { useViewerStore } from '@/store/viewerStore'
import { useTheme } from '@/theme/ThemeProvider'
import { RADII, SPACING, TABULAR_NUMS } from '@/theme/tokens'

const MAP_STYLES = {
  dark: 'https://tiles.openfreemap.org/styles/dark',
  light: 'https://tiles.openfreemap.org/styles/liberty',
} as const

type GpsFilter = 'all' | 'exif' | 'inferred_folder' | 'ai_estimated'

const GPS_FILTERS: ReadonlyArray<{ key: GpsFilter; label: string; dot?: string }> = [
  { key: 'all', label: '전체' },
  { key: 'exif', label: 'GPS', dot: '#FF453A' },
  { key: 'inferred_folder', label: '폴더추정', dot: '#30D158' },
  { key: 'ai_estimated', label: 'AI추정', dot: '#BF5AF2' },
]

function formatCompactCount(n: number): string {
  if (n >= 10000) return `${(n / 1000).toFixed(0)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function sourceLabel(src: string): string {
  if (src === 'inferred_folder') return '폴더 추정'
  if (src === 'ai_estimated') return 'AI 추정'
  return 'GPS'
}

interface ViewportQuery {
  north?: number
  south?: number
  east?: number
  west?: number
  zoom: number
}

const SOURCE_ID = 'dasfolio-clusters'

const FLAG_PIN_IMAGES = {
  flag_exif: require('../../assets/map-pins/flag-exif.png'),
  flag_folder: require('../../assets/map-pins/flag-folder.png'),
  flag_ai: require('../../assets/map-pins/flag-ai.png'),
  flag_selected: require('../../assets/map-pins/flag-selected.png'),
} as const

export default function MapScreen() {
  const { colors } = useTheme()
  const resolved = colors.mode
  const meta = useSessionStore((s) => s.meta)
  const openCollection = useViewerStore((s) => s.openCollection)
  const [workspace, setWorkspace] = useState<'shared' | 'personal'>('shared')
  const effWorkspace = meta?.roleId ? workspace : 'shared'
  const workspaceScope = `${effWorkspace}:${meta?.roleId || 'owner'}`

  const mapRef = useRef<MapRef>(null)
  const cameraRef = useRef<CameraRef>(null)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const didInitialFitRef = useRef(false)

  const [viewport, setViewport] = useState<ViewportQuery>({ zoom: 2.2 })
  const [gpsFilter, setGpsFilter] = useState<GpsFilter>('all')
  const [selectedCluster, setSelectedCluster] = useState<MobileMapCluster | null>(null)

  const queryParams = useMemo(
    () => ({
      workspace: effWorkspace,
      north: viewport.north,
      south: viewport.south,
      east: viewport.east,
      west: viewport.west,
      zoom: viewport.zoom,
      gps_source: gpsFilter === 'all' ? undefined : gpsFilter,
      stack_pairs: true,
    }),
    [effWorkspace, viewport, gpsFilter],
  )

  const mapQuery = useQuery({
    queryKey: ['mobile-map-clusters', workspaceScope, queryParams],
    queryFn: () => mobileApi.getMapClusters(queryParams),
    placeholderData: (prev) => prev,
  })

  const data = mapQuery.data
  const clusters = data?.clusters ?? []
  const summary = data?.summary

  const fitAllBounds = useCallback(() => {
    const b = summary?.bounds
    if (!b || !cameraRef.current) return
    const latSpan = Math.abs(b.max_lat - b.min_lat)
    const lonSpan = Math.abs(b.max_lon - b.min_lon)
    if (latSpan < 0.02 && lonSpan < 0.02) {
      cameraRef.current.flyTo({
        center: [b.min_lon, b.min_lat],
        zoom: 11,
        duration: 500,
      })
      return
    }
    cameraRef.current.fitBounds([b.min_lon, b.min_lat, b.max_lon, b.max_lat], {
      padding: { top: 130, right: 44, bottom: 160, left: 44 },
      duration: 550,
    })
  }, [summary?.bounds])

  useEffect(() => {
    if (!didInitialFitRef.current && summary?.bounds) {
      didInitialFitRef.current = true
      const timer = setTimeout(() => fitAllBounds(), 320)
      return () => clearTimeout(timer)
    }
  }, [summary?.bounds, fitAllBounds])

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [])

  const handleRegionDidChange = useCallback(
    (e: { nativeEvent: ViewStateChangeEvent }) => {
      const { bounds, zoom } = e.nativeEvent
      if (!bounds || bounds.length < 4) return
      const [west, south, east, north] = bounds
      if (debounceRef.current) clearTimeout(debounceRef.current)
      debounceRef.current = setTimeout(() => {
        setViewport({
          west: Math.max(-180, Math.min(180, west)),
          south: Math.max(-90, Math.min(90, south)),
          east: Math.max(-180, Math.min(180, east)),
          north: Math.max(-90, Math.min(90, north)),
          zoom: Math.max(0, Math.min(20, Number(zoom.toFixed(2)))),
        })
      }, 240)
    },
    [],
  )

  const clusterById = useMemo(() => {
    const m = new Map<string, MobileMapCluster>()
    for (const c of clusters) m.set(c.id, c)
    return m
  }, [clusters])

  const clustersGeoJson = useMemo<GeoJSON.FeatureCollection<GeoJSON.Point>>(
    () => ({
      type: 'FeatureCollection',
      features: clusters.map((c) => {
        const isSel = selectedCluster?.id === c.id
        const tone = isSel
          ? 'selected'
          : c.primary_gps_source === 'inferred_folder'
            ? 'inferred_folder'
            : c.primary_gps_source === 'ai_estimated'
              ? 'ai_estimated'
              : 'exif'
        return {
          type: 'Feature',
          id: c.id,
          geometry: {
            type: 'Point',
            coordinates: [c.lon, c.lat],
          },
          properties: {
            cluster_id: c.id,
            count: c.count,
            label: formatCompactCount(c.count),
            tone,
          },
        }
      }),
    }),
    [clusters, selectedCluster?.id],
  )

  function openClusterPhotos(cluster: MobileMapCluster) {
    const padLat = Math.max(0.002, (cluster.max_lat - cluster.min_lat) * 0.08)
    const padLon = Math.max(0.002, (cluster.max_lon - cluster.min_lon) * 0.08)
    const filter: MobileFilter = {
      min_lat: Math.max(-90, cluster.min_lat - padLat),
      max_lat: Math.min(90, cluster.max_lat + padLat),
      min_lon: Math.max(-180, cluster.min_lon - padLon),
      max_lon: Math.min(180, cluster.max_lon + padLon),
      stack_pairs: true,
    }
    if (gpsFilter !== 'all') filter.gps_source = gpsFilter
    openCollection(cluster.place_label, filter, effWorkspace)
    router.push('/collection')
  }

  function zoomToCluster(cluster: MobileMapCluster) {
    if (!cameraRef.current) return
    const latSpan = Math.abs(cluster.max_lat - cluster.min_lat)
    const lonSpan = Math.abs(cluster.max_lon - cluster.min_lon)
    if (latSpan < 0.004 && lonSpan < 0.004) {
      cameraRef.current.flyTo({
        center: [cluster.lon, cluster.lat],
        zoom: Math.max(13, viewport.zoom + 2.5),
        duration: 420,
      })
    } else {
      cameraRef.current.fitBounds(
        [cluster.min_lon, cluster.min_lat, cluster.max_lon, cluster.max_lat],
        {
          padding: { top: 130, right: 48, bottom: 190, left: 48 },
          duration: 450,
        },
      )
    }
  }

  function focusCountry(c: MobileMapCountry) {
    void Haptics.selectionAsync()
    setSelectedCluster(null)
    if (!cameraRef.current) return
    const latSpan = Math.abs(c.max_lat - c.min_lat)
    const lonSpan = Math.abs(c.max_lon - c.min_lon)
    if (latSpan < 0.02 && lonSpan < 0.02) {
      cameraRef.current.flyTo({ center: [c.lon, c.lat], zoom: 9, duration: 500 })
    } else {
      cameraRef.current.fitBounds([c.min_lon, c.min_lat, c.max_lon, c.max_lat], {
        padding: { top: 130, right: 44, bottom: 160, left: 44 },
        duration: 500,
      })
    }
  }

  const mapStyleUrl = resolved === 'dark' ? MAP_STYLES.dark : MAP_STYLES.light

  return (
    <View style={[styles.root, { backgroundColor: colors.bg }]}>
      <MapLibreMap
        ref={mapRef}
        style={styles.map}
        mapStyle={mapStyleUrl}
        logo={false}
        attribution={true}
        attributionPosition={{ bottom: 8, left: 8 }}
        compass={false}
        onRegionDidChange={handleRegionDidChange}
        onPress={() => setSelectedCluster(null)}
      >
        <Camera
          ref={cameraRef}
          initialViewState={{
            center: [127.0, 36.5],
            zoom: 2.2,
          }}
          minZoom={1}
          maxZoom={18}
        />

        <Images images={FLAG_PIN_IMAGES} />

        <GeoJSONSource
          id={SOURCE_ID}
          data={clustersGeoJson}
          onPress={(e) => {
            e.stopPropagation?.()
            const feat = e.nativeEvent.features?.[0]
            const rawId = feat?.properties?.cluster_id ?? feat?.id
            if (rawId != null) {
              const found = clusterById.get(String(rawId))
              if (found) {
                void Haptics.selectionAsync()
                setSelectedCluster(found)
              }
            }
          }}
        >
          {/* GPU-rendered retina flag pill pins matching desktop Web UI (zero JS marker overhead) */}
          <Layer
            id="dasfolio-flags-exif"
            type="symbol"
            source={SOURCE_ID}
            filter={['==', 'tone', 'exif']}
            layout={{
              'icon-image': 'flag_exif',
              'icon-size': 0.34,
              'icon-anchor': 'bottom',
              'icon-allow-overlap': true,
              'icon-ignore-placement': true,
              'text-field': ['get', 'label'],
              'text-font': ['literal', ['Noto Sans Regular']],
              'text-size': 12,
              'text-anchor': 'center',
              'text-offset': [0.85, -2.13],
              'text-allow-overlap': true,
              'text-ignore-placement': true,
            }}
            paint={{
              'text-color': '#F5F5F7',
            }}
          />
          <Layer
            id="dasfolio-flags-folder"
            type="symbol"
            source={SOURCE_ID}
            filter={['==', 'tone', 'inferred_folder']}
            layout={{
              'icon-image': 'flag_folder',
              'icon-size': 0.34,
              'icon-anchor': 'bottom',
              'icon-allow-overlap': true,
              'icon-ignore-placement': true,
              'text-field': ['get', 'label'],
              'text-font': ['literal', ['Noto Sans Regular']],
              'text-size': 12,
              'text-anchor': 'center',
              'text-offset': [0.85, -2.13],
              'text-allow-overlap': true,
              'text-ignore-placement': true,
            }}
            paint={{
              'text-color': '#F5F5F7',
            }}
          />
          <Layer
            id="dasfolio-flags-ai"
            type="symbol"
            source={SOURCE_ID}
            filter={['==', 'tone', 'ai_estimated']}
            layout={{
              'icon-image': 'flag_ai',
              'icon-size': 0.34,
              'icon-anchor': 'bottom',
              'icon-allow-overlap': true,
              'icon-ignore-placement': true,
              'text-field': ['get', 'label'],
              'text-font': ['literal', ['Noto Sans Regular']],
              'text-size': 12,
              'text-anchor': 'center',
              'text-offset': [0.85, -2.13],
              'text-allow-overlap': true,
              'text-ignore-placement': true,
            }}
            paint={{
              'text-color': '#F5F5F7',
            }}
          />
          <Layer
            id="dasfolio-flags-selected"
            type="symbol"
            source={SOURCE_ID}
            filter={['==', 'tone', 'selected']}
            layout={{
              'icon-image': 'flag_selected',
              'icon-size': 0.37,
              'icon-anchor': 'bottom',
              'icon-allow-overlap': true,
              'icon-ignore-placement': true,
              'text-field': ['get', 'label'],
              'text-font': ['literal', ['Noto Sans Regular']],
              'text-size': 12.5,
              'text-anchor': 'center',
              'text-offset': [0.89, -2.23],
              'text-allow-overlap': true,
              'text-ignore-placement': true,
            }}
            paint={{
              'text-color': '#FFFFFF',
            }}
          />
        </GeoJSONSource>
      </MapLibreMap>

      {/* Top Overlay Controls */}
      <SafeAreaView edges={['top']} pointerEvents="box-none" style={styles.topOverlay}>
        <WorkspaceSwitcher
          kind="general"
          value={effWorkspace}
          onChange={(next) => {
            if (next !== effWorkspace) {
              setSelectedCluster(null)
              setWorkspace(next)
            }
          }}
        />
        <View style={styles.topBar}>
          <View
            style={[
              styles.summaryPill,
              { backgroundColor: colors.surface + 'EE', borderColor: colors.borderStrong },
            ]}
          >
            <Globe size={14} color={colors.textSecondary} />
            <Text style={[styles.summaryText, { color: colors.text }]}>
              {summary
                ? `${summary.total_geotagged.toLocaleString()}장 · ${summary.country_count}개국`
                : '지도 불러오는 중…'}
            </Text>
            {mapQuery.isFetching ? (
              <ActivityIndicator size="small" color={colors.textSecondary} style={{ marginLeft: 4 }} />
            ) : null}
          </View>

          <Pressable
            onPress={fitAllBounds}
            style={[
              styles.iconPill,
              { backgroundColor: colors.surface + 'EE', borderColor: colors.borderStrong },
            ]}
          >
            <Maximize2 size={15} color={colors.text} />
          </Pressable>
        </View>

        {/* GPS Source Filter Pills */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.filterRow}
        >
          {GPS_FILTERS.map((f) => {
            const active = gpsFilter === f.key
            return (
              <Pressable
                key={f.key}
                onPress={() => {
                  void Haptics.selectionAsync()
                  setGpsFilter(f.key)
                  setSelectedCluster(null)
                }}
                style={[
                  styles.filterChip,
                  {
                    backgroundColor: active ? colors.text : colors.surface + 'E8',
                    borderColor: active ? colors.text : colors.borderStrong,
                  },
                ]}
              >
                {f.dot ? <View style={[styles.dot, { backgroundColor: f.dot }]} /> : null}
                <Text
                  style={[
                    styles.filterChipText,
                    { color: active ? colors.bg : colors.text },
                  ]}
                >
                  {f.label}
                </Text>
              </Pressable>
            )
          })}
        </ScrollView>
      </SafeAreaView>

      {/* Bottom Selected Cluster Card OR Top Countries Strip */}
      <View pointerEvents="box-none" style={styles.bottomOverlay}>
        {selectedCluster ? (
          <View
            style={[
              styles.clusterCard,
              { backgroundColor: colors.surface + 'F5', borderColor: colors.borderStrong },
            ]}
          >
            <View style={styles.clusterTop}>
              <Image
                source={buildMediaImageSource('thumb', selectedCluster.cover_media_id, undefined, effWorkspace, meta?.roleId)}
                style={[styles.clusterThumb, { backgroundColor: colors.surfaceElevated }]}
                contentFit="cover"
              />
              <View style={styles.clusterInfo}>
                <View style={styles.clusterHeaderRow}>
                  <Text numberOfLines={1} style={[styles.clusterTitle, { color: colors.text }]}>
                    {selectedCluster.place_label}
                  </Text>
                  <Pressable onPress={() => setSelectedCluster(null)} hitSlop={8}>
                    <X size={18} color={colors.textSecondary} />
                  </Pressable>
                </View>
                <Text style={[styles.clusterMeta, { color: colors.textSecondary }]}>
                  {selectedCluster.count.toLocaleString()}장 · {sourceLabel(selectedCluster.primary_gps_source)}
                </Text>
                <View style={styles.clusterActions}>
                  <Pressable
                    onPress={() => openClusterPhotos(selectedCluster)}
                    style={[styles.primaryBtn, { backgroundColor: colors.text }]}
                  >
                    <CameraIcon size={14} color={colors.bg} />
                    <Text style={[styles.primaryBtnText, { color: colors.bg }]}>
                      사진 보기
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => zoomToCluster(selectedCluster)}
                    style={[
                      styles.secondaryBtn,
                      { backgroundColor: colors.surfaceElevated, borderColor: colors.borderStrong },
                    ]}
                  >
                    <Navigation size={14} color={colors.text} />
                    <Text style={[styles.secondaryBtnText, { color: colors.text }]}>확대</Text>
                  </Pressable>
                </View>
              </View>
            </View>
          </View>
        ) : summary && summary.top_countries.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.countriesRow}
          >
            {summary.top_countries.map((c) => (
              <Pressable
                key={c.country}
                onPress={() => focusCountry(c)}
                onLongPress={() => {
                  openCollection(c.country, { place_country: c.country, stack_pairs: true }, effWorkspace)
                  router.push('/collection')
                }}
                style={[
                  styles.countryChip,
                  { backgroundColor: colors.surface + 'EE', borderColor: colors.borderStrong },
                ]}
              >
                <Text style={[styles.countryName, { color: colors.text }]}>{c.country}</Text>
                <Text style={[styles.countryCount, { color: colors.textSecondary }]}>
                  {c.count.toLocaleString()}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        ) : !mapQuery.isLoading ? (
          <View
            style={[
              styles.emptyPill,
              { backgroundColor: colors.surface + 'EE', borderColor: colors.borderStrong },
            ]}
          >
            <Text style={[styles.countryCount, { color: colors.textSecondary }]}>
              위치 정보가 있는 사진이 아직 없습니다.
            </Text>
          </View>
        ) : null}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  map: {
    flex: 1,
  },
  topOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    paddingHorizontal: SPACING.md,
    gap: 8,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 4,
  },
  summaryPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: RADII.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  summaryText: {
    fontSize: 13,
    fontWeight: '600',
    ...TABULAR_NUMS,
  },
  iconPill: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterRow: {
    gap: 6,
    paddingRight: SPACING.md,
  },
  filterChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: RADII.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  filterChipText: {
    fontSize: 12,
    fontWeight: '600',
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  bottomOverlay: {
    position: 'absolute',
    bottom: 16,
    left: 0,
    right: 0,
  },
  countriesRow: {
    paddingHorizontal: SPACING.md,
    gap: 8,
  },
  countryChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: RADII.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  countryName: {
    fontSize: 13,
    fontWeight: '600',
  },
  countryCount: {
    fontSize: 12,
    ...TABULAR_NUMS,
  },
  emptyPill: {
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: RADII.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  clusterCard: {
    marginHorizontal: SPACING.md,
    padding: 12,
    borderRadius: RADII.lg,
    borderWidth: StyleSheet.hairlineWidth,
  },
  clusterTop: {
    flexDirection: 'row',
    gap: 12,
  },
  clusterThumb: {
    width: 72,
    height: 72,
    borderRadius: RADII.md,
  },
  clusterInfo: {
    flex: 1,
    justifyContent: 'space-between',
    gap: 4,
  },
  clusterHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  clusterTitle: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
  },
  clusterMeta: {
    fontSize: 12,
    ...TABULAR_NUMS,
  },
  clusterActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 4,
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: RADII.sm,
  },
  primaryBtnText: {
    fontSize: 12,
    fontWeight: '600',
  },
  secondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: RADII.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  secondaryBtnText: {
    fontSize: 12,
    fontWeight: '500',
  },
})
