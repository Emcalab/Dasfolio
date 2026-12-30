import { Platform } from 'react-native'
import * as LocalAuthentication from 'expo-local-authentication'
import { resolveBiometricLabel } from '@/security/biometricLabel'

export interface BiometricCapability {
  available: boolean
  deviceHasLock: boolean
  label: string
}

export async function getBiometricCapability(): Promise<BiometricCapability> {
  try {
    const [hasHardware, isEnrolled, types, enrolledLevel] = await Promise.all([
      LocalAuthentication.hasHardwareAsync(),
      LocalAuthentication.isEnrolledAsync(),
      LocalAuthentication.supportedAuthenticationTypesAsync(),
      LocalAuthentication.getEnrolledLevelAsync().catch(
        () => LocalAuthentication.SecurityLevel.NONE,
      ),
    ])
    const deviceHasLock = enrolledLevel !== LocalAuthentication.SecurityLevel.NONE
    const available = hasHardware && isEnrolled
    const label = resolveBiometricLabel({
      platform: Platform.OS,
      hasHardware,
      isEnrolled,
      supportedTypes: types,
    })
    return { available, deviceHasLock, label }
  } catch {
    return { available: false, deviceHasLock: true, label: '기기 잠금' }
  }
}

export async function authenticateDeviceOwner(strictBiometricOnly = false): Promise<boolean> {
  try {
    const cap = await getBiometricCapability()
    // Never trap a device that has no PIN/pattern/biometric lock configured at all
    if (!cap.deviceHasLock && !cap.available) {
      return true
    }
    if (!cap.available && strictBiometricOnly) {
      return false
    }
    const res = await LocalAuthentication.authenticateAsync({
      promptMessage: 'Dasfolio 잠금 해제',
      cancelLabel: '취소',
      fallbackLabel: '기기 암호 사용',
      disableDeviceFallback: strictBiometricOnly,
    })
    return Boolean(res.success)
  } catch {
    return false
  }
}
