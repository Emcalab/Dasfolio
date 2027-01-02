import AsyncStorage from '@react-native-async-storage/async-storage'
import Constants from 'expo-constants'
import { Platform } from 'react-native'
import {
  clearPendingCrashReportNative,
  getPendingCrashReportNative,
  writeCrashReportNative,
} from '../../modules/dasfolio-backup-native/src'

const JS_CRASH_STORAGE_KEY = 'dasfolio.mobile.last_crash_report.v1'

export interface PendingCrashReport {
  report: string
  exitTimestamp: number
}

export function sanitizeCrashText(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/(token|password|secret)=[^&\s]+/gi, '$1=[REDACTED]')
    .slice(0, 12000)
}

export function formatJsCrashReport(source: string, error: unknown, extra?: string): string {
  const appVer = Constants.expoConfig?.version || 'unknown'
  const errObj = error instanceof Error ? error : null
  const name = errObj?.name || 'Error'
  const message = errObj?.message || String(error ?? 'Unknown error')
  const stack = errObj?.stack || ''
  const lines = [
    `=== Dasfolio Local Crash Report (${source}) ===`,
    `Time: ${new Date().toISOString()}`,
    `App: ${appVer} (${Platform.OS} ${String(Platform.Version)})`,
    `Error: ${name}: ${message}`,
  ]
  if (extra) {
    lines.push(`Context: ${extra}`)
  }
  if (stack) {
    lines.push('', stack)
  }
  return sanitizeCrashText(lines.join('\n'))
}

export async function persistJsCrashReport(source: string, error: unknown, extra?: string): Promise<string> {
  const report = formatJsCrashReport(source, error, extra)
  try {
    await Promise.allSettled([
      writeCrashReportNative(report),
      AsyncStorage.setItem(JS_CRASH_STORAGE_KEY, report),
    ])
  } catch {
    // never throw from crash reporter
  }
  return report
}

export async function getPendingCrashReport(): Promise<PendingCrashReport | null> {
  try {
    const [nativeRes, jsStored] = await Promise.all([
      getPendingCrashReportNative(),
      AsyncStorage.getItem(JS_CRASH_STORAGE_KEY).catch(() => null),
    ])
    const parts: string[] = []
    if (nativeRes?.report?.trim()) {
      parts.push(nativeRes.report.trim())
    }
    if (jsStored?.trim() && !parts.some((p) => p.includes(jsStored.trim().slice(0, 80)))) {
      parts.push(jsStored.trim())
    }
    if (parts.length === 0) return null
    return {
      report: sanitizeCrashText(parts.join('\n\n')),
      exitTimestamp: nativeRes?.exitTimestamp ?? 0,
    }
  } catch {
    return null
  }
}

export async function clearPendingCrashReport(exitTimestamp = 0): Promise<void> {
  try {
    await Promise.allSettled([
      clearPendingCrashReportNative(exitTimestamp),
      AsyncStorage.removeItem(JS_CRASH_STORAGE_KEY),
    ])
  } catch {
    // ignore
  }
}

let jsHandlerInstalled = false

export function installGlobalJsCrashHandler(): void {
  if (jsHandlerInstalled) return
  jsHandlerInstalled = true
  try {
    const g = globalThis as unknown as {
      ErrorUtils?: {
        getGlobalHandler?: () => ((error: unknown, isFatal?: boolean) => void) | undefined
        setGlobalHandler?: (handler: (error: unknown, isFatal?: boolean) => void) => void
      }
    }
    const prev = g.ErrorUtils?.getGlobalHandler?.()
    g.ErrorUtils?.setGlobalHandler?.((error: unknown, isFatal?: boolean) => {
      void persistJsCrashReport(isFatal ? 'JS Fatal' : 'JS Error', error)
      if (typeof prev === 'function') {
        prev(error, isFatal)
      }
    })
  } catch {
    // ignore if ErrorUtils unavailable
  }
}
