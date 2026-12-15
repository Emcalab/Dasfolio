import * as LocalAuthentication from 'expo-local-authentication'

export interface BiometricCapability {
  available: boolean
  label: string
}

export async function getBiometricCapability(): Promise<BiometricCapability> {
  try {
    const [hasHardware, isEnrolled, types] = await Promise.all([
      LocalAuthentication.hasHardwareAsync(),
      LocalAuthentication.isEnrolledAsync(),
      LocalAuthentication.supportedAuthenticationTypesAsync(),
    ])
    if (!hasHardware || !isEnrolled) {
      return { available: false, label: '기기 암호' }
    }
    if (types.includes(LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION)) {
      return { available: true, label: 'Face ID' }
    }
    if (types.includes(LocalAuthentication.AuthenticationType.FINGERPRINT)) {
      return { available: true, label: '지문 인증' }
    }
    return { available: true, label: '생체 인증' }
  } catch {
    return { available: false, label: '기기 잠금' }
  }
}

export async function authenticateDeviceOwner(strictBiometricOnly = false): Promise<boolean> {
  try {
    const cap = await getBiometricCapability()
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
