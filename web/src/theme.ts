import {createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode} from 'react'
import {api, post} from './api'
import {setToneTheme} from './theme-colors.ts'

// The site's colour theme. public/theme-init.js applies the saved choice
// before the first paint with the same rules; this keeps it in step while the
// app runs, follows the device when asked to, and keeps the member's choice
// on the account so that every device shows the same one.
export type ThemeChoice = 'dark' | 'light' | 'system'
export type Theme = 'dark' | 'light'
export const themeStorageKey = 'twstock:theme'
export const themeChoices: [ThemeChoice, string][] = [['dark', '深色'], ['light', '明亮'], ['system', '跟隨系統']]
export const themeLabel = (choice: ThemeChoice) => themeChoices.find(([id]) => id === choice)![1]
export const isThemeChoice = (value: unknown): value is ThemeChoice => value === 'dark' || value === 'light' || value === 'system'

/** The device's saved choice, or null when it has none. */
export function storedThemeChoice(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): ThemeChoice | null {
  try { const value = storage?.getItem(themeStorageKey); return isThemeChoice(value) ? value : null } catch { return null }
}
export const resolveTheme = (choice: ThemeChoice, prefersLight: boolean): Theme =>
  choice === 'light' || (choice === 'system' && prefersLight) ? 'light' : 'dark'
// The browser chrome (mobile address bar) follows the page background.
export const themeColor: Record<Theme, string> = {dark: '#0c1018', light: '#f3f5f8'}

const lightQuery = '(prefers-color-scheme: light)'
const prefersLight = () => !!globalThis.matchMedia?.(lightQuery).matches

function applyTheme(theme: Theme, choice: ThemeChoice) {
  const root = document.documentElement
  root.dataset.theme = theme
  root.dataset.themeChoice = choice
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', themeColor[theme])
}

type ThemeState = {
  choice: ThemeChoice
  theme: Theme
  /** The member picks a theme: kept on this device and, signed in, on the account. */
  choose: (choice: ThemeChoice) => void
  /** Signs the account in or out of the theme (undefined when signed out). */
  account: (userID: number | undefined) => void
}
const ThemeContext = createContext<ThemeState>({choice: 'dark', theme: 'dark', choose: () => {}, account: () => {}})
export const useTheme = () => useContext(ThemeContext)

export function ThemeProvider({children}: {children: ReactNode}) {
  const [choice, setChoice] = useState<ThemeChoice>(() => storedThemeChoice() ?? 'dark')
  const [light, setLight] = useState(prefersLight)
  const signedIn = useRef<number | undefined>(undefined)
  const theme = resolveTheme(choice, light)
  // Charts read their colours while the tree below renders.
  setToneTheme(theme)
  useEffect(() => applyTheme(theme, choice), [theme, choice])
  useEffect(() => {
    if (choice !== 'system' || !globalThis.matchMedia) return
    const media = globalThis.matchMedia(lightQuery), changed = () => setLight(media.matches)
    changed()
    media.addEventListener('change', changed)
    return () => media.removeEventListener('change', changed)
  }, [choice])
  const keep = useCallback((next: ThemeChoice) => {
    setChoice(next)
    try { localStorage.setItem(themeStorageKey, next) } catch { /* private mode: this page only */ }
  }, [])
  const choose = useCallback((next: ThemeChoice) => {
    keep(next)
    if (signedIn.current) void post('/preferences/theme', {theme: next}, 'PUT').catch(() => {})
  }, [keep])
  const account = useCallback((userID: number | undefined) => {
    if (signedIn.current === userID) return
    signedIn.current = userID
    if (!userID) return
    // The account's choice wins; a device chosen before the account had one
    // gives the account its choice.
    void api<{theme: ThemeChoice | null}>('/preferences/theme').then(saved => {
      if (signedIn.current !== userID) return
      if (isThemeChoice(saved.theme)) keep(saved.theme)
      else {
        const device = storedThemeChoice()
        if (device) void post('/preferences/theme', {theme: device}, 'PUT').catch(() => {})
      }
    }).catch(() => {})
  }, [keep])
  const value = useMemo(() => ({choice, theme, choose, account}), [choice, theme, choose, account])
  return createElement(ThemeContext.Provider, {value}, children)
}
