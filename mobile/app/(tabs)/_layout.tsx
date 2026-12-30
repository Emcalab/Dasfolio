import React from 'react'
import { StyleSheet } from 'react-native'
import { Tabs } from 'expo-router'
import { FolderKanban, Images, LayoutGrid, Map as MapIcon, Search, Users } from 'lucide-react-native'
import { useTheme } from '@/theme/ThemeProvider'

export const unstable_settings = {
  initialRouteName: 'library',
}

export default function TabsLayout() {
  const { colors } = useTheme()

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.text,
        tabBarInactiveTintColor: colors.textMuted,
        tabBarStyle: {
          backgroundColor: colors.tabBarBg,
          borderTopColor: colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
        },
        tabBarLabelStyle: {
          fontSize: 10,
          fontWeight: '500',
        },
      }}
    >
      <Tabs.Screen
        name="library"
        options={{
          title: '보관함',
          tabBarIcon: ({ color, size }) => <FolderKanban size={size - 2} color={color} strokeWidth={1.8} />,
        }}
      />
      <Tabs.Screen
        name="index"
        options={{
          title: '사진',
          tabBarIcon: ({ color, size }) => <Images size={size - 2} color={color} strokeWidth={1.8} />,
        }}
      />
      <Tabs.Screen
        name="map"
        options={{
          title: '지도',
          tabBarIcon: ({ color, size }) => <MapIcon size={size - 2} color={color} strokeWidth={1.8} />,
        }}
      />
      <Tabs.Screen
        name="search"
        options={{
          title: '검색',
          tabBarIcon: ({ color, size }) => <Search size={size - 2} color={color} strokeWidth={1.8} />,
        }}
      />
      <Tabs.Screen
        name="people"
        options={{
          title: '인물',
          tabBarIcon: ({ color, size }) => <Users size={size - 2} color={color} strokeWidth={1.8} />,
        }}
      />
      <Tabs.Screen
        name="overview"
        options={{
          title: '개요',
          tabBarIcon: ({ color, size }) => <LayoutGrid size={size - 2} color={color} strokeWidth={1.8} />,
        }}
      />
    </Tabs>
  )
}
