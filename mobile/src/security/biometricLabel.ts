/**
 * Pure, React-Native-free label & security helpers for biometric app lock.
 */

export const AUTH_TYPE_FINGERPRINT = 1
export const AUTH_TYPE_FACIAL = 2
export const AUTH_TYPE_IRIS = 3

export function resolveBiometricLabel(params: {
  platform: string
  hasHardware: boolean
  isEnrolled: boolean
  supportedTypes: readonly number[]
}): string {
  const { platform, hasHardware, isEnrolled, supportedTypes } = params
  if (!hasHardware || !isEnrolled) {
    return '기기 암호'
  }
  const hasFace = supportedTypes.includes(AUTH_TYPE_FACIAL)
  const hasFinger = supportedTypes.includes(AUTH_TYPE_FINGERPRINT)

  if (platform === 'ios') {
    if (hasFace) return 'Face ID'
    if (hasFinger) return 'Touch ID'
    return '생체 인증'
  }

  // Android / other platforms: never show Apple's "Face ID" trademark
  if (hasFinger && hasFace) return '지문 · 얼굴 인증'
  if (hasFinger) return '지문 인증'
  if (hasFace) return '얼굴 인증'
  return '생체 인증'
}
