import { readFileSync } from 'node:fs'
import path from 'node:path'
import { SUPPRESSION_PATTERN } from './settings.mjs'

function scriptKindFor(ts, fileName) {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.tsx')) {
    return ts.ScriptKind.TSX
  }
  if (lower.endsWith('.jsx')) {
    return ts.ScriptKind.JSX
  }
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return ts.ScriptKind.JS
  }
  return ts.ScriptKind.TS
}

export function parseSource(ts, fileName, text) {
  return ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(ts, fileName)
  )
}

function buildLiteralEndMap(ts, sourceFile) {
  const literalKinds = new Set([
    ts.SyntaxKind.StringLiteral,
    ts.SyntaxKind.NoSubstitutionTemplateLiteral,
    ts.SyntaxKind.TemplateHead,
    ts.SyntaxKind.TemplateMiddle,
    ts.SyntaxKind.TemplateTail,
    ts.SyntaxKind.RegularExpressionLiteral,
    ts.SyntaxKind.JsxText
  ])
  const ends = new Int32Array(sourceFile.text.length)
  const visit = (node) => {
    if (literalKinds.has(node.kind)) {
      ends.fill(node.getEnd(), node.getStart(sourceFile), node.getEnd())
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return ends
}

export function commentRanges(ts, sourceFile) {
  const literalEnd = buildLiteralEndMap(ts, sourceFile)
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    sourceFile.text
  )
  const comments = []
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    const start = scanner.getTokenStart()
    if (literalEnd[start]) {
      scanner.setTextPos(literalEnd[start])
    } else if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      comments.push({ start, end: scanner.getTokenEnd() })
    }
  }
  return comments
}

function lineHasCode(line, offset, inComment) {
  for (let index = 0; index < line.length; index += 1) {
    if (/\S/.test(line[index]) && !inComment[offset + index]) {
      return true
    }
  }
  return false
}

export function nonCodeLines(ts, sourceFile) {
  const inComment = new Uint8Array(sourceFile.text.length)
  for (const comment of commentRanges(ts, sourceFile)) {
    inComment.fill(1, comment.start, comment.end)
  }
  const result = new Set()
  const lines = sourceFile.text.split('\n')
  let offset = 0
  for (let index = 0; index < lines.length; index += 1) {
    if (!lineHasCode(lines[index], offset, inComment)) {
      result.add(index + 1)
    }
    offset += lines[index].length + 1
  }
  return result
}

export function countSuppressionsInText(ts, fileName, text) {
  if (
    !text.includes('disable') &&
    !text.includes('@ts-') &&
    !text.includes('ast-grep-ignore') &&
    !text.includes('jscpd:ignore')
  ) {
    return 0
  }
  const sourceFile = parseSource(ts, fileName, text)
  const comments = commentRanges(ts, sourceFile)
  let total = 0
  for (const comment of comments) {
    const matches = sourceFile.text.slice(comment.start, comment.end).match(SUPPRESSION_PATTERN)
    if (matches) {
      total += matches.length
    }
  }
  return total
}

export function countSuppressionsInDirectory(ts, baseDir, relativePaths) {
  const files = {}
  let total = 0
  for (const filePath of [...relativePaths].sort()) {
    const text = readFileSync(path.join(baseDir, filePath), 'utf8')
    const count = countSuppressionsInText(ts, filePath, text)
    if (count > 0) {
      files[filePath] = count
      total += count
    }
  }
  return { total, files }
}
