import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

/**
 * Josh, Nov 6: commas instead of the middle dots, everywhere. This reads
 * every source file under app, components and lib and fails if a middle dot
 * is in text people can see: a string, a template or screen text. Comments
 * and patterns that read older saved text are not shown, so they don't count.
 */

const ROOT = path.resolve(__dirname, '..', '..')
const DOT = /·|&middot;|&#183;|\\u00b7/i

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) out.push(...sourceFiles(full))
    } else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full)
  }
  return out
}

function shownDots(file: string): string[] {
  const src = fs.readFileSync(file, 'utf8')
  if (!DOT.test(src)) return []
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, false, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const found: string[] = []
  const visit = (node: ts.Node) => {
    const shown =
      ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isJsxText(node)
    if (shown && DOT.test(src.slice(node.getStart(sf), node.getEnd()))) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
      found.push(`${path.relative(ROOT, file).replace(/\\/g, '/')}:${line + 1}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

describe('commas, not middle dots', () => {
  it('no middle dot in any text the app shows', () => {
    const found = ['app', 'components', 'lib'].flatMap(dir => sourceFiles(path.join(ROOT, dir))).flatMap(shownDots)
    expect(found).toEqual([])
  }, 60_000) // reads and parses a few hundred files
})
