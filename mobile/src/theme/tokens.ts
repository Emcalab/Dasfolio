/**
 * Editorial Minimal design tokens for Dasfolio Mobile.
 * Quiet monochrome chrome so photography remains the sole visual hero.
 */

export type ThemeMode = 'dark' | 'light'

export interface ColorPalette {
  mode: ThemeMode
  bg: string
  surface: string
  surfaceElevated: string
  surfacePressed: string
  border: string
  borderStrong: string
  text: string
  textSecondary: string
  textMuted: string
  accent: string
  accentSubtle: string
  positive: string
  positiveSubtle: string
  warning: string
  warningSubtle: string
  danger: string
  dangerSubtle: string
  badgeBg: string
  badgeText: string
  scrim: string
  tabBarBg: string
}

export const DARK_PALETTE: ColorPalette = {
  mode: 'dark',
  bg: '#0A0A0C',
  surface: '#131316',
  surfaceElevated: '#1B1B20',
  surfacePressed: '#232329',
  border: 'rgba(255, 255, 255, 0.08)',
  borderStrong: 'rgba(255, 255, 255, 0.14)',
  text: '#F5F5F7',
  textSecondary: '#9A9AA2',
  textMuted: '#66666E',
  accent: '#0A84FF',
  accentSubtle: 'rgba(10, 132, 255, 0.14)',
  positive: '#30D158',
  positiveSubtle: 'rgba(48, 209, 88, 0.14)',
  warning: '#FF9F0A',
  warningSubtle: 'rgba(255, 159, 10, 0.14)',
  danger: '#FF453A',
  dangerSubtle: 'rgba(255, 69, 58, 0.14)',
  badgeBg: 'rgba(10, 10, 12, 0.68)',
  badgeText: '#F5F5F7',
  scrim: 'rgba(0, 0, 0, 0.72)',
  tabBarBg: 'rgba(12, 12, 15, 0.94)',
}

export const LIGHT_PALETTE: ColorPalette = {
  mode: 'light',
  bg: '#FAFAFB',
  surface: '#FFFFFF',
  surfaceElevated: '#F2F2F5',
  surfacePressed: '#E8E8ED',
  border: 'rgba(0, 0, 0, 0.07)',
  borderStrong: 'rgba(0, 0, 0, 0.14)',
  text: '#111114',
  textSecondary: '#5B5B63',
  textMuted: '#8E8E96',
  accent: '#0066CC',
  accentSubtle: 'rgba(0, 102, 204, 0.10)',
  positive: '#1F9D45',
  positiveSubtle: 'rgba(31, 157, 69, 0.11)',
  warning: '#C97600',
  warningSubtle: 'rgba(201, 118, 0, 0.11)',
  danger: '#D92D20',
  dangerSubtle: 'rgba(217, 45, 32, 0.11)',
  badgeBg: 'rgba(17, 17, 20, 0.68)',
  badgeText: '#FFFFFF',
  scrim: 'rgba(0, 0, 0, 0.55)',
  tabBarBg: 'rgba(250, 250, 251, 0.94)',
}

export const SPACING = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
  gridGap: 2,
} as const

export const RADII = {
  sm: 8,
  md: 12,
  lg: 16,
  pill: 999,
} as const

export const TABULAR_NUMS = {
  fontVariant: ['tabular-nums'] as ('tabular-nums')[],
}
