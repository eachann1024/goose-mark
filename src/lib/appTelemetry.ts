import {
  initTelemetry,
  track,
} from './telemetry'
import { getDbStorage } from './utoolsDb'

const KNOWN_ENTRIES = new Set(['bookmarks', 'ai_save', 'quick_save', 'bm_tpl', 'web'])

let initialized = false
let currentModule = 'list'
let lastTrackedEnterSerial = 0
let lastEnterEntry = ''
let lastEnterAt = 0

function normalizeEntry(raw?: unknown): string {
  const code = typeof raw === 'string' ? raw.trim() : ''
  if (code.startsWith('bm_tpl:')) return 'bm_tpl'
  if (KNOWN_ENTRIES.has(code)) return code
  return typeof window !== 'undefined' && window.utools ? 'bookmarks' : 'web'
}

function readTheme(): string {
  if (typeof document === 'undefined') return ''
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

function readOsVersion(): string {
  if (typeof window === 'undefined') return ''
  return window.__gooseSystemInfo?.osVersion || ''
}

function readArch(): string {
  if (typeof window === 'undefined') return ''
  return window.__gooseSystemInfo?.arch || ''
}

export function resolveInitialEntry(): string {
  if (typeof window === 'undefined') return 'web'
  if (!window.utools) return 'web'
  const pending = window.__gooseMarksPendingPluginEnterEvents
  if (Array.isArray(pending) && pending.length > 0) {
    const picked =
      [...pending].reverse().find((item) => typeof item?.params?.code === 'string' && item.params.code.startsWith('bm_tpl:')) ??
      pending[pending.length - 1]
    if (picked?.params?.code) return normalizeEntry(picked.params.code)
  }
  const lastParams = window.__gooseMarksLastPluginEnterParams
  return normalizeEntry(lastParams?.code)
}

export function initAppTelemetry() {
  if (initialized) return
  initialized = true

  const version = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0'
  try {
    getDbStorage()?.removeItem('goose:telemetry:v1')
  } catch {}

  initTelemetry({
    project: 'mark',
    version,
    theme: readTheme,
    osVersion: readOsVersion,
    arch: readArch,
    module: () => currentModule,
  })
}

export function setTelemetryModule(mod: string) {
  if (mod) currentModule = mod
}

export function trackAppOpen(rawEntry?: unknown, coldMs?: number) {
  const entry = normalizeEntry(rawEntry)
  const now = Date.now()
  if (coldMs === undefined && entry === 'bookmarks' && lastEnterEntry === 'bm_tpl' && now - lastEnterAt <= 1000) {
    return
  }
  if (typeof window !== 'undefined') {
    const serial = window.__gooseMarksLastPluginEnterSerial || 0
    if (coldMs !== undefined) {
      lastTrackedEnterSerial = serial
    } else if (serial > 0 && serial <= lastTrackedEnterSerial) {
      return
    } else if (serial > 0) {
      lastTrackedEnterSerial = serial
    }
  }
  lastEnterEntry = entry
  lastEnterAt = now
  track('app.open')
}
