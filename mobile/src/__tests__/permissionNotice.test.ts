import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PERMISSION_NOTICE_ITEMS,
  shouldShowPermissionNotice,
} from '../utils/permissionNotice.ts'

test('shouldShowPermissionNotice shows only once on Android and never on iOS', () => {
  assert.equal(shouldShowPermissionNotice({ platform: 'android', acknowledged: false }), true)
  assert.equal(shouldShowPermissionNotice({ platform: 'android', acknowledged: true }), false)
  assert.equal(shouldShowPermissionNotice({ platform: 'ios', acknowledged: false }), false)
  assert.equal(shouldShowPermissionNotice({ platform: 'ios', acknowledged: true }), false)
})

test('PERMISSION_NOTICE_ITEMS declares camera and media as optional permissions', () => {
  const ids = PERMISSION_NOTICE_ITEMS.map((item) => item.id)
  assert.deepEqual(ids, ['camera', 'media'])
  assert.equal(
    PERMISSION_NOTICE_ITEMS.every((item) => item.required === false && item.purpose.length > 0),
    true,
  )
})
