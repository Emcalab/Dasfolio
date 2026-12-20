/**
 * Pure 3-slot viewer physics & gesture-arbitration helpers (shared by viewer/[id].tsx & unit tests).
 */

export function shouldCommitPagerNavigation(
  finished: boolean | undefined,
  callbackGen: number,
  currentGen: number,
): boolean {
  return Boolean(finished) && callbackGen === currentGen
}

export function resolvePagerDirection(params: {
  translationX: number
  velocityX: number
  width: number
  hasPrev: boolean
  hasNext: boolean
}): -1 | 0 | 1 {
  const projected = params.translationX + params.velocityX * 0.14
  const threshold = params.width * 0.25
  if (projected < -threshold && params.hasNext) return 1
  if (projected > threshold && params.hasPrev) return -1
  return 0
}

export function resolvePanDragMode(params: {
  scale: number
  dx: number
  dy: number
}): 'pan_zoom' | 'page' | 'dismiss' | 'none' {
  if (params.scale > 1.02) return 'pan_zoom'
  if (Math.abs(params.dy) > 10 && params.dy > 0 && Math.abs(params.dy) > Math.abs(params.dx) * 1.15) {
    return 'dismiss'
  }
  if (Math.abs(params.dx) > 10) return 'page'
  return 'none'
}
