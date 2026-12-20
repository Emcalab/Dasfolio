import React, { useRef, useState } from 'react'
import { ActivityIndicator, Alert, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Switch, Text, TextInput, View } from 'react-native'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { MobileFilter } from '@contracts/types'
import { mobileApi } from '@/api/client'
import { useSessionStore } from '@/store/sessionStore'
import { useTheme } from '@/theme/ThemeProvider'
import { FilterPill } from './MinimalPrimitives'

export function LinkAlbum({ filter, title }: { filter: MobileFilter; title?: string }) {
  const owner = useSessionStore(s => s.meta?.preset === 'owner' && s.hasScope('curate:write'))
  const { colors } = useTheme()
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [recursive, setRecursive] = useState(true)
  const [saving, setSaving] = useState(false)
  const lock = useRef(false)
  const albums = useQuery({ queryKey: ['mobile-albums'], queryFn: () => mobileApi.listAlbums(), enabled: open && owner })
  if (!owner || filter.album_id != null || !Object.entries(filter).some(
    ([key, value]) => !['sort', 'stack_pairs'].includes(key) && value != null && value !== ''
  )) return null

  async function save(id?: number) {
    if (lock.current || (!id && !name.trim())) return
    lock.current = true
    setSaving(true)
    try {
      const result = await mobileApi.saveAlbumFromFilter({
        mode: id ? 'append' : 'create', album_id: id, name: id ? undefined : name.trim(),
        filter, auto_add: true, recursive: recursive && filter.dir_path != null,
      })
      void client.invalidateQueries({ queryKey: ['mobile-albums'] })
      setOpen(false)
      Alert.alert('앨범 연동 완료', result.added + '개를 추가했습니다. 앞으로 조건에 맞는 사진도 자동으로 추가됩니다.')
    } catch (e) {
      Alert.alert('연동 실패', e instanceof Error ? e.message : '서버 연결을 확인해 주세요.')
    } finally {
      lock.current = false
      setSaving(false)
    }
  }

  return (
    <View>
      <FilterPill label="앨범 연동" active={open} onPress={() => {
        setName(title || filter.q || '')
        setRecursive(true)
        setOpen(true)
      }} />
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => { if (!saving) setOpen(false) }}>
        <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={{ flex: 1, justifyContent: 'center', padding: 20, backgroundColor: colors.scrim }}>
          <View style={{ maxHeight: '85%', padding: 20, gap: 14, backgroundColor: colors.surface, borderRadius: 18 }}>
            <Text style={{ color: colors.text, fontSize: 18, fontWeight: '700' }}>앨범 자동 추가</Text>
            <Text style={{ color: colors.textSecondary }}>
              {filter.dir_path || title || filter.q || '현재 조건'}에 맞는 사진을 지금부터 계속 추가합니다. 연동 해제와 주기 변경은 웹에서 가능합니다.
            </Text>
            {filter.dir_path != null && <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
              <Text style={{ color: colors.text }}>하위 폴더 포함</Text>
              <Switch disabled={saving} value={recursive} onValueChange={setRecursive} />
            </View>}
            <TextInput editable={!saving} placeholder="새 앨범 이름" placeholderTextColor={colors.textMuted}
              value={name} onChangeText={setName} style={{ color: colors.text, padding: 12, borderRadius: 8, backgroundColor: colors.surfaceElevated }} />
            <Pressable disabled={saving || !name.trim()} onPress={() => save()}>
              <Text style={{ color: name.trim() ? colors.accent : colors.textMuted }}>새 앨범에 연결</Text>
            </Pressable>
            {saving ? <ActivityIndicator /> : <ScrollView keyboardShouldPersistTaps="handled">
              <Text style={{ color: colors.textSecondary }}>기존 앨범에 연결</Text>
              {albums.isError && <Text onPress={() => albums.refetch()} style={{ color: colors.accent }}>목록 다시 불러오기</Text>}
              {albums.data?.albums.map(album => <Pressable key={album.id} onPress={() => save(album.id)} style={{ paddingVertical: 13 }}>
                <Text style={{ color: colors.text }}>{album.name}</Text>
              </Pressable>)}
            </ScrollView>}
            <Pressable disabled={saving} onPress={() => setOpen(false)}>
              <Text style={{ color: colors.textSecondary, textAlign: 'right' }}>취소</Text>
            </Pressable>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  )
}
