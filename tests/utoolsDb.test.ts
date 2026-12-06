import { beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

type RawDoc = { _id: string; _rev?: string; data?: unknown; _deleted?: boolean }
type RawResult = { ok?: boolean; id?: string; rev?: string; error?: unknown; name?: string; message?: string }

const docs = new Map<string, { _id: string; _rev: string; data: unknown }>()
const attachments = new Map<string, { data: Uint8Array; type: string }>()
let revCounter = 0
let putOverride: ((doc: RawDoc) => RawResult) | null = null
let removeOverride: ((id: string) => RawResult) | null = null
let bulkDocsOverride: ((list: RawDoc[]) => Array<RawResult | undefined>) | null = null
let postAttachmentOverride: ((id: string, data: Uint8Array, type: string) => RawResult) | null = null
const putCalls: RawDoc[] = []

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v))

// uTools / PouchDB returns `{ id, name, error: true, message }` with NO `ok` field on failure.
const utoolsConflict = (id: string): RawResult => ({
  id,
  name: 'conflict',
  error: true,
  message: 'Document update conflict'
})

const defaultPut = (doc: RawDoc): RawResult => {
  putCalls.push(doc)
  if (putOverride) return putOverride(doc)
  if ('_rev' in doc && doc._rev === undefined) {
    return { id: doc._id, name: 'bad_request', error: true, message: 'Invalid rev format' }
  }
  const current = docs.get(doc._id)
  if (current && current._rev !== doc._rev) return utoolsConflict(doc._id)
  if (!current && doc._rev) return utoolsConflict(doc._id)
  if (doc._deleted) {
    docs.delete(doc._id)
    return { ok: true, id: doc._id, rev: `r${++revCounter}` }
  }
  const rev = `${++revCounter}-rev`
  docs.set(doc._id, { _id: doc._id, _rev: rev, data: clone(doc.data) })
  return { ok: true, id: doc._id, rev }
}

const localStore = new Map<string, string>()

;(globalThis as Record<string, unknown>).window = {
  utools: {
    getNativeId: () => 'device-test',
    getUser: () => null,
    db: {
      put: defaultPut,
      get: (id: string) => (docs.has(id) ? clone(docs.get(id)) : null),
      remove: (id: string) => {
        if (removeOverride) return removeOverride(id)
        const current = docs.get(id)
        if (!current) return { id, name: 'not_found', error: true, message: 'missing' }
        docs.delete(id)
        return { ok: true, id, rev: `r${++revCounter}` }
      },
      allDocs: (prefix = '') => [...docs.values()].filter((d) => d._id.startsWith(prefix)).map(clone),
      bulkDocs: (list: RawDoc[]) => (bulkDocsOverride ? bulkDocsOverride(list) : list.map(defaultPut)),
      postAttachment: (id: string, data: Uint8Array, type: string) => {
        if (postAttachmentOverride) return postAttachmentOverride(id, data, type)
        attachments.set(id, { data, type })
        return { ok: true, id, rev: `a${++revCounter}` }
      },
      promises: {
        bulkDocs: async (list: RawDoc[]) => (bulkDocsOverride ? bulkDocsOverride(list) : list.map(defaultPut)),
        postAttachment: async (id: string, data: Uint8Array, type: string) => {
          if (postAttachmentOverride) return postAttachmentOverride(id, data, type)
          attachments.set(id, { data, type })
          return { ok: true, id, rev: `a${++revCounter}` }
        }
      }
    }
  },
  localStorage: {
    getItem: (k: string) => localStore.get(k) ?? null,
    setItem: (k: string, v: string) => void localStore.set(k, v),
    removeItem: (k: string) => void localStore.delete(k)
  },
  addEventListener: () => {}
}
;(globalThis as Record<string, unknown>).document = { addEventListener: () => {}, visibilityState: 'visible' }

const utoolsDb = await import('@/lib/utoolsDb')
const { saveSettingsSnapshot } = await import('@/lib/stateRepository')
const usage = await import('@/lib/bookmarkUsage')

beforeEach(() => {
  docs.clear()
  attachments.clear()
  localStore.clear()
  putCalls.length = 0
  putOverride = null
  removeOverride = null
  bulkDocsOverride = null
  postAttachmentOverride = null
  usage.resetBookmarkUsageForTests()
})

describe('utoolsDb write result normalization', () => {
  test('putDoc normalizes real uTools errors without ok field to ok: false', () => {
    putOverride = (doc) => utoolsConflict(doc._id)
    const result = utoolsDb.putDoc('gm:test', { a: 1 })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.id).toBe('gm:test')
      expect(result.name).toBe('conflict')
      expect(result.error).toBe(true)
    }
  })

  test('putDoc normalizes ok: true paired with error to ok: false', () => {
    putOverride = (doc) => ({ ok: true, id: doc._id, error: 'conflict' })
    const result = utoolsDb.putDoc('gm:test', { a: 1 })
    expect(result.ok).toBe(false)
  })

  test('putDoc omits _rev key when rev is undefined', () => {
    const result = utoolsDb.putDoc('gm:new', { value: 1 }, undefined)
    expect(result.ok).toBe(true)
    expect(putCalls).toHaveLength(1)
    expect('_rev' in putCalls[0]).toBe(false)
  })

  test('putDocWithRetry retries when first put returns uTools error without ok field', () => {
    let attempts = 0
    putOverride = (doc) => {
      attempts++
      if (attempts === 1) return utoolsConflict(doc._id)
      const rev = `${++revCounter}-rev`
      docs.set(doc._id, { _id: doc._id, _rev: rev, data: clone(doc.data) })
      return { ok: true, id: doc._id, rev }
    }
    const result = utoolsDb.putDocWithRetry('gm:retry', { ok: 1 })
    expect(attempts).toBe(2)
    expect(result.ok).toBe(true)
  })

  test('removeDoc normalizes missing-ok error to ok: false', () => {
    const result = utoolsDb.removeDoc('gm:missing')
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.name).toBe('not_found')
    }
  })

  test('postAttachment and postAttachmentAsync normalize missing-ok errors to ok: false', async () => {
    postAttachmentOverride = (id) => utoolsConflict(id)
    const syncRes = utoolsDb.postAttachment('gm:icon/1.png', new Uint8Array([1]), 'image/png')
    expect(syncRes.ok).toBe(false)
    const asyncRes = await utoolsDb.postAttachmentAsync('gm:icon/1.png', new Uint8Array([1]), 'image/png')
    expect(asyncRes.ok).toBe(false)
  })

  test('bulkWriteDocs and bulkWriteDocsSync normalize missing-ok and missing-entry results', async () => {
    bulkDocsOverride = (list) => [utoolsConflict(list[0]._id), undefined]
    const asyncRes = await utoolsDb.bulkWriteDocs([
      { _id: 'gm:a', data: 1 },
      { _id: 'gm:b', data: 2 }
    ])
    expect(asyncRes.ok).toBe(false)
    expect(asyncRes.failedIds).toEqual(['gm:a', 'gm:b'])
    expect(asyncRes.results.map((r) => r.ok)).toEqual([false, false])

    const syncRes = utoolsDb.bulkWriteDocsSync([
      { _id: 'gm:a', data: 1 },
      { _id: 'gm:b', data: 2 }
    ])
    expect(syncRes.ok).toBe(false)
    expect(syncRes.failedIds).toEqual(['gm:a', 'gm:b'])
    expect(syncRes.results.map((r) => r.ok)).toEqual([false, false])
  })
  test('isUToolsDbConflict detects conflict errors and rejects non-conflicts', () => {
    putOverride = (doc) => utoolsConflict(doc._id)
    expect(utoolsDb.isUToolsDbConflict(utoolsDb.putDoc('gm:a', 1))).toBe(true)

    putOverride = (doc) => ({ id: doc._id, name: 'not_found', error: true, message: 'missing' })
    expect(utoolsDb.isUToolsDbConflict(utoolsDb.putDoc('gm:a', 1))).toBe(false)

    putOverride = null
    expect(utoolsDb.isUToolsDbConflict(utoolsDb.putDoc('gm:a', 1))).toBe(false)
  })
})

describe('callers must not treat missing-ok uTools DB errors as success', () => {
  test('saveSettingsSnapshot throws when uTools returns conflict error without ok: false', () => {
    putOverride = (doc) => utoolsConflict(doc._id)
    expect(() => saveSettingsSnapshot({ gridColumns: 4 })).toThrow()
  })

  test('flushBookmarkUsage keeps dirty state and retries after missing-ok conflict error', () => {
    putOverride = (doc) => utoolsConflict(doc._id)
    usage.recordBookmarkUsage('b1', { visits: 3, lastUsed: 300 })
    usage.flushBookmarkUsage()
    expect(docs.has('gm:usage:device-test')).toBe(false)

    // Once the transient conflict clears, a subsequent flush must still persist the dirty usage.
    putOverride = null
    usage.flushBookmarkUsage()
    expect(docs.get('gm:usage:device-test')?.data).toEqual({ b1: { visits: 3, lastUsed: 300 } })
  })
})

const UTOOLS_DB_METHODS = new Set([
  'put',
  'get',
  'remove',
  'allDocs',
  'bulkDocs',
  'postAttachment',
  'getAttachment',
  'getAttachmentType',
  'promises'
])

function findDirectUToolsDbAccesses(fileName: string, sourceText: string): number[] {
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )
  const lines: number[] = []
  const unwrap = (expr: ts.Expression): ts.Expression => {
    while (
      ts.isParenthesizedExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isNonNullExpression(expr) ||
      ts.isSatisfiesExpression(expr)
    ) {
      expr = expr.expression
    }
    return expr
  }
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node)) {
      const prop = node.name.text
      const target = unwrap(node.expression)
      // Catch `*.utools.db` or `utools.db` (even through `as unknown as` casts)
      if (prop === 'db') {
        const isUToolsTarget =
          (ts.isIdentifier(target) && /utools/i.test(target.text)) ||
          (ts.isPropertyAccessExpression(target) && target.name.text === 'utools')
        if (isUToolsTarget) {
          lines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1)
        }
      }
      // Catch `*.db.<uToolsDbMethod>` on any intermediate variable holding `db`
      if (UTOOLS_DB_METHODS.has(prop)) {
        const isDbTarget =
          (ts.isPropertyAccessExpression(target) && target.name.text === 'db') ||
          (ts.isIdentifier(target) && target.text === 'db')
        if (isDbTarget) {
          lines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return lines
}

describe('utools.db architectural boundary', () => {
  test('detector catches direct utools.db access including type-cast bypasses and ignores comments', () => {
    expect(findDirectUToolsDbAccesses('ok.ts', '// utools.db.put(doc)\nconst s = "utools.db.put"\n')).toEqual([])
    expect(findDirectUToolsDbAccesses('bad1.ts', 'window.utools?.db?.put({ _id: "a", data: 1 })')).not.toEqual([])
    expect(
      findDirectUToolsDbAccesses('bad2.ts', '(window.utools as unknown as { db: { put: Function } }).db.put({})')
    ).not.toEqual([])
  })

  test('only src/lib/utoolsDb.ts may access utools.db directly', () => {
    const srcRoot = path.resolve(import.meta.dir, '../src')
    const allowed = path.join(srcRoot, 'lib', 'utoolsDb.ts')
    const violations: string[] = []

    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full)
        } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts') && full !== allowed) {
          const content = fs.readFileSync(full, 'utf-8')
          const lines = findDirectUToolsDbAccesses(full, content)
          if (lines.length > 0) {
            violations.push(`${path.relative(srcRoot, full)}:${lines.join(',')}`)
          }
        }
      }
    }
    walk(srcRoot)

    expect(
      violations,
      'Direct utools.db access bypasses UToolsDbResult normalization and _rev stripping; use helpers from @/lib/utoolsDb instead.'
    ).toEqual([])
  })
})
