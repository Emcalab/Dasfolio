import React, { useRef, useState } from 'react'
import {
  Alert, Switch, ActivityIndicator, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet,
  Text, TextInput, View,
} from 'react-native'
import { useSessionStore } from '@/store/sessionStore'
import { mobileApi } from '@/api/client'
import { useTheme } from '@/theme/ThemeProvider'

interface Props {
  ids: number[]
  onClose: () => void
  onSaved: (count: number) => void
}

function formatDay(value: string) {
  const digits = value.replace(/[^0-9]/g, '').slice(0, 8)
  return [digits.slice(0, 4), digits.slice(4, 6), digits.slice(6)].filter(Boolean).join('-')
}

export function MetadataEditor({ ids, onClose, onSaved }: Props) {
  const { colors } = useTheme()
  const allowed = useSessionStore(s => s.meta?.preset === 'owner' && s.meta.scopes.includes('metadata:write'))
  const [originals, setOriginals] = useState(false)
  const [day, setDay] = useState('')
  const [place, setPlace] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const lock = useRef(false)
  const parsed = new Date(day + 'T00:00:00Z')
  const invalid = !!day && (day.length !== 10 || day.startsWith('0000') ||
    !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day)
  const disabled = saving || (originals && (!allowed || ids.length > 20)) || invalid || ids.length > 1000 || (!day && !place.trim())
  const input = [styles.input, { backgroundColor: colors.surfaceElevated, color: colors.text, borderColor: colors.border }]
  const label = { color: colors.text, fontSize: 15 }
  const hint = { color: colors.textSecondary, fontSize: 13, lineHeight: 20 }

  async function save() {
    if (lock.current || disabled) return
    lock.current = true
    setSaving(true)
    setError('')
    try {
      const result = await mobileApi.editMetadata({
        write_originals: originals || undefined,
        media_ids: ids, capture_date: day || undefined, place_name: place.trim() || undefined,
      })
      onSaved(result.updated)
    } catch (e) {
      setError(e instanceof Error ? e.message : '저장하지 못했습니다. 연결 상태를 확인해 주세요.')
      lock.current = false
      setSaving(false)
    }
  }

  return (
    <Modal visible transparent animationType="fade" onRequestClose={() => { if (!lock.current) onClose() }}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={[styles.screen, { backgroundColor: colors.scrim }]}>
        <View style={[styles.card, { backgroundColor: colors.surface }]}>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
            <Text style={[label, styles.title]}>선택한 {ids.length}개 정보 수정</Text>
            <Text style={hint}>입력한 항목만 일괄 변경합니다. 묶음은 선택한 대표 사진에만 적용됩니다.</Text>
            <Text style={label}>촬영 날짜</Text>
            <TextInput accessibilityLabel="촬영 날짜" editable={!saving} style={input}
              keyboardType="number-pad" placeholder="YYYY-MM-DD" placeholderTextColor={colors.textMuted}
              value={day} onChangeText={(v) => setDay(formatDay(v))} />
            <Text style={hint}>{invalid ? '연월일 8자리를 확인해 주세요.' : '기존 촬영 시각은 유지하고, 시각이 없으면 00:00으로 저장합니다.'}</Text>
            <Text style={label}>장소명</Text>
            <TextInput accessibilityLabel="장소명" editable={!saving} style={input} maxLength={150}
              placeholder="예: 한강공원" placeholderTextColor={colors.textMuted}
              value={place} onChangeText={setPlace} />
            <View style={[styles.actions, { alignItems: 'center', justifyContent: 'space-between' }]}>
              <Text style={label}>JPEG 원본에도 저장</Text>
              <Switch accessibilityLabel="JPEG 원본에도 저장" value={originals}
                disabled={saving || !allowed} onValueChange={setOriginals} />
            </View>
            <Text style={hint}>{!allowed ? '원본 수정은 웹에서 해당 권한을 허용해 소유자로 다시 연결해 주세요.' :
              originals ? '한 번에 JPEG 20개까지 가능합니다. 같은 폴더에 숨김 백업(.bak)이 남습니다.' :
              'Dasfolio에만 저장됩니다.'} GPS 좌표는 유지됩니다.</Text>
            {ids.length > 1000 && <Text style={label}>한 번에 1,000개까지 수정할 수 있습니다.</Text>}
            {!!error && <Text accessibilityRole="alert" style={label}>{error}</Text>}
            <View style={styles.actions}>
              <Pressable accessibilityRole="button" disabled={saving} style={styles.button} onPress={onClose}>
                <Text style={label}>취소</Text>
              </Pressable>
              <Pressable accessibilityRole="button" disabled={disabled} onPress={() => {
                if (!originals) return void save()
                Alert.alert('원본 ' + ids.length + '개를 수정할까요?',
                  '입력한 정보를 파일에도 기록합니다. 파일을 공유하면 이 정보도 포함됩니다.', [
                    { text: '취소', style: 'cancel' },
                    { text: '원본 수정', style: 'destructive', onPress: save },
                  ])
              }}
                style={[styles.button, { backgroundColor: colors.text, opacity: disabled ? 0.45 : 1 }]}>
                {saving ? <ActivityIndicator color={colors.bg} /> :
                  <Text style={{ color: colors.bg, fontWeight: '600' }}>{ids.length}개에 적용</Text>}
              </Pressable>
            </View>
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 20 },
  card: { width: '100%', maxWidth: 460, maxHeight: '90%', borderRadius: 18, overflow: 'hidden' },
  content: { padding: 20, gap: 12 },
  title: { fontSize: 19, fontWeight: '700' },
  input: { minHeight: 46, borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, paddingHorizontal: 12, fontSize: 16 },
  actions: { flexDirection: 'row', gap: 8, marginTop: 6 },
  button: { flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 46, borderRadius: 12 },
})
