interface UToolsDbDoc<T = unknown> {
  _id: string
  _rev?: string
  _deleted?: boolean
  data?: T
}

interface RawUToolsDbResult {
  ok?: boolean
  id?: string
  rev?: string
  error?: unknown
  message?: string
  name?: string
}

export interface UToolsDbOkResult {
  ok: true
  id: string
  rev?: string
}

export interface UToolsDbErrorResult {
  ok: false
  id: string
  error: unknown
  name?: string
  message?: string
}

/** Normalized uTools DB write result: `ok` is always a strict boolean, never `undefined`. */
export type UToolsDbResult = UToolsDbOkResult | UToolsDbErrorResult

export interface UToolsDbBulkWriteResult {
  ok: boolean
  failedIds: string[]
  results: UToolsDbResult[]
}

interface UToolsDbStorage {
  getItem: (key: string) => unknown
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

interface UToolsDbApi {
  put: <T>(doc: UToolsDbDoc<T>) => RawUToolsDbResult
  get: <T>(id: string) => UToolsDbDoc<T> | null
  remove: (id: string) => RawUToolsDbResult
  bulkDocs?: (docs: Array<UToolsDbDoc<unknown>>) => RawUToolsDbResult[]
  allDocs: <T>(prefix?: string) => Array<UToolsDbDoc<T>>
  postAttachment?: (id: string, data: Uint8Array, type: string) => RawUToolsDbResult
  getAttachment?: (id: string) => Uint8Array | null
  getAttachmentType?: (id: string) => string | null
  promises?: {
    put?: <T>(doc: UToolsDbDoc<T>) => Promise<RawUToolsDbResult>
    get?: <T>(id: string) => Promise<UToolsDbDoc<T> | null>
    remove?: (id: string) => Promise<RawUToolsDbResult>
    allDocs?: <T>(prefix?: string) => Promise<Array<UToolsDbDoc<T>>>
    bulkDocs?: (docs: Array<UToolsDbDoc<unknown>>) => Promise<RawUToolsDbResult[]>
    postAttachment?: (id: string, data: Uint8Array, type: string) => Promise<RawUToolsDbResult>
    getAttachment?: (id: string) => Promise<Uint8Array | null>
    getAttachmentType?: (id: string) => Promise<string | null>
  }
}

interface UToolsApi {
  dbStorage?: UToolsDbStorage
  db?: UToolsDbApi
}

export interface HostDoc<T> {
  _id: string
  _rev?: string
  data: T
}

export interface HostWriteDoc<T = unknown> {
  _id: string
  _rev?: string
  _deleted?: boolean
  data?: T
}

const STORAGE_SYNC_CHANNEL = 'goose-marks-storage-sync'

const getUtoolsApi = (): UToolsApi | undefined =>
  typeof window !== 'undefined' ? (window as unknown as { utools?: UToolsApi }).utools : undefined

export const isUToolsDbAvailable = (): boolean => Boolean(getUtoolsApi()?.db)

export const getDbStorage = (): UToolsDbStorage | null => {
  const storage = getUtoolsApi()?.dbStorage
  if (!storage) return null
  if (
    typeof storage.getItem !== 'function' ||
    typeof storage.setItem !== 'function' ||
    typeof storage.removeItem !== 'function'
  ) {
    return null
  }
  return storage
}

export const getDoc = <T>(id: string): HostDoc<T> | null => {
  try {
    return (getUtoolsApi()?.db?.get<T>(id) as HostDoc<T> | null | undefined) ?? null
  } catch {
    return null
  }
}

export const getDocAsync = async <T>(id: string, strict = false): Promise<HostDoc<T> | null> => {
  const db = getUtoolsApi()?.db
  if (!db) return null
  try {
    if (db.promises?.get) {
      return (await db.promises.get<T>(id)) as HostDoc<T> | null
    }
    return (db.get<T>(id) as HostDoc<T> | null) ?? null
  } catch (error) {
    if (strict) throw error
    return null
  }
}

export const allDocs = <T>(prefix = ''): Array<HostDoc<T>> => {
  try {
    return (getUtoolsApi()?.db?.allDocs<T>(prefix) as Array<HostDoc<T>> | undefined) ?? []
  } catch {
    return []
  }
}

export const allDocsAsync = async <T>(prefix = '', strict = false): Promise<Array<HostDoc<T>>> => {
  const db = getUtoolsApi()?.db
  if (!db) return []
  try {
    if (db.promises?.allDocs) {
      return (await db.promises.allDocs<T>(prefix)) as Array<HostDoc<T>>
    }
    return db.allDocs<T>(prefix) as Array<HostDoc<T>>
  } catch (error) {
    if (strict) throw error
    return []
  }
}

// uTools / PouchDB returns `{ id, name, error: true, message }` without `ok: false` on failure.
// Normalize every write response at this boundary so callers can rely on `result.ok`.
const normalizeDbResult = (
  id: string,
  raw: RawUToolsDbResult | null | undefined,
  fallbackError: unknown = 'uTools db operation failed'
): UToolsDbResult => {
  const resolvedId = typeof raw?.id === 'string' && raw.id ? raw.id : id
  if (raw && raw.ok === true && !raw.error) {
    return typeof raw.rev === 'string' && raw.rev
      ? { ok: true, id: resolvedId, rev: raw.rev }
      : { ok: true, id: resolvedId }
  }
  return {
    ok: false,
    id: resolvedId,
    error: raw?.error ?? raw?.message ?? raw?.name ?? fallbackError,
    ...(raw?.name !== undefined ? { name: raw.name } : {}),
    ...(raw?.message !== undefined ? { message: raw.message } : {})
  }
}

export const isUToolsDbConflict = (result: UToolsDbResult): boolean =>
  !result.ok &&
  (result.name === 'conflict' ||
    result.error === 'conflict' ||
    /conflict/i.test(result.message || ''))

export const putDoc = <T>(id: string, data: T, rev?: string): UToolsDbResult => {
  const db = getUtoolsApi()?.db
  if (!db) return { ok: false, id, error: 'uTools db unavailable' }
  try {
    return normalizeDbResult(id, db.put(rev ? { _id: id, _rev: rev, data } : { _id: id, data }))
  } catch (error) {
    return { ok: false, id, error }
  }
}

export const putDocWithRetry = <T>(id: string, data: T): UToolsDbResult => {
  const current = getDoc<T>(id)
  let result = putDoc(id, data, current?._rev)
  if (result.ok) return result

  const latest = getDoc<T>(id)
  result = putDoc(id, data, latest?._rev)
  return result
}

const normalizeWriteDoc = (doc: HostWriteDoc): HostWriteDoc => {
  if (doc._rev !== undefined) return doc
  const { _rev: _ignored, ...rest } = doc
  return rest
}

/**
 * 优先走 uTools 官方 promises.bulkDocs，把多次同步 host 调用合并为一次异步批量写。
 * 老版本没有 promises/bulkDocs 时保留逐条兼容路径。
 * 不替换调用方的 _rev 重试：冲突表示编辑基线已失效，必须交回上层处理。
 */
export const bulkWriteDocs = async (docs: HostWriteDoc[]): Promise<UToolsDbBulkWriteResult> => {
  if (docs.length === 0) return { ok: true, failedIds: [], results: [] }
  const db = getUtoolsApi()?.db
  if (!db) return { ok: false, failedIds: docs.map((doc) => doc._id), results: [] }
  const payload = docs.map(normalizeWriteDoc)

  let rawResults: Array<RawUToolsDbResult | undefined>
  let caughtError: unknown
  try {
    if (db.promises?.bulkDocs) {
      rawResults = await db.promises.bulkDocs(payload)
    } else if (db.bulkDocs) {
      rawResults = db.bulkDocs(payload)
    } else {
      rawResults = []
      for (const doc of payload) {
        let raw: RawUToolsDbResult
        try { raw = db.put(doc) }
        catch (error) { raw = { ok: false, id: doc._id, error } }
        const normalized = normalizeDbResult(doc._id, raw)
        rawResults.push(normalized)
        if (!normalized.ok) break
      }
    }
  } catch (error) {
    caughtError = error
    rawResults = []
  }

  const results = payload.map((doc, index) =>
    normalizeDbResult(doc._id, Array.isArray(rawResults) ? rawResults[index] : undefined, caughtError ?? 'uTools db operation failed')
  )
  const failedIds = results.filter((result) => !result.ok).map((result) => result.id)
  return { ok: failedIds.length === 0, failedIds, results }
}

/**
 * 同步批量写入：仅在 onPluginOut / pagehide / beforeunload 等宿主即将挂起或销毁窗口的退出路径使用，
 * 确保尚未落盘的新增/编辑在渲染进程退出前同步写入 uTools 数据库。
 */
export const bulkWriteDocsSync = (docs: HostWriteDoc[]): UToolsDbBulkWriteResult => {
  if (docs.length === 0) return { ok: true, failedIds: [], results: [] }
  const db = getUtoolsApi()?.db
  if (!db) return { ok: false, failedIds: docs.map((doc) => doc._id), results: [] }
  const payload = docs.map(normalizeWriteDoc)

  let rawResults: Array<RawUToolsDbResult | undefined>
  let caughtError: unknown
  try {
    if (db.bulkDocs) {
      rawResults = db.bulkDocs(payload)
    } else {
      rawResults = []
      for (const doc of payload) {
        let raw: RawUToolsDbResult
        try { raw = db.put(doc) }
        catch (error) { raw = { ok: false, id: doc._id, error } }
        const normalized = normalizeDbResult(doc._id, raw)
        rawResults.push(normalized)
        if (!normalized.ok) break
      }
    }
  } catch (error) {
    caughtError = error
    rawResults = []
  }

  const results = payload.map((doc, index) =>
    normalizeDbResult(doc._id, Array.isArray(rawResults) ? rawResults[index] : undefined, caughtError ?? 'uTools db operation failed')
  )
  const failedIds = results.filter((result) => !result.ok).map((result) => result.id)
  return { ok: failedIds.length === 0, failedIds, results }
}

export const removeDoc = (id: string): UToolsDbResult => {
  const db = getUtoolsApi()?.db
  if (!db) return { ok: false, id, error: 'uTools db unavailable' }
  try {
    return normalizeDbResult(id, db.remove(id))
  } catch (error) {
    return { ok: false, id, error }
  }
}

export const removeDocAsync = async (id: string): Promise<UToolsDbResult> => {
  const db = getUtoolsApi()?.db
  if (!db?.promises?.remove) return removeDoc(id)
  try {
    return normalizeDbResult(id, await db.promises.remove(id))
  } catch (error) {
    return { ok: false, id, error }
  }
}

export const postAttachment = (id: string, data: Uint8Array, type: string): UToolsDbResult => {
  const db = getUtoolsApi()?.db
  if (!db?.postAttachment) return { ok: false, id, error: 'uTools attachment unavailable' }
  try {
    return normalizeDbResult(id, db.postAttachment(id, data, type))
  } catch (error) {
    return { ok: false, id, error }
  }
}

export const postAttachmentAsync = async (id: string, data: Uint8Array, type: string): Promise<UToolsDbResult> => {
  const db = getUtoolsApi()?.db
  if (!db) return { ok: false, id, error: 'uTools attachment unavailable' }
  try {
    if (db.promises?.postAttachment) {
      return normalizeDbResult(id, await db.promises.postAttachment(id, data, type))
    }
    if (db.postAttachment) {
      return normalizeDbResult(id, db.postAttachment(id, data, type))
    }
    return { ok: false, id, error: 'uTools attachment unavailable' }
  } catch (error) {
    return { ok: false, id, error }
  }
}

export const getAttachment = (id: string): Uint8Array | null => {
  try {
    return getUtoolsApi()?.db?.getAttachment?.(id) ?? null
  } catch {
    return null
  }
}

export const getAttachmentAsync = async (id: string): Promise<Uint8Array | null> => {
  const db = getUtoolsApi()?.db
  if (!db) return null
  try {
    if (db.promises?.getAttachment) {
      return (await db.promises.getAttachment(id)) ?? null
    }
    return db.getAttachment?.(id) ?? null
  } catch {
    return null
  }
}

export const getAttachmentType = (id: string): string | null => {
  try {
    return getUtoolsApi()?.db?.getAttachmentType?.(id) ?? null
  } catch {
    return null
  }
}

export const getAttachmentTypeAsync = async (id: string): Promise<string | null> => {
  const db = getUtoolsApi()?.db
  if (!db) return null
  try {
    if (db.promises?.getAttachmentType) {
      return (await db.promises.getAttachmentType(id)) ?? null
    }
    return db.getAttachmentType?.(id) ?? null
  } catch {
    return null
  }
}

const clientId =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

let broadcastChannel: BroadcastChannel | null = null
try {
  broadcastChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(STORAGE_SYNC_CHANNEL) : null
} catch {
  broadcastChannel = null
}

if (broadcastChannel && typeof window !== 'undefined') {
  broadcastChannel.onmessage = (event) => {
    const { key, value, source } = event.data ?? {}
    if (source === clientId || typeof key !== 'string') return
    window.dispatchEvent(new CustomEvent('storage-sync', { detail: { key, value } }))
  }
}

export const emitStorageSync = (key: string, value: string | null): void => {
  broadcastChannel?.postMessage({ key, value, source: clientId })
}
