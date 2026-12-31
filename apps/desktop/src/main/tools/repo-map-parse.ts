import { extname } from 'node:path'
import type { RepoMapHit, RepoMapQuery } from '@aurora/agent-core'
import { parse } from '@vue/compiler-sfc'
import ts from 'typescript'

export interface RepoMapEntry {
  kind: RepoMapQuery['kind']
  term: string
  line: number
  reason: RepoMapHit['reason']
}

const SCRIPT_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const TEST_NAME = /(?:^|\/)__tests__\/|\.(?:test|spec)\.[^.]+$/
const DEPENDENCY_KEYS = new Set([
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
])

export function parseRepoMapEntries(path: string, text: string): RepoMapEntry[] {
  if (/(?:^|\/)package\.json$/.test(path)) return parseManifest(text)
  if (path.toLowerCase().endsWith('.vue')) {
    const { descriptor } = parse(text, { filename: path, sourceMap: false })
    return [descriptor.script, descriptor.scriptSetup].flatMap((block) => {
      if (!block || block.src) return []
      const extension = block.lang || 'js'
      if (!SCRIPT_EXTENSIONS.has(`.${extension}`)) return []
      return parseScript(
        `${path}.${extension}`,
        block.content,
        block.loc.start.line - 1,
        block.setup !== undefined,
      )
    })
  }
  return SCRIPT_EXTENSIONS.has(extname(path).toLowerCase()) ? parseScript(path, text, 0, false) : []
}

function parseManifest(text: string): RepoMapEntry[] {
  const source = ts.parseJsonText('package.json', text)
  const statement = source.statements[0]
  if (
    !statement ||
    !ts.isExpressionStatement(statement) ||
    !ts.isObjectLiteralExpression(statement.expression)
  )
    return []
  const entries: RepoMapEntry[] = []
  for (const property of statement.expression.properties) {
    if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.name)) continue
    const key = property.name.text
    if (key === 'name' && ts.isStringLiteral(property.initializer)) {
      entries.push({
        kind: 'package',
        term: property.initializer.text,
        line: lineOf(property, source),
        reason: 'manifest',
      })
    }
    if (
      (key !== 'scripts' && !DEPENDENCY_KEYS.has(key)) ||
      !ts.isObjectLiteralExpression(property.initializer)
    )
      continue
    for (const item of property.initializer.properties) {
      if (
        !ts.isPropertyAssignment(item) ||
        !ts.isStringLiteral(item.name) ||
        !ts.isStringLiteral(item.initializer)
      )
        continue
      entries.push({
        kind: key === 'scripts' ? 'script' : 'dependency',
        term: item.name.text,
        line: lineOf(item, source),
        reason: 'manifest',
      })
    }
  }
  return entries
}

function parseScript(
  path: string,
  text: string,
  lineOffset: number,
  setup: boolean,
): RepoMapEntry[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false)
  const entries: RepoMapEntry[] = []
  const add = (
    kind: RepoMapEntry['kind'],
    term: string,
    node: ts.Node,
    reason: RepoMapEntry['reason'],
  ) => {
    entries.push({ kind, term, line: lineOf(node, source) + lineOffset, reason })
  }
  const addBinding = (name: ts.BindingName, reason: 'export' | 'vue-binding') => {
    if (ts.isIdentifier(name)) add('symbol', name.text, name, reason)
    else
      for (const element of name.elements)
        if (ts.isBindingElement(element)) addBinding(element.name, reason)
  }

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      add('dependency', statement.moduleSpecifier.text, statement, 'import')
    }
    if (ts.isExportDeclaration(statement)) {
      const module = statement.moduleSpecifier
      const reason = module ? 're-export' : 'export'
      if (module && ts.isStringLiteral(module)) add('dependency', module.text, statement, reason)
      if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const item of statement.exportClause.elements)
          add('symbol', item.name.text, item, reason)
      } else if (statement.exportClause && ts.isNamespaceExport(statement.exportClause)) {
        add('symbol', statement.exportClause.name.text, statement.exportClause.name, reason)
      }
      continue
    }
    if (ts.isExportAssignment(statement)) {
      if (!statement.isExportEquals) add('symbol', 'default', statement, 'export')
      continue
    }
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined
    const exported = modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    if (!exported && !setup) continue
    const reason = exported ? 'export' : 'vue-binding'
    if (modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
      add('symbol', 'default', statement, reason)
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations)
        addBinding(declaration.name, reason)
    } else if (
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isEnumDeclaration(statement) ||
      ts.isModuleDeclaration(statement)
    ) {
      if (statement.name) add('symbol', statement.name.text, statement.name, reason)
    }
  }
  if (TEST_NAME.test(path)) {
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isTestFunction(node.expression)) {
        const title = node.arguments[0]
        if (title && (ts.isStringLiteral(title) || ts.isNoSubstitutionTemplateLiteral(title))) {
          add('test', title.text, node, 'test')
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return entries
}

function isTestFunction(node: ts.Expression): boolean {
  if (ts.isIdentifier(node))
    return node.text === 'test' || node.text === 'it' || node.text === 'describe'
  if (ts.isPropertyAccessExpression(node)) {
    return (
      ['only', 'skip', 'todo', 'concurrent'].includes(node.name.text) &&
      isTestFunction(node.expression)
    )
  }
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === 'each' &&
    isTestFunction(node.expression.expression)
  )
}

function lineOf(node: ts.Node, source: ts.SourceFile): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
}
