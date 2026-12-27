import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as maplibregl from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'
import {
  Briefcase,
  Compass,
  ExternalLink,
  Flag,
  Flame,
  Globe,
  Heart,
  Image as ImageIcon,
  Layers,
  Map as MapIcon,
  MapPin,
  Maximize2,
  Minus,
  Plus,
  Sparkles,
  X,
} from 'lucide-react'
import { api } from '../api'
import type {
  MapBasemapStyle,
  MapClusterItem,
  MapClustersPayload,
  MapMarkerMode,
  MediaFilter,
  MediaItem,
  NavTab,
} from '../types'

// Configure MapLibre GL JS v6 worker URL for Vite dev & production bundles
try {
  if (typeof maplibregl.setWorkerUrl === 'function' && workerUrl) {
    maplibregl.setWorkerUrl(workerUrl)
  }
} catch {
  // Ignore in non-browser / jsdom test environments
}

const STYLE_URLS: Record<MapBasemapStyle, string> = {
  dark: 'https://tiles.openfreemap.org/styles/dark',
  fiord: 'https://tiles.openfreemap.org/styles/fiord',
  liberty: 'https://tiles.openfreemap.org/styles/liberty',
}

const HEATMAP_SOURCE_ID = 'dasfolio-heatmap-src'
const HEATMAP_LAYER_ID = 'dasfolio-heatmap-layer'

interface Props {
  onOpenDetail: (mediaId: number, poolIds: number[]) => void
  onJumpWithFilter: (filter: MediaFilter, targetTab?: NavTab) => void
}

function sourceAccent(src: MapClusterItem['primary_gps_source']) {
  if (src === 'inferred_folder') {
    return {
      color: '#30D158',
      border: 'rgba(48, 209, 88, 0.78)',
      bg: 'rgba(20, 42, 28, 0.92)',
      glow: 'rgba(48, 209, 88, 0.35)',
      label: '폴더추정',
    }
  }
  if (src === 'ai_estimated') {
    return {
      color: '#BF5AF2',
      border: 'rgba(191, 90, 242, 0.82)',
      bg: 'rgba(38, 20, 52, 0.92)',
      glow: 'rgba(191, 90, 242, 0.38)',
      label: 'AI 추정',
    }
  }
  return {
    color: '#FF453A',
    border: 'rgba(255, 69, 58, 0.82)',
    bg: 'rgba(28, 28, 34, 0.94)',
    glow: 'rgba(255, 69, 58, 0.35)',
    label: 'EXIF GPS',
  }
}

function formatCompactCount(n: number): string {
  if (n >= 10000) return `${(n / 1000).toFixed(1)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function createMarkerElement(
  cluster: MapClusterItem,
  mode: Exclude<MapMarkerMode, 'heatmap'>,
  isSelected: boolean,
  onClick: () => void,
): HTMLButtonElement {
  const accent = sourceAccent(cluster.primary_gps_source)
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.setAttribute('aria-label', `${cluster.place_label} (${cluster.count}장)`)
  btn.title = `${cluster.place_label} · ${cluster.count.toLocaleString()}장`
  btn.style.cursor = 'pointer'
  btn.style.background = 'transparent'
  btn.style.border = 'none'
  btn.style.padding = '0'
  btn.style.outline = 'none'
  btn.style.zIndex = isSelected ? '30' : String(Math.min(25, 5 + Math.floor(Math.log10(cluster.count + 1) * 5)))

  // IMPORTANT: Never mutate `btn.style.transform` on the root MapLibre Marker element —
  // MapLibre uses inline `transform: translate(...)` on the root element for geo positioning.
  // Apply hover/selected scale strictly to an inner wrapper instead.
  const inner = document.createElement('div')
  inner.style.transformOrigin = 'bottom center'
  inner.style.transition = 'transform 150ms cubic-bezier(0.22, 1, 0.36, 1)'
  inner.style.transform = isSelected ? 'scale(1.08)' : 'scale(1)'
  btn.appendChild(inner)

  btn.addEventListener('mouseenter', () => {
    inner.style.transform = 'scale(1.12) translateY(-2px)'
    btn.style.zIndex = '40'
  })
  btn.addEventListener('mouseleave', () => {
    inner.style.transform = isSelected ? 'scale(1.08)' : 'scale(1)'
    btn.style.zIndex = isSelected ? '30' : '10'
  })
  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    onClick()
  })

  if (mode === 'photo') {
    const stackBg =
      cluster.count > 1
        ? `<div style="position:absolute;inset:-2px;border-radius:12px;background:rgba(255,255,255,0.16);border:1px solid rgba(255,255,255,0.22);transform:rotate(6deg);z-index:0;"></div>`
        : ''
    const ringColor = isSelected ? '#0A84FF' : accent.border
    inner.innerHTML = `
      <div style="position:relative;width:52px;height:52px;display:flex;align-items:center;justify-content:center;filter:drop-shadow(0 6px 14px rgba(0,0,0,0.62));">
        ${stackBg}
        <div style="position:relative;z-index:1;width:50px;height:50px;border-radius:11px;overflow:hidden;border:2.5px solid ${ringColor};background:#1C1C1E;">
          <img src="${cluster.thumb_url}" alt="" loading="lazy" style="width:100%;height:100%;object-fit:cover;display:block;" />
        </div>
        <span style="position:absolute;top:-7px;right:-8px;z-index:2;min-width:22px;height:20px;padding:0 6px;border-radius:999px;background:${isSelected ? '#0A84FF' : accent.color};color:#fff;font-size:11px;font-weight:700;line-height:20px;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,0.55);border:1.5px solid #0B0B0D;">
          ${formatCompactCount(cluster.count)}
        </span>
        <div style="position:absolute;bottom:-6px;left:50%;transform:translateX(-50%);width:0;height:0;border-left:6px solid transparent;border-right:6px solid transparent;border-top:7px solid ${ringColor};z-index:1;"></div>
      </div>
    `
    return btn
  }

  if (mode === 'suitcase') {
    const bagColor =
      cluster.primary_gps_source === 'exif'
        ? '#FF9F0A'
        : accent.color
    const ring = isSelected ? '#0A84FF' : bagColor
    inner.innerHTML = `
      <div style="position:relative;display:inline-flex;flex-direction:column;align-items:center;filter:drop-shadow(0 6px 14px rgba(0,0,0,0.6));">
        <div style="display:inline-flex;align-items:center;gap:5px;padding:5px 9px;border-radius:12px;background:rgba(20,21,26,0.94);border:1.5px solid ${ring};box-shadow:0 0 14px ${accent.glow};">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="${bagColor}" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
            <rect x="4" y="7" width="16" height="13" rx="2.5" fill="${bagColor}" fill-opacity="0.18"/>
            <path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/>
            <path d="M9 7v13M15 7v13"/>
          </svg>
          <span style="color:#F5F5F7;font-size:11.5px;font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap;">
            ${formatCompactCount(cluster.count)}
          </span>
        </div>
        <div style="width:0;height:0;border-left:5px solid transparent;border-right:5px solid transparent;border-top:6px solid ${ring};margin-top:-1px;"></div>
      </div>
    `
    return btn
  }

  // Default: 'flag' (Crisp flag pin with source-colored pennant + count pill)
  const flagRing = isSelected ? '#0A84FF' : accent.border
  inner.innerHTML = `
    <div style="position:relative;display:inline-flex;flex-direction:column;align-items:center;filter:drop-shadow(0 6px 14px rgba(0,0,0,0.62));">
      <div style="display:inline-flex;align-items:center;gap:5px;padding:5px 9px;border-radius:999px;background:${accent.bg};border:1.5px solid ${flagRing};box-shadow:0 0 16px ${accent.glow};">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="${accent.color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M5 21V4"/>
          <path d="M5 4h11l-2.2 4.5L16 13H5" fill="${accent.color}" fill-opacity="0.88"/>
        </svg>
        <span style="color:#F5F5F7;font-size:11.5px;font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap;">
          ${formatCompactCount(cluster.count)}
        </span>
      </div>
      <div style="width:2px;height:7px;background:${flagRing};border-radius:0 0 2px 2px;"></div>
      <div style="width:6px;height:3px;border-radius:999px;background:rgba(0,0,0,0.55);"></div>
    </div>
  `
  return btn
}

function hasWebGL2Support(): boolean {
  try {
    const canvas = document.createElement('canvas')
    return Boolean(canvas.getContext('webgl2'))
  } catch {
    return false
  }
}

export function MapPlacesView({ onOpenDetail, onJumpWithFilter }: Props) {
  const mapContainerRef = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<maplibregl.Map | null>(null)
  const markersRef = useRef<maplibregl.Marker[]>([])
  const initialFittedRef = useRef(false)
  const basemapInitializedRef = useRef(false)
  const fetchTimerRef = useRef<number | null>(null)
  const scheduleFetchRef = useRef<() => void>(() => {})

  const [markerMode, setMarkerMode] = useState<MapMarkerMode>(() => {
    try {
      const saved = window.localStorage.getItem('dasfolio_map_marker_mode')
      if (saved === 'flag' || saved === 'photo' || saved === 'suitcase' || saved === 'heatmap') {
        return saved
      }
    } catch {
      // ignore
    }
    return 'flag'
  })

  const [basemapStyle, setBasemapStyle] = useState<MapBasemapStyle>(() => {
    try {
      const saved = window.localStorage.getItem('dasfolio_map_basemap')
      if (saved === 'dark' || saved === 'fiord' || saved === 'liberty') return saved
    } catch {
      // ignore
    }
    return 'dark'
  })

  const [globeEnabled, setGlobeEnabled] = useState<boolean>(true)
  const [yearFilter, setYearFilter] = useState<number | null>(null)
  const [gpsSourceFilter, setGpsSourceFilter] = useState<string>('')
  const [favoriteOnly, setFavoriteOnly] = useState<boolean>(false)

  const [payload, setPayload] = useState<MapClustersPayload | null>(null)
  const [loadingMapData, setLoadingMapData] = useState<boolean>(true)
  const [mapReady, setMapReady] = useState<boolean>(false)
  const [mapFallbackMode, setMapFallbackMode] = useState<boolean>(() => !hasWebGL2Support())
  const [tileError, setTileError] = useState<boolean>(false)
  const [currentZoom, setCurrentZoom] = useState<number>(2.0)

  // Selected cluster side drawer state
  const [selectedCluster, setSelectedCluster] = useState<MapClusterItem | null>(null)
  const [drawerItems, setDrawerItems] = useState<MediaItem[]>([])
  const [drawerTotal, setDrawerTotal] = useState<number>(0)
  const [drawerLoading, setDrawerLoading] = useState<boolean>(false)
  const [drawerHasMore, setDrawerHasMore] = useState<boolean>(false)
  const [drawerCursor, setDrawerCursor] = useState<{ captured_at: string; id: number } | null>(null)

  useEffect(() => {
    try {
      window.localStorage.setItem('dasfolio_map_marker_mode', markerMode)
    } catch {
      // ignore
    }
  }, [markerMode])

  useEffect(() => {
    try {
      window.localStorage.setItem('dasfolio_map_basemap', basemapStyle)
    } catch {
      // ignore
    }
  }, [basemapStyle])

  const fetchClusters = useCallback(
    async (opts?: { useViewport?: boolean }) => {
      const map = mapRef.current
      let north: number | undefined
      let south: number | undefined
      let east: number | undefined
      let west: number | undefined
      let zoom = 2.0

      if (map && opts?.useViewport !== false) {
        zoom = map.getZoom()
        // At low globe zoom (< 2.6), query worldwide so markers on the whole visible hemisphere show cleanly
        if (zoom >= 2.6) {
          const b = map.getBounds()
          if (b) {
            const rawEast = b.getEast()
            const rawWest = b.getWest()
            north = Math.min(90, b.getNorth() + 0.5)
            south = Math.max(-90, b.getSouth() - 0.5)
            if (rawEast - rawWest < 350) {
              const wrapLon = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180
              east = wrapLon(rawEast)
              west = wrapLon(rawWest)
            }
          }
        }
      }

      setLoadingMapData(true)
      try {
        const res = await api.getMapClusters({
          north,
          south,
          east,
          west,
          zoom,
          year: yearFilter,
          gps_source: gpsSourceFilter || null,
          favorite: favoriteOnly || undefined,
        })
        setPayload(res)
      } catch {
        // ignore transient network errors
      } finally {
        setLoadingMapData(false)
      }
    },
    [yearFilter, gpsSourceFilter, favoriteOnly],
  )

  const scheduleClusterFetch = useCallback(() => {
    if (fetchTimerRef.current != null) {
      window.clearTimeout(fetchTimerRef.current)
    }
    fetchTimerRef.current = window.setTimeout(() => {
      void fetchClusters({ useViewport: true })
    }, 160)
  }, [fetchClusters])

  useEffect(() => {
    scheduleFetchRef.current = scheduleClusterFetch
  }, [scheduleClusterFetch])

  // Load cluster photos into right drawer
  const loadClusterMedia = useCallback(
    async (
      cluster: MapClusterItem,
      reset: boolean,
      cursorArg?: { captured_at: string; id: number } | null,
    ) => {
      setDrawerLoading(true)
      try {
        const pad = 0.0005
        const filter: MediaFilter = {
          min_lat: cluster.min_lat - pad,
          max_lat: cluster.max_lat + pad,
          min_lon: cluster.min_lon - pad,
          max_lon: cluster.max_lon + pad,
          stack_pairs: true,
        }
        if (yearFilter != null) filter.year = yearFilter
        if (gpsSourceFilter) {
          filter.gps_source = gpsSourceFilter as MediaFilter['gps_source']
        }
        if (favoriteOnly) filter.favorite = true

        const res = await api.queryMedia(filter, reset ? null : cursorArg, 60)
        setDrawerItems((prev) => {
          if (reset) return res.items
          const seen = new Set(prev.map((x) => x.id))
          return [...prev, ...res.items.filter((x) => !seen.has(x.id))]
        })
        setDrawerTotal(res.total)
        setDrawerHasMore(res.has_more)
        setDrawerCursor(res.next_cursor)
      } catch {
        if (reset) {
          setDrawerItems([])
          setDrawerTotal(0)
        }
      } finally {
        setDrawerLoading(false)
      }
    },
    [yearFilter, gpsSourceFilter, favoriteOnly],
  )

  const handleSelectCluster = useCallback(
    (cluster: MapClusterItem) => {
      setSelectedCluster(cluster)
      void loadClusterMedia(cluster, true, null)

      const map = mapRef.current
      if (map) {
        const spanLat = cluster.max_lat - cluster.min_lat
        const spanLon = cluster.max_lon - cluster.min_lon
        const z = map.getZoom()
        if (cluster.count > 1 && (spanLat > 0.04 || spanLon > 0.04) && z < 11) {
          map.fitBounds(
            [
              [cluster.min_lon, cluster.min_lat],
              [cluster.max_lon, cluster.max_lat],
            ],
            { padding: { top: 90, bottom: 90, left: 60, right: 380 }, maxZoom: 13, duration: 700 },
          )
        } else {
          map.easeTo({
            center: [cluster.lon, cluster.lat],
            zoom: Math.max(z, 6.5),
            duration: 500,
          })
        }
      }
    },
    [loadClusterMedia],
  )

  // Initialize MapLibre GL map once
  useEffect(() => {
    if (mapFallbackMode || !mapContainerRef.current) return

    let map: maplibregl.Map
    try {
      map = new maplibregl.Map({
        container: mapContainerRef.current,
        style: STYLE_URLS[basemapStyle],
        center: [127.5, 36.2],
        zoom: 2.2,
        maxZoom: 18,
        minZoom: 0.8,
        attributionControl: false,
      })
    } catch {
      setMapFallbackMode(true)
      return
    }

    mapRef.current = map
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left')

    const applyProjection = () => {
      try {
        map.setProjection({ type: globeEnabled ? 'globe' : 'mercator' })
      } catch {
        // Ignore if style hasn't finished initializing projection
      }
    }

    map.on('style.load', () => {
      setTileError(false)
      applyProjection()
      setMapReady(true)
    })

    map.on('load', () => {
      setMapReady(true)
      setCurrentZoom(map.getZoom())
    })

    map.on('error', (ev: { error?: { message?: string } }) => {
      const msg = String(ev?.error?.message || '')
      if (msg.includes('Failed to fetch') || msg.includes('NetworkError') || msg.includes('tiles.openfreemap.org')) {
        setTileError(true)
      }
    })

    map.on('moveend', () => {
      setCurrentZoom(map.getZoom())
      scheduleFetchRef.current()
    })

    return () => {
      if (fetchTimerRef.current != null) {
        window.clearTimeout(fetchTimerRef.current)
        fetchTimerRef.current = null
      }
      markersRef.current.forEach((m) => m.remove())
      markersRef.current = []
      map.remove()
      mapRef.current = null
      basemapInitializedRef.current = false
      setMapReady(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapFallbackMode])

  // Switch basemap style dynamically (skip redundant initial mount setStyle)
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    if (!basemapInitializedRef.current) {
      basemapInitializedRef.current = true
      return
    }
    setTileError(false)
    map.setStyle(STYLE_URLS[basemapStyle])
    // style.load event will re-apply globe projection and re-trigger heatmap layer sync
  }, [basemapStyle])

  // Switch 3D Globe vs Flat Mercator projection dynamically
  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapReady) return
    try {
      map.setProjection({ type: globeEnabled ? 'globe' : 'mercator' })
    } catch {
      // ignore
    }
  }, [globeEnabled, mapReady])

  // Fetch clusters on filter change or initial mount
  useEffect(() => {
    void fetchClusters({ useViewport: Boolean(mapRef.current && initialFittedRef.current) })
  }, [fetchClusters])

  // Auto-fit map camera once on first loaded bounds
  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapReady || initialFittedRef.current) return
    const bounds = payload?.summary.bounds
    if (!bounds) return
    initialFittedRef.current = true

    const latSpan = bounds.max_lat - bounds.min_lat
    const lonSpan = bounds.max_lon - bounds.min_lon
    if (latSpan > 45 || lonSpan > 90) {
      // Global span: start slightly zoomed out so 3D globe curvature shines immediately!
      map.easeTo({
        center: [(bounds.min_lon + bounds.max_lon) / 2, Math.max(-25, Math.min(45, (bounds.min_lat + bounds.max_lat) / 2))],
        zoom: 2.1,
        duration: 800,
      })
    } else if (latSpan < 0.02 && lonSpan < 0.02) {
      map.easeTo({
        center: [bounds.min_lon, bounds.min_lat],
        zoom: 11,
        duration: 700,
      })
    } else {
      map.fitBounds(
        [
          [bounds.min_lon, bounds.min_lat],
          [bounds.max_lon, bounds.max_lat],
        ],
        { padding: 80, maxZoom: 11, duration: 750 },
      )
    }
  }, [payload?.summary.bounds, mapReady])

  // Render DOM markers OR GPU heatmap layer whenever clusters / markerMode / selection / style change
  useEffect(() => {
    const map = mapRef.current
    if (!map || !mapReady) return

    const syncLayersAndMarkers = () => {
      // Clear previous DOM markers
      markersRef.current.forEach((m) => m.remove())
      markersRef.current = []

      const clusters = payload?.clusters ?? []
      const heatPts = payload?.heatmap_points ?? []

      // 1. Sync WebGL Heatmap layer
      const geojson: GeoJSON.FeatureCollection = {
        type: 'FeatureCollection',
        features: heatPts.map((pt) => ({
          type: 'Feature',
          properties: { weight: Math.max(1, Math.log2(pt.weight + 1)) },
          geometry: { type: 'Point', coordinates: [pt.lon, pt.lat] },
        })),
      }

      if (markerMode === 'heatmap') {
        try {
          const existingSrc = map.getSource(HEATMAP_SOURCE_ID) as maplibregl.GeoJSONSource | undefined
          if (existingSrc) {
            existingSrc.setData(geojson)
          } else {
            map.addSource(HEATMAP_SOURCE_ID, { type: 'geojson', data: geojson })
          }
          if (!map.getLayer(HEATMAP_LAYER_ID)) {
            map.addLayer({
              id: HEATMAP_LAYER_ID,
              type: 'heatmap',
              source: HEATMAP_SOURCE_ID,
              maxzoom: 19,
              paint: {
                'heatmap-weight': ['interpolate', ['linear'], ['get', 'weight'], 1, 0.25, 10, 1.0],
                'heatmap-intensity': ['interpolate', ['linear'], ['zoom'], 0, 1.1, 9, 2.6],
                'heatmap-color': [
                  'interpolate',
                  ['linear'],
                  ['heatmap-density'],
                  0,
                  'rgba(10, 132, 255, 0)',
                  0.15,
                  'rgba(48, 120, 255, 0.55)',
                  0.38,
                  'rgba(50, 215, 220, 0.78)',
                  0.62,
                  'rgba(48, 209, 88, 0.86)',
                  0.82,
                  'rgba(255, 159, 10, 0.92)',
                  1.0,
                  'rgba(255, 69, 58, 0.98)',
                ],
                'heatmap-radius': ['interpolate', ['linear'], ['zoom'], 0, 18, 6, 28, 13, 42],
                'heatmap-opacity': 0.9,
              },
            })
          }
        } catch {
          // Style may still be transitioning
        }

        // In heatmap mode, render subtle clickable dot pins for top clusters so users can still inspect photos
        for (const c of clusters.slice(0, 60)) {
          const dot = document.createElement('button')
          dot.type = 'button'
          dot.title = `${c.place_label} · ${c.count.toLocaleString()}장`
          dot.style.width = '14px'
          dot.style.height = '14px'
          dot.style.borderRadius = '999px'
          dot.style.background = 'rgba(255,255,255,0.22)'
          dot.style.border = '1.5px solid rgba(255,255,255,0.7)'
          dot.style.cursor = 'pointer'
          dot.addEventListener('click', (e) => {
            e.stopPropagation()
            handleSelectCluster(c)
          })
          const marker = new maplibregl.Marker({ element: dot, anchor: 'center' })
            .setLngLat([c.lon, c.lat])
            .addTo(map)
          markersRef.current.push(marker)
        }
        return
      }

      // Remove heatmap layer when switching back to flag / photo / suitcase markers
      try {
        if (map.getLayer(HEATMAP_LAYER_ID)) map.removeLayer(HEATMAP_LAYER_ID)
        if (map.getSource(HEATMAP_SOURCE_ID)) map.removeSource(HEATMAP_SOURCE_ID)
      } catch {
        // ignore
      }

      // 2. Render DOM markers for Flag / Photo / Suitcase mode
      for (const cluster of clusters) {
        const isSel = selectedCluster?.id === cluster.id
        const el = createMarkerElement(cluster, markerMode, isSel, () => handleSelectCluster(cluster))
        const marker = new maplibregl.Marker({
          element: el,
          anchor: markerMode === 'photo' ? 'bottom' : 'bottom',
        })
          .setLngLat([cluster.lon, cluster.lat])
          .addTo(map)
        markersRef.current.push(marker)
      }
    }

    if (map.isStyleLoaded()) {
      syncLayersAndMarkers()
    } else {
      map.once('style.load', syncLayersAndMarkers)
    }
    return () => {
      map.off('style.load', syncLayersAndMarkers)
    }
  }, [payload, markerMode, selectedCluster?.id, mapReady, basemapStyle, handleSelectCluster])

  const handleFitAll = () => {
    const map = mapRef.current
    const bounds = payload?.summary.bounds
    if (!map || !bounds) return
    const latSpan = bounds.max_lat - bounds.min_lat
    const lonSpan = bounds.max_lon - bounds.min_lon
    if (latSpan > 55 || lonSpan > 100) {
      map.easeTo({
        center: [(bounds.min_lon + bounds.max_lon) / 2, 24],
        zoom: 1.8,
        duration: 850,
      })
    } else {
      map.fitBounds(
        [
          [bounds.min_lon, bounds.min_lat],
          [bounds.max_lon, bounds.max_lat],
        ],
        { padding: 80, maxZoom: 11, duration: 750 },
      )
    }
  }

  const handleFlyToCountry = (c: MapClustersPayload['summary']['top_countries'][number]) => {
    const map = mapRef.current
    if (map) {
      if (Math.abs(c.max_lat - c.min_lat) < 0.05 && Math.abs(c.max_lon - c.min_lon) < 0.05) {
        map.flyTo({ center: [c.lon, c.lat], zoom: 9.5, duration: 850 })
      } else {
        map.fitBounds(
          [
            [c.min_lon, c.min_lat],
            [c.max_lon, c.max_lat],
          ],
          { padding: 80, maxZoom: 10, duration: 850 },
        )
      }
    } else {
      onJumpWithFilter({ place_country: c.country, stack_pairs: true }, 'timeline')
    }
  }

  const summary = payload?.summary
  const drawerPoolIds = useMemo(() => drawerItems.map((it) => it.id), [drawerItems])

  return (
    <div className="h-full flex flex-col bg-[#090A0E] text-[#F5F5F7] overflow-hidden select-none">
      {/* Top Studio Map Toolbar */}
      <div className="shrink-0 px-5 py-3 border-b border-white/[0.08] bg-[#111216]/95 backdrop-blur-xl z-20 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-[#0A84FF]/15 border border-[#0A84FF]/30 flex items-center justify-center shrink-0">
              <Globe className="w-4 h-4 text-[#0A84FF]" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-[16px] font-semibold tracking-[-0.02em] text-white">장소 · 지도</h1>
                {summary && (
                  <span className="text-xs text-[#98989D] tabular-nums">
                    {summary.country_count}개국 · {summary.city_count}개 지역 ·{' '}
                    <strong className="text-[#F5F5F7] font-medium">
                      {summary.total_geotagged.toLocaleString()}장
                    </strong>
                  </span>
                )}
              </div>
              <p className="text-[11px] text-[#636366] truncate">
                줌 아웃 시 3D 지구본으로 전환 · 핀을 클릭하면 해당 위치의 사진을 바로 탐색합니다
              </p>
            </div>
          </div>

          {/* 4-Mode Marker Selector (Default: 깃발) */}
          <div
            className="inline-flex items-center rounded-xl bg-white/[0.06] border border-white/[0.09] p-0.5"
            role="group"
            aria-label="지도 마커 표시 방식"
          >
            {(
              [
                { key: 'flag', label: '깃발', icon: Flag },
                { key: 'photo', label: '사진', icon: ImageIcon },
                { key: 'suitcase', label: '가방', icon: Briefcase },
                { key: 'heatmap', label: '히트맵', icon: Flame },
              ] as const
            ).map(({ key, label, icon: Icon }) => {
              const active = markerMode === key
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setMarkerMode(key)}
                  aria-pressed={active}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] text-xs font-medium transition-all cursor-pointer ${
                    active
                      ? 'bg-[#0A84FF] text-white shadow-sm'
                      : 'text-[#A1A1A6] hover:text-white hover:bg-white/[0.05]'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{label}</span>
                </button>
              )
            })}
          </div>
        </div>

        {/* Filters + Basemap + Projection + Quick Country Jump */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {/* Year Filter */}
            <select
              aria-label="연도 필터"
              value={yearFilter ?? ''}
              onChange={(e) => setYearFilter(e.target.value ? Number(e.target.value) : null)}
              className="h-7 px-2.5 rounded-lg bg-white/[0.06] border border-white/[0.08] text-xs text-[#E5E5EA] outline-none hover:bg-white/[0.09] cursor-pointer"
            >
              <option value="">전체 연도</option>
              {(summary?.years ?? []).map((y) => (
                <option key={y.year} value={y.year}>
                  {y.year}년 ({y.count.toLocaleString()})
                </option>
              ))}
            </select>

            {/* GPS Source Filter */}
            <select
              aria-label="위치 출처 필터"
              value={gpsSourceFilter}
              onChange={(e) => setGpsSourceFilter(e.target.value)}
              className="h-7 px-2.5 rounded-lg bg-white/[0.06] border border-white/[0.08] text-xs text-[#E5E5EA] outline-none hover:bg-white/[0.09] cursor-pointer"
            >
              <option value="">전체 위치 출처</option>
              <option value="exif">EXIF GPS ({(summary?.exif_count ?? 0).toLocaleString()})</option>
              <option value="inferred_folder">
                폴더 추정 ({(summary?.folder_count ?? 0).toLocaleString()})
              </option>
              <option value="ai_estimated">
                ✦ AI 추정 ({(summary?.ai_count ?? 0).toLocaleString()})
              </option>
            </select>

            {/* Favorite toggle */}
            <button
              type="button"
              onClick={() => setFavoriteOnly((v) => !v)}
              className={`h-7 px-2.5 rounded-lg text-xs font-medium inline-flex items-center gap-1 border transition-colors cursor-pointer ${
                favoriteOnly
                  ? 'bg-[#FF453A]/20 border-[#FF453A]/50 text-[#FF6961]'
                  : 'bg-white/[0.05] border-white/[0.08] text-[#98989D] hover:text-white'
              }`}
            >
              <Heart className={`w-3 h-3 ${favoriteOnly ? 'fill-current' : ''}`} />
              즐겨찾기
            </button>
          </div>

          <div className="flex items-center gap-2">
            {/* Basemap style switcher */}
            <div className="inline-flex items-center rounded-lg bg-white/[0.05] border border-white/[0.08] p-0.5 text-[11px]">
              <Layers className="w-3 h-3 text-[#636366] mx-1.5" />
              {(
                [
                  { key: 'dark', label: '다크' },
                  { key: 'fiord', label: '네이비' },
                  { key: 'liberty', label: '라이트' },
                ] as const
              ).map((s) => (
                <button
                  key={s.key}
                  type="button"
                  onClick={() => setBasemapStyle(s.key)}
                  className={`px-2 py-1 rounded-md transition-colors cursor-pointer ${
                    basemapStyle === s.key
                      ? 'bg-white/[0.15] text-white font-medium'
                      : 'text-[#8E8E93] hover:text-white'
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>

            {/* 3D Globe / Flat Projection toggle */}
            <button
              type="button"
              onClick={() => setGlobeEnabled((v) => !v)}
              title="축소 시 3D 지구본 자동 전환 / 평면 지도 고정"
              className={`h-7 px-2.5 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 border transition-colors cursor-pointer ${
                globeEnabled
                  ? 'bg-[#0A84FF]/15 border-[#0A84FF]/40 text-[#64B5FF]'
                  : 'bg-white/[0.05] border-white/[0.08] text-[#98989D] hover:text-white'
              }`}
            >
              {globeEnabled ? <Globe className="w-3.5 h-3.5" /> : <MapIcon className="w-3.5 h-3.5" />}
              <span>{globeEnabled ? '3D 지구본' : '평면 고정'}</span>
            </button>

            <button
              type="button"
              onClick={handleFitAll}
              title="전체 사진 범위로 맞추기"
              className="h-7 px-2.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-xs text-[#E5E5EA] inline-flex items-center gap-1 cursor-pointer"
            >
              <Maximize2 className="w-3 h-3" />
              전체 맞추기
            </button>
          </div>
        </div>

        {/* Country Quick-Jump Chips */}
        {summary && summary.top_countries.length > 0 && (
          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 scrollbar-none">
            <span className="text-[11px] text-[#636366] shrink-0 mr-1">빠른 이동:</span>
            {summary.top_countries.map((c) => (
              <button
                key={c.country}
                type="button"
                onClick={() => handleFlyToCountry(c)}
                className="shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/[0.05] hover:bg-white/[0.12] border border-white/[0.08] text-[11px] text-[#E5E5EA] transition-colors cursor-pointer"
              >
                <MapPin className="w-3 h-3 text-[#FF453A]" />
                <span>{c.country}</span>
                <span className="text-[#8E8E93] tabular-nums">{c.count.toLocaleString()}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Main Map Canvas + Slide-Over Drawer */}
      <div className="relative flex-1 min-h-0 flex overflow-hidden">
        {/* Map Canvas Container */}
        <div
          className="relative flex-1 min-w-0 h-full"
          style={{
            background:
              globeEnabled && basemapStyle !== 'liberty'
                ? 'radial-gradient(ellipse at center, #111829 0%, #06080E 70%, #030408 100%)'
                : '#0B0C10',
          }}
        >
          {!mapFallbackMode ? (
            <div ref={mapContainerRef} className="w-full h-full" data-testid="maplibre-canvas" />
          ) : (
            /* Offline / Non-WebGL Graceful Fallback Grid */
            <div className="h-full overflow-y-auto p-6 space-y-5">
              <div className="rounded-2xl bg-white/[0.04] border border-white/[0.08] p-4 flex items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                  <Compass className="w-5 h-5 text-[#0A84FF]" />
                  <div>
                    <div className="text-sm font-medium text-white">지역별 사진 탐색 (오프라인/간소화 모드)</div>
                    <div className="text-xs text-[#8E8E93]">
                      지도 WebGL 렌더링을 사용할 수 없는 환경에서도 위치별 클러스터를 탐색할 수 있습니다.
                    </div>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
                {(payload?.clusters ?? []).map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => handleSelectCluster(c)}
                    className="group text-left rounded-2xl bg-[#16171C] hover:bg-[#1E2028] border border-white/[0.08] overflow-hidden transition-all cursor-pointer"
                  >
                    <div className="aspect-[16/10] bg-[#1C1C1E] overflow-hidden relative">
                      <img
                        src={c.thumb_url}
                        alt={c.place_label}
                        className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                      />
                      <span className="absolute top-2 right-2 px-2 py-0.5 rounded-full bg-black/70 text-[11px] font-semibold text-white tabular-nums">
                        {c.count.toLocaleString()}장
                      </span>
                    </div>
                    <div className="p-3">
                      <div className="text-xs font-medium text-white truncate">{c.place_label}</div>
                      <div className="text-[11px] text-[#8E8E93] mt-0.5">
                        {c.lat.toFixed(2)}, {c.lon.toFixed(2)}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Offline tile notice banner (non-blocking) */}
          {tileError && !mapFallbackMode && (
            <div className="absolute top-3 left-1/2 -translate-x-1/2 z-20 px-3.5 py-2 rounded-xl bg-[#1C1C1E]/95 border border-[#FF9F0A]/40 text-xs text-[#FFD60A] shadow-xl flex items-center gap-2">
              <span>인터넷 연결이 없어 배경 지도 타일을 불러오지 못했습니다.</span>
              <button
                type="button"
                onClick={() => setMapFallbackMode(true)}
                className="underline font-medium text-white cursor-pointer"
              >
                지역 카드 모드로 보기
              </button>
            </div>
          )}

          {/* Floating Zoom Controls (Top-Right of Map) */}
          {!mapFallbackMode && (
            <div className="absolute top-4 right-4 z-10 flex flex-col gap-1.5">
              <div className="flex flex-col rounded-xl bg-[#16171C]/90 backdrop-blur-xl border border-white/[0.12] overflow-hidden shadow-xl">
                <button
                  type="button"
                  aria-label="지도 확대"
                  onClick={() => mapRef.current?.zoomIn({ duration: 250 })}
                  className="w-9 h-9 flex items-center justify-center text-[#E5E5EA] hover:bg-white/[0.12] transition-colors cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                </button>
                <div className="h-px bg-white/[0.08]" />
                <button
                  type="button"
                  aria-label="지도 축소"
                  onClick={() => mapRef.current?.zoomOut({ duration: 250 })}
                  className="w-9 h-9 flex items-center justify-center text-[#E5E5EA] hover:bg-white/[0.12] transition-colors cursor-pointer"
                >
                  <Minus className="w-4 h-4" />
                </button>
              </div>
              <div className="px-2 py-1 rounded-lg bg-[#16171C]/85 backdrop-blur-xl border border-white/[0.1] text-[10px] text-[#98989D] text-center tabular-nums">
                Z {currentZoom.toFixed(1)}
              </div>
            </div>
          )}

          {/* Bottom-Left Source Legend & Status */}
          <div className="absolute bottom-4 left-4 z-10 flex flex-wrap items-center gap-2.5 px-3 py-1.5 rounded-xl bg-[#14151A]/88 backdrop-blur-xl border border-white/[0.1] text-[11px] text-[#D1D1D6] shadow-lg">
            {markerMode === 'heatmap' ? (
              <span className="inline-flex items-center gap-1.5">
                <Flame className="w-3.5 h-3.5 text-[#FF9F0A]" />
                밀집도 히트맵 (파랑 → 초록 → 주황 → 빨강)
              </span>
            ) : (
              <>
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="w-2.5 h-2.5 rounded-full"
                    style={{ background: markerMode === 'suitcase' ? '#FF9F0A' : '#FF453A' }}
                  />
                  EXIF GPS
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-[#30D158]" />
                  폴더추정
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-[#BF5AF2]" />
                  ✦ AI 추정
                </span>
              </>
            )}
            {loadingMapData && <span className="text-[#8E8E93] ml-1">불러오는 중…</span>}
          </div>

          {/* Empty state overlay when zero geotagged photos */}
          {!loadingMapData && summary && summary.total_geotagged === 0 && (
            <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
              <div className="pointer-events-auto max-w-sm text-center rounded-2xl bg-[#16171C]/95 border border-white/[0.1] p-6 shadow-2xl">
                <MapPin className="w-8 h-8 text-[#636366] mx-auto mb-3" />
                <div className="text-sm font-semibold text-white">위치 정보가 있는 사진이 없습니다</div>
                <p className="text-xs text-[#98989D] mt-1.5 leading-relaxed">
                  EXIF GPS가 없는 사진도 설정에서 <strong>폴더 기반 위치 채우기</strong>나{' '}
                  <strong>GeoCLIP AI 위치 추정</strong>을 실행하면 지도에 자동으로 표시됩니다.
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Right Slide-Over Photo Drawer when a Cluster is Selected */}
        {selectedCluster && (
          <aside
            aria-label="선택한 위치의 사진 목록"
            className="w-[360px] shrink-0 h-full bg-[#131418]/98 border-l border-white/[0.1] flex flex-col z-20 shadow-2xl"
          >
            <div className="p-4 border-b border-white/[0.08] space-y-2.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-sm font-semibold text-white truncate">
                    <MapPin className="w-4 h-4 text-[#FF453A] shrink-0" />
                    <span className="truncate">{selectedCluster.place_label}</span>
                  </div>
                  <div className="text-xs text-[#98989D] mt-0.5 tabular-nums">
                    총 {drawerTotal.toLocaleString()}장 · {selectedCluster.lat.toFixed(4)},{' '}
                    {selectedCluster.lon.toFixed(4)}
                  </div>
                </div>
                <button
                  type="button"
                  aria-label="위치 패널 닫기"
                  onClick={() => setSelectedCluster(null)}
                  className="p-1.5 rounded-lg text-[#8E8E93] hover:text-white hover:bg-white/[0.08] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Source breakdown chips */}
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                {selectedCluster.exif_count > 0 && (
                  <span className="px-2 py-0.5 rounded-md bg-white/[0.08] text-[#E5E5EA] tabular-nums">
                    EXIF {selectedCluster.exif_count.toLocaleString()}
                  </span>
                )}
                {selectedCluster.folder_count > 0 && (
                  <span className="px-2 py-0.5 rounded-md bg-[#30D158]/15 text-[#30D158] tabular-nums">
                    폴더추정 {selectedCluster.folder_count.toLocaleString()}
                  </span>
                )}
                {selectedCluster.ai_count > 0 && (
                  <span className="px-2 py-0.5 rounded-md bg-[#BF5AF2]/18 text-[#DA8FFF] inline-flex items-center gap-1 tabular-nums">
                    <Sparkles className="w-3 h-3" />
                    AI 추정 {selectedCluster.ai_count.toLocaleString()}
                  </span>
                )}
              </div>

              <button
                type="button"
                onClick={() => {
                  const pad = 0.0005
                  const nextFilter: MediaFilter = {
                    min_lat: selectedCluster.min_lat - pad,
                    max_lat: selectedCluster.max_lat + pad,
                    min_lon: selectedCluster.min_lon - pad,
                    max_lon: selectedCluster.max_lon + pad,
                    stack_pairs: true,
                  }
                  if (yearFilter != null) nextFilter.year = yearFilter
                  if (gpsSourceFilter) {
                    nextFilter.gps_source = gpsSourceFilter as MediaFilter['gps_source']
                  }
                  if (favoriteOnly) nextFilter.favorite = true
                  onJumpWithFilter(nextFilter, 'timeline')
                }}
                className="w-full py-1.5 px-3 rounded-lg bg-[#0A84FF]/15 hover:bg-[#0A84FF]/25 border border-[#0A84FF]/35 text-xs font-medium text-[#64B5FF] inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>이 위치 사진 타임라인에서 보기</span>
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-3">
              {drawerLoading && drawerItems.length === 0 ? (
                <div className="py-12 text-center text-xs text-[#8E8E93]">사진 불러오는 중…</div>
              ) : drawerItems.length === 0 ? (
                <div className="py-12 text-center text-xs text-[#8E8E93]">
                  표시할 사진이 없습니다.
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    {drawerItems.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => onOpenDetail(item.id, drawerPoolIds)}
                        className="group relative aspect-square rounded-xl overflow-hidden bg-[#1C1C1E] border border-white/[0.06] hover:border-[#0A84FF]/70 transition-all cursor-pointer"
                      >
                        <img
                          src={item.thumb_url || `/api/media/${item.id}/thumb`}
                          alt={item.filename}
                          loading="lazy"
                          className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                        />
                        {(item.stack_count ?? 0) > 1 && (
                          <span className="absolute top-1.5 left-1.5 inline-flex items-center gap-1 rounded bg-black/70 px-1.5 py-1 text-[11px] text-white">
                            <Layers size={13} /> {item.stack_count}장
                          </span>
                        )}
                        {item.gps_source === 'ai_estimated' && (
                          <span className="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded bg-[#BF5AF2]/90 text-[9px] font-semibold text-white">
                            ✦ AI
                          </span>
                        )}
                        {item.gps_source === 'inferred_folder' && (
                          <span className="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded bg-[#30D158]/90 text-[9px] font-semibold text-black">
                            폴더
                          </span>
                        )}
                        <div className="absolute inset-x-0 bottom-0 px-2 py-1 bg-gradient-to-t from-black/80 to-transparent text-left">
                          <div className="text-[10px] text-[#E5E5EA] truncate">
                            {item.captured_at ? item.captured_at.slice(0, 10) : item.filename}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                  {drawerHasMore && (
                    <button
                      type="button"
                      disabled={drawerLoading}
                      onClick={() => void loadClusterMedia(selectedCluster, false, drawerCursor)}
                      className="w-full mt-3 py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-xs font-medium text-[#E5E5EA] cursor-pointer disabled:opacity-50"
                    >
                      {drawerLoading ? '불러오는 중…' : '더 불러오기'}
                    </button>
                  )}
                </>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  )
}
