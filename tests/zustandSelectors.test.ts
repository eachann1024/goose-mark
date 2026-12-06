import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

const SRC_ROOT = path.resolve(import.meta.dir, '../src')
const STORE_FACTORY_FILE = path.join(SRC_ROOT, 'lib', 'createSelectorStore.ts')

// Exported selectors known to allocate a fresh object or array on every call.
// Passing any of these directly to a Zustand store without `useShallow` triggers
// React 19 `useSyncExternalStore` infinite re-renders (see commit e075a91).
const FRESH_REF_SELECTORS = new Set([
  'selectAiSettings',
  'selectCurrentSubGroup',
  'selectCurrentBookmarks',
  'selectFilteredBookmarks',
  'selectAllBookmarks',
  'selectPinnedBookmarks',
  'selectRecentBookmarks'
])

function listSourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(full))
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      files.push(full)
    }
  }
  return files
}

function parseSource(fileName: string, sourceText: string): ts.SourceFile {
  return ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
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

function isZustandCreateCall(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpr(expr)
  if (!ts.isCallExpression(unwrapped)) return false
  const callee = unwrapExpr(unwrapped.expression)
  if (ts.isIdentifier(callee)) {
    return callee.text === 'create' || callee.text === 'createSelectorStore'
  }
  // Curried form: `create<T>()((set, get) => ...)`
  if (ts.isCallExpression(callee)) {
    const inner = unwrapExpr(callee.expression)
    return ts.isIdentifier(inner) && (inner.text === 'create' || inner.text === 'createSelectorStore')
  }
  return false
}

function discoverZustandStoreNames(files: string[]): Set<string> {
  const names = new Set<string>()
  for (const file of files) {
    const sf = parseSource(file, fs.readFileSync(file, 'utf-8'))
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        if (isZustandCreateCall(node.initializer)) {
          names.add(node.name.text)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return names
}

function findRawZustandCreateImports(fileName: string, sourceText: string): number[] {
  const sf = parseSource(fileName, sourceText)
  const lines: number[] = []
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue
    if (!ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== 'zustand') continue
    const bindings = stmt.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) {
        const imported = spec.propertyName?.text ?? spec.name.text
        if (imported === 'create') {
          lines.push(sf.getLineAndCharacterOfPosition(spec.getStart(sf)).line + 1)
        }
      }
    }
  }
  return lines
}

function returnsFreshObjectOrArray(fn: ts.ArrowFunction | ts.FunctionExpression): boolean {
  if (!ts.isBlock(fn.body)) {
    const body = unwrapExpr(fn.body)
    return ts.isObjectLiteralExpression(body) || ts.isArrayLiteralExpression(body)
  }
  let allocates = false
  const scan = (node: ts.Node) => {
    if (allocates) return
    if (node !== fn && (ts.isFunctionLike(node) || ts.isClassLike(node))) return
    if (ts.isReturnStatement(node) && node.expression) {
      const expr = unwrapExpr(node.expression)
      if (ts.isObjectLiteralExpression(expr) || ts.isArrayLiteralExpression(expr)) {
        allocates = true
        return
      }
    }
    ts.forEachChild(node, scan)
  }
  scan(fn.body)
  return allocates
}

interface SelectorViolation {
  line: number
  kind: 'bare-subscription' | 'unshallowed-fresh-selector'
  store: string
}

function findZustandSelectorViolations(
  fileName: string,
  sourceText: string,
  storeNames: ReadonlySet<string>
): SelectorViolation[] {
  const sf = parseSource(fileName, sourceText)
  const violations: SelectorViolation[] = []

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression)
      if (ts.isIdentifier(callee) && storeNames.has(callee.text)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        if (node.arguments.length === 0) {
          violations.push({ line, kind: 'bare-subscription', store: callee.text })
        } else {
          const arg = unwrapExpr(node.arguments[0])
          const isWrappedInUseShallow =
            ts.isCallExpression(arg) &&
            ts.isIdentifier(unwrapExpr(arg.expression)) &&
            (unwrapExpr(arg.expression) as ts.Identifier).text === 'useShallow'

          if (!isWrappedInUseShallow) {
            if (ts.isIdentifier(arg) && FRESH_REF_SELECTORS.has(arg.text)) {
              violations.push({ line, kind: 'unshallowed-fresh-selector', store: callee.text })
            } else if ((ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) && returnsFreshObjectOrArray(arg)) {
              violations.push({ line, kind: 'unshallowed-fresh-selector', store: callee.text })
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

describe('Zustand selector rules', () => {
  test('detector catches bare subscriptions and un-shallowed fresh selectors (e075a91 regression)', () => {
    const stores = new Set(['useSettingsStore', 'useAISaveSession', 'useBookmarkStore'])

    // Real live pattern: bare 0-arg store subscription
    expect(findZustandSelectorViolations('a.tsx', 'const s = useAISaveSession()', stores)).toEqual([
      { line: 1, kind: 'bare-subscription', store: 'useAISaveSession' }
    ])

    // Real past React 19 white-screen bug from commit e075a91: un-shallowed object-returning selector
    expect(findZustandSelectorViolations('b.tsx', 'const ai = useSettingsStore(selectAiSettings)', stores)).toEqual([
      { line: 1, kind: 'unshallowed-fresh-selector', store: 'useSettingsStore' }
    ])

    // Inline object/array literal selector without useShallow
    expect(
      findZustandSelectorViolations('c.tsx', 'const x = useBookmarkStore((s) => ({ g: s.groups }))', stores)
    ).toEqual([{ line: 1, kind: 'unshallowed-fresh-selector', store: 'useBookmarkStore' }])
    expect(
      findZustandSelectorViolations('d.tsx', 'const y = useBookmarkStore((s) => [s.groups, s.bookmarks])', stores)
    ).toEqual([{ line: 1, kind: 'unshallowed-fresh-selector', store: 'useBookmarkStore' }])

    // Valid usages must pass cleanly
    const valid = `
      // useAISaveSession() in comment
      const s = "useSettingsStore(selectAiSettings)"
      const ai = useSettingsStore(useShallow(selectAiSettings))
      const form = useBookmarkStore(useShallow((st) => ({ g: st.groups })))
      const groups = useBookmarkStore((st) => st.groups)
      const snap = useBookmarkStore.getState()
    `
    expect(findZustandSelectorViolations('ok.tsx', valid, stores)).toEqual([])
  })

  test('all Zustand stores in src/ must use createSelectorStore from @/lib/createSelectorStore', () => {
    const violations: string[] = []
    for (const file of listSourceFiles(SRC_ROOT)) {
      if (file === STORE_FACTORY_FILE) continue
      const lines = findRawZustandCreateImports(file, fs.readFileSync(file, 'utf-8'))
      if (lines.length > 0) {
        violations.push(`${path.relative(SRC_ROOT, file)}:${lines.join(',')}`)
      }
    }

    expect(
      violations,
      "Use createSelectorStore from '@/lib/createSelectorStore' instead of importing create from 'zustand' directly so bare store subscriptions fail at compile time."
    ).toEqual([])
  })

  test('no bare Zustand store subscriptions or un-shallowed fresh-object/array selectors in src/', () => {
    const files = listSourceFiles(SRC_ROOT)
    const storeNames = discoverZustandStoreNames(files)
    expect(storeNames.size).toBeGreaterThan(0)

    const violations: string[] = []
    for (const file of files) {
      const hits = findZustandSelectorViolations(file, fs.readFileSync(file, 'utf-8'), storeNames)
      for (const hit of hits) {
        const rel = path.relative(SRC_ROOT, file)
        const hint =
          hit.kind === 'bare-subscription'
            ? `pass an explicit selector to ${hit.store}(...) instead of subscribing to the whole store`
            : `wrap the selector passed to ${hit.store}(...) with useShallow(...) from 'zustand/react/shallow'`
        violations.push(`${rel}:${hit.line} (${hit.kind}): ${hint}`)
      }
    }

    expect(violations).toEqual([])
  })
})
