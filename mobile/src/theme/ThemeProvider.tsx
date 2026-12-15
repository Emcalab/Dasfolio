import React, { createContext, useContext, useMemo } from 'react'
import { useColorScheme } from 'react-native'
import { ColorPalette, DARK_PALETTE, LIGHT_PALETTE } from './tokens'

export type ThemePreference = 'dark' | 'light' | 'system'

interface ThemeContextValue {
  colors: ColorPalette
  preference: ThemePreference
  setPreference: (pref: ThemePreference) => void
}

const ThemeContext = createContext<ThemeContextValue>({
  colors: DARK_PALETTE,
  preference: 'dark',
  setPreference: () => {},
})

export function ThemeProvider({
  preference,
  onChangePreference,
  children,
}: {
  preference: ThemePreference
  onChangePreference: (pref: ThemePreference) => void
  children: React.ReactNode
}) {
  const systemScheme = useColorScheme()
  const value = useMemo<ThemeContextValue>(() => {
    const resolved =
      preference === 'system' ? (systemScheme === 'light' ? 'light' : 'dark') : preference
    return {
      colors: resolved === 'light' ? LIGHT_PALETTE : DARK_PALETTE,
      preference,
      setPreference: onChangePreference,
    }
  }, [preference, systemScheme, onChangePreference])

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext)
}
