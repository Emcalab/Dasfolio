import { requireOptionalNativeModule } from 'expo-modules-core'

export interface NativeInspectedResource {
  resourceType: 'primary' | 'live_video'
  uri: string
  filename: string
  fileSize: number
  uniformTypeIdentifier: string
}

export interface NativeInspectResult {
  status: 'ready' | 'partial_icloud' | 'icloud_only' | 'missing' | 'permission_denied' | 'error'
  resources: NativeInspectedResource[]
  error?: string
}

export interface NativeChunkUploadResult {
  status: number
  body: string
}

export interface NativeCrashReportResult {
  report: string
  exitTimestamp: number
}

interface DasfolioBackupNativeModuleType {
  cleanupStagingDir(): Promise<boolean>
  deleteTempFile(uri: string): Promise<boolean>
  cancelChunkUpload(requestId: string): Promise<boolean>
  isWifiAvailable(): Promise<boolean>
  hasAccessMediaLocation?(): Promise<boolean>
  writeCrashReport?(report: string): Promise<boolean>
  getPendingCrashReport?(): Promise<NativeCrashReportResult | null>
  clearPendingCrashReport?(exitTimestamp: number): Promise<boolean>
  inspectAssetLocalResources(assetId: string): Promise<NativeInspectResult>
  uploadChunkWifiOnly(
    requestId: string,
    url: string,
    fileUri: string,
    offset: number,
    length: number,
    headers: Record<string, string>,
    wifiOnly: boolean,
  ): Promise<NativeChunkUploadResult>
}

const nativeMod = requireOptionalNativeModule<DasfolioBackupNativeModuleType>('DasfolioBackupNative')

export const isBackupNativeModuleAvailable = nativeMod !== null

export async function cleanupNativeBackupStaging(): Promise<void> {
  if (!nativeMod) return
  try {
    await nativeMod.cleanupStagingDir()
  } catch {
    // ignore cleanup errors
  }
}

export async function deleteNativeTempFile(uri: string): Promise<void> {
  if (!nativeMod || !uri) return
  try {
    await nativeMod.deleteTempFile(uri)
  } catch {
    // ignore cleanup errors
  }
}

export async function cancelChunkUploadNative(requestId: string): Promise<void> {
  if (!nativeMod || !requestId) return
  try {
    await nativeMod.cancelChunkUpload(requestId)
  } catch {
    // ignore
  }
}

export async function isWifiAvailableNative(): Promise<boolean | null> {
  if (!nativeMod) return null
  try {
    return await nativeMod.isWifiAvailable()
  } catch {
    return null
  }
}

export async function hasAccessMediaLocationNative(): Promise<boolean> {
  if (!nativeMod || typeof nativeMod.hasAccessMediaLocation !== 'function') return true
  try {
    return await nativeMod.hasAccessMediaLocation()
  } catch {
    return true
  }
}

export async function inspectAssetLocalResourcesNative(
  assetId: string,
): Promise<NativeInspectResult | null> {
  if (!nativeMod) return null
  return nativeMod.inspectAssetLocalResources(assetId)
}

export async function uploadChunkWifiOnlyNative(params: {
  requestId: string
  url: string
  fileUri: string
  offset: number
  length: number
  headers: Record<string, string>
  wifiOnly: boolean
}): Promise<NativeChunkUploadResult | null> {
  if (!nativeMod) return null
  return nativeMod.uploadChunkWifiOnly(
    params.requestId,
    params.url,
    params.fileUri,
    params.offset,
    params.length,
    params.headers,
    params.wifiOnly,
  )
}

export async function writeCrashReportNative(report: string): Promise<boolean> {
  if (!nativeMod || typeof nativeMod.writeCrashReport !== 'function') return false
  try {
    return await nativeMod.writeCrashReport(report)
  } catch {
    return false
  }
}

export async function getPendingCrashReportNative(): Promise<NativeCrashReportResult | null> {
  if (!nativeMod || typeof nativeMod.getPendingCrashReport !== 'function') return null
  try {
    return await nativeMod.getPendingCrashReport()
  } catch {
    return null
  }
}

export async function clearPendingCrashReportNative(exitTimestamp: number): Promise<boolean> {
  if (!nativeMod || typeof nativeMod.clearPendingCrashReport !== 'function') return false
  try {
    return await nativeMod.clearPendingCrashReport(exitTimestamp)
  } catch {
    return false
  }
}
