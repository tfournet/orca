import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { isProductionPath } from './file-scope.mjs'
import { CRAP_THRESHOLD } from './settings.mjs'
import { nonCodeLines, parseSource } from './suppressions.mjs'

export function crapScore(complexity, coverage) {
  return complexity * complexity * (1 - coverage) ** 3 + complexity
}

function decisionKinds(ts) {
  return new Set([
    ts.SyntaxKind.IfStatement,
    ts.SyntaxKind.ConditionalExpression,
    ts.SyntaxKind.CaseClause,
    ts.SyntaxKind.ForStatement,
    ts.SyntaxKind.ForInStatement,
    ts.SyntaxKind.ForOfStatement,
    ts.SyntaxKind.WhileStatement,
    ts.SyntaxKind.DoStatement,
    ts.SyntaxKind.CatchClause
  ])
}

function logicalOperators(ts) {
  return new Set([
    ts.SyntaxKind.AmpersandAmpersandToken,
    ts.SyntaxKind.BarBarToken,
    ts.SyntaxKind.QuestionQuestionToken
  ])
}

function isNamedFunction(ts, node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessor(node) ||
    ts.isSetAccessor(node) ||
    ts.isFunctionExpression(node)
  )
}

function isFunctionLike(ts, node) {
  return isNamedFunction(ts, node) || ts.isArrowFunction(node)
}

function computeComplexity(ts, node, decisions, logicals) {
  let count = 0
  const visit = (current) => {
    if (current !== node && isFunctionLike(ts, current)) {
      return
    }
    const isLogical = ts.isBinaryExpression(current) && logicals.has(current.operatorToken.kind)
    const isOptChain = current.questionDotToken !== undefined
    if (decisions.has(current.kind) || isLogical || isOptChain) {
      count += 1
    }
    ts.forEachChild(current, visit)
  }
  visit(node)
  return count + 1
}

function declaredName(ts, node, sourceFile) {
  if (!isNamedFunction(ts, node)) {
    return undefined
  }
  const own =
    node.name?.getText(sourceFile) ??
    (ts.isConstructorDeclaration(node) ? 'constructor' : undefined)
  const owner = ts.isClassLike(node.parent) ? node.parent.name?.getText(sourceFile) : undefined
  return [owner, own].filter(Boolean).join('.') || undefined
}

function assignedName(ts, node, sourceFile) {
  const parent = ts.isJsxExpression(node.parent) ? node.parent.parent : node.parent
  const assignable =
    ts.isVariableDeclaration(parent) ||
    ts.isPropertyAssignment(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isJsxAttribute(parent)
  return assignable ? parent.name.getText(sourceFile) : undefined
}

function callName(ts, node) {
  const parent = node.parent
  if (!ts.isCallExpression(parent) && !ts.isNewExpression(parent)) {
    return undefined
  }
  const expr = parent.expression
  const callee = ts.isPropertyAccessExpression(expr)
    ? expr.name.text
    : ts.isIdentifier(expr)
      ? expr.text
      : undefined
  return callee === undefined ? undefined : `${callee}()`
}

function resolveFunctionName(ts, node, sourceFile) {
  return (
    declaredName(ts, node, sourceFile) ??
    assignedName(ts, node, sourceFile) ??
    callName(ts, node) ??
    '(anonymous)'
  )
}

function positionOf(sourceFile, offset) {
  const pos = sourceFile.getLineAndCharacterOfPosition(offset)
  return { line: pos.line + 1, column: pos.character }
}

function hashBody(bodyText) {
  return createHash('sha256').update(bodyText).digest('hex').slice(0, 12)
}

export function extractFunctions(ts, filePath, text) {
  const sourceFile = parseSource(ts, filePath, text)
  const decisions = decisionKinds(ts)
  const logicals = logicalOperators(ts)
  const found = []
  const seenKey = new Map()
  const visit = (node) => {
    if (isFunctionLike(ts, node)) {
      const name = resolveFunctionName(ts, node, sourceFile)
      const body = node.body?.getText(sourceFile) ?? ''
      const hash = hashBody(body)
      const key = `${name}\0${hash}`
      const occurrence = seenKey.get(key) ?? 0
      seenKey.set(key, occurrence + 1)
      const start = positionOf(sourceFile, node.getStart(sourceFile))
      const end = positionOf(sourceFile, node.getEnd())
      found.push({
        file: filePath,
        name,
        line: start.line,
        endLine: end.line,
        start,
        end,
        complexity: computeComplexity(ts, node, decisions, logicals),
        hash,
        occurrence
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

function comparePos(left, right) {
  return left.line - right.line || left.column - right.column
}

function ownerIndex(functions, point) {
  let owner = -1
  for (let index = 0; index < functions.length; index += 1) {
    const fn = functions[index]
    if (comparePos(fn.start, point) <= 0 && comparePos(point, fn.end) < 0) {
      owner = index
    }
  }
  return owner
}

function locKey(loc) {
  return `${loc.start.line}:${loc.start.column}:${loc.end.line}:${loc.end.column}`
}

function buildLegitRanges(coverage) {
  const synthetic = new Set(
    Object.values(coverage.fnMap)
      .filter((entry) => entry.name.startsWith('<') || entry.name.startsWith('__'))
      .map((entry) => locKey(entry.loc))
  )
  const fnRanges = Object.entries(coverage.fnMap).map(([id, entry]) => ({
    loc: entry.loc,
    count: coverage.f[id] ?? 0
  }))
  const brRanges = Object.entries(coverage.branchMap).map(([id, entry]) => ({
    loc: entry.loc,
    count: coverage.b[id]?.[0] ?? 0
  }))
  return [...fnRanges, ...brRanges].filter((range) => !synthetic.has(locKey(range.loc)))
}

function spanCoversLine(loc, line, lineLength) {
  const startsBefore = loc.start.line < line || (loc.start.line === line && loc.start.column === 0)
  const endsAfter = loc.end.line > line || (loc.end.line === line && loc.end.column >= lineLength)
  return startsBefore && endsAfter
}

function linesFullySpannedBy(ranges, lines) {
  const spanned = new Set()
  for (const range of ranges) {
    const last = Math.max(range.loc.start.line, range.loc.end.line)
    for (let line = range.loc.start.line; line <= last; line += 1) {
      if (spanCoversLine(range.loc, line, (lines[line - 1] ?? '').length)) {
        spanned.add(line)
      }
    }
  }
  return spanned
}

function tallyStatementCoverage(tracked, fileCoverage, nonCode, uncalledLines) {
  for (const [id, location] of Object.entries(fileCoverage.statementMap)) {
    const line = location.start.line
    const owner = ownerIndex(tracked, location.start)
    if (owner === -1 || tracked[owner].start.line === line || nonCode.has(line)) {
      continue
    }
    tracked[owner].lines += 1
    if ((fileCoverage.s[id] ?? 0) > 0 && !uncalledLines.has(line)) {
      tracked[owner].coveredLines += 1
    }
  }
}

function applyCoverageToFunctions(ts, sourceFile, tracked, fileCoverage) {
  const ranges = buildLegitRanges(fileCoverage)
  const uncalledLines = linesFullySpannedBy(
    ranges.filter((range) => range.count === 0),
    sourceFile.text.split('\n')
  )
  tallyStatementCoverage(tracked, fileCoverage, nonCodeLines(ts, sourceFile), uncalledLines)
  for (const range of ranges) {
    const owner = ownerIndex(tracked, range.loc.start)
    if (owner !== -1) {
      tracked[owner].called = tracked[owner].called || range.count > 0
    }
  }
}

function finalizeFunctionScore(fn) {
  const coverage = fn.called === false ? 0 : fn.lines === 0 ? 1 : fn.coveredLines / fn.lines
  return {
    file: fn.file,
    name: fn.name,
    line: fn.line,
    endLine: fn.endLine,
    complexity: fn.complexity,
    lines: fn.lines,
    coveredLines: fn.coveredLines,
    coverage,
    crap: crapScore(fn.complexity, coverage),
    hash: fn.hash,
    occurrence: fn.occurrence
  }
}

export function scoreFileFunctions(ts, filePath, text, fileCoverage) {
  const sourceFile = parseSource(ts, filePath, text)
  const extracted = extractFunctions(ts, filePath, text)
  const tracked = extracted.map((fn) => ({ ...fn, lines: 0, coveredLines: 0, called: undefined }))

  if (!fileCoverage) {
    for (const fn of tracked) {
      fn.called = false
    }
  } else {
    applyCoverageToFunctions(ts, sourceFile, tracked, fileCoverage)
  }

  return tracked.map(finalizeFunctionScore)
}

function entrySortKey(entry) {
  return `${entry.file}\0${entry.name}\0${entry.hash}\0${String(entry.occurrence ?? 0).padStart(6, '0')}`
}

export function collectHighComplexityEntries(ts, baseDir, relativePaths) {
  const entries = []
  for (const filePath of [...relativePaths].sort()) {
    if (!isProductionPath(filePath)) {
      continue
    }
    const text = readFileSync(path.join(baseDir, filePath), 'utf8')
    const fns = extractFunctions(ts, filePath, text)
    for (const fn of fns) {
      if (fn.complexity >= CRAP_THRESHOLD) {
        const entry = { file: fn.file, name: fn.name, hash: fn.hash }
        if (fn.occurrence > 0) {
          entry.occurrence = fn.occurrence
        }
        entries.push(entry)
      }
    }
  }
  return entries.sort((left, right) => entrySortKey(left).localeCompare(entrySortKey(right)))
}

export function parseDiffChangedLines(unifiedZeroDiff) {
  const addedRanges = []
  const deletedAnchors = []
  const hunkPattern = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
  for (const line of unifiedZeroDiff.split(/\r?\n/)) {
    const match = hunkPattern.exec(line)
    if (!match) {
      continue
    }
    const newStart = Number.parseInt(match[3], 10)
    const newCount = match[4] === undefined ? 1 : Number.parseInt(match[4], 10)
    if (newCount > 0) {
      addedRanges.push({ start: newStart, end: newStart + newCount - 1 })
    } else {
      deletedAnchors.push(newStart, newStart + 1)
    }
  }
  return { addedRanges, deletedAnchors }
}

export function findAffectedFunctions(functions, diffInfo) {
  return functions.filter((fn) => {
    const touchesAdded = diffInfo.addedRanges.some(
      (range) => fn.line <= range.end && fn.endLine >= range.start
    )
    const touchesDeleted = diffInfo.deletedAnchors.some(
      (anchor) => anchor >= fn.line && anchor <= fn.endLine
    )
    return touchesAdded || touchesDeleted
  })
}

function pairPass(headFns, baseFns, paired, usedBase, predicate) {
  for (const headFn of headFns) {
    if (paired.has(headFn)) {
      continue
    }
    const match = baseFns.find((baseFn) => !usedBase.has(baseFn) && predicate(headFn, baseFn))
    if (match) {
      usedBase.add(match)
      paired.set(headFn, match)
    }
  }
}

export function pairFunctionsOneToOne(baseFns, headFns) {
  const paired = new Map()
  const usedBase = new Set()

  pairPass(headFns, baseFns, paired, usedBase, (h, b) => b.name === h.name && b.hash === h.hash)
  pairPass(headFns, baseFns, paired, usedBase, (h, b) => b.hash === h.hash)
  pairPass(
    headFns,
    baseFns,
    paired,
    usedBase,
    (h, b) => b.name === h.name && b.occurrence === h.occurrence
  )
  pairPass(headFns, baseFns, paired, usedBase, (h, b) => b.name === h.name)

  for (const headFn of headFns) {
    if (!paired.has(headFn)) {
      paired.set(headFn, null)
    }
  }
  return paired
}
