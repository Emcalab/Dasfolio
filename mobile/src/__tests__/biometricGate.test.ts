import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AUTH_TYPE_FACIAL,
  AUTH_TYPE_FINGERPRINT,
  canEnableAppLock,
  resolveBiometricLabel,
} from '../security/biometricLabel.ts'

test('resolveBiometricLabel never returns Face ID on Android', () => {
  assert.equal(
    resolveBiometricLabel({
      platform: 'android',
      hasHardware: true,
      isEnrolled: true,
      supportedTypes: [AUTH_TYPE_FACIAL],
    }),
    '얼굴 인증',
  )
  assert.equal(
    resolveBiometricLabel({
      platform: 'android',
      hasHardware: true,
      isEnrolled: true,
      supportedTypes: [AUTH_TYPE_FINGERPRINT, AUTH_TYPE_FACIAL],
    }),
    '지문 · 얼굴 인증',
  )
  assert.equal(
    resolveBiometricLabel({
      platform: 'android',
      hasHardware: true,
      isEnrolled: true,
      supportedTypes: [AUTH_TYPE_FINGERPRINT],
    }),
    '지문 인증',
  )
})

test('resolveBiometricLabel returns Face ID / Touch ID on iOS and falls back when unenrolled', () => {
  assert.equal(
    resolveBiometricLabel({
      platform: 'ios',
      hasHardware: true,
      isEnrolled: true,
      supportedTypes: [AUTH_TYPE_FACIAL],
    }),
    'Face ID',
  )
  assert.equal(
    resolveBiometricLabel({
      platform: 'ios',
      hasHardware: true,
      isEnrolled: true,
      supportedTypes: [AUTH_TYPE_FINGERPRINT],
    }),
    'Touch ID',
  )
  assert.equal(
    resolveBiometricLabel({
      platform: 'android',
      hasHardware: true,
      isEnrolled: false,
      supportedTypes: [AUTH_TYPE_FACIAL],
    }),
    '기기 암호',
  )
})

test('canEnableAppLock blocks lock on devices without any lock and blocks strict biometric when unenrolled', () => {
  const noLock = canEnableAppLock({
    available: false,
    deviceHasLock: false,
    strictBiometricOnly: false,
  })
  assert.equal(noLock.allowed, false)
  assert.match(noLock.reason || '', /화면 잠금/)

  const pinOnly = canEnableAppLock({
    available: false,
    deviceHasLock: true,
    strictBiometricOnly: false,
  })
  assert.equal(pinOnly.allowed, true)

  const strictWithoutBio = canEnableAppLock({
    available: false,
    deviceHasLock: true,
    strictBiometricOnly: true,
  })
  assert.equal(strictWithoutBio.allowed, false)
  assert.match(strictWithoutBio.reason || '', /생체 인증/)

  const bioReady = canEnableAppLock({
    available: true,
    deviceHasLock: true,
    strictBiometricOnly: true,
  })
  assert.equal(bioReady.allowed, true)
})
