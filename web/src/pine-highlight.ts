// Pine Script syntax classes for the workspace editor, in the spirit of
// TradingView's Pine Editor: comments, compiler annotations, strings, numbers,
// keywords, built-in namespaces, function calls and the declared type names.

export type PineToken = { text: string; kind?: 'comment' | 'annotation' | 'string' | 'number' | 'keyword' | 'literal' | 'type' | 'namespace' | 'function' | 'operator' }

const keywords = new Set(['if', 'else', 'for', 'to', 'by', 'in', 'while', 'switch', 'var', 'varip', 'import', 'export', 'method', 'type', 'enum',
  'and', 'or', 'not', 'break', 'continue', 'return', 'as'])
const literals = new Set(['true', 'false', 'na'])
const types = new Set(['int', 'float', 'bool', 'string', 'color', 'line', 'label', 'box', 'table', 'linefill', 'polyline', 'array', 'matrix', 'map',
  'series', 'simple', 'const', 'chart.point', 'footprint', 'volume_row'])
const namespaces = new Set(['ta', 'math', 'request', 'strategy', 'str', 'array', 'map', 'matrix', 'color', 'input', 'syminfo', 'timeframe', 'barstate',
  'session', 'ticker', 'chart', 'line', 'label', 'box', 'table', 'linefill', 'polyline', 'log', 'runtime', 'display', 'location', 'shape', 'size',
  'position', 'text', 'font', 'format', 'scale', 'extend', 'xloc', 'yloc', 'plot', 'hline', 'order', 'currency', 'dayofweek', 'barmerge',
  'earnings', 'dividends', 'splits', 'adjustment', 'alert', 'backadjustment', 'settlement_as_close', 'footprint', 'volume_row'])

const pattern = new RegExp([
  String.raw`(?<annotation>//\s*@[a-z_]+[^\n]*)`,
  String.raw`(?<comment>//[^\n]*)`,
  String.raw`(?<string>"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?)`,
  String.raw`(?<color>#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?\b)`,
  String.raw`(?<number>\b\d+(?:\.\d*)?(?:[eE][+-]?\d+)?\b|\.\d+(?:[eE][+-]?\d+)?\b)`,
  String.raw`(?<word>[A-Za-z_][A-Za-z0-9_]*)`,
  String.raw`(?<operator>:=|=>|==|!=|<=|>=|\+=|-=|\*=|/=|%=|[-+*/%<>=?:])`,
].join('|'), 'g')

const memberAccess = /\s*\./y, callOpen = /\s*\(/y, genericCall = /\s*<[\w.,\s]+>\s*\(/y

/** Split Pine source into highlighted tokens; joined, they reproduce it exactly. */
export function tokenizePine(source: string): PineToken[] {
  const tokens: PineToken[] = []
  let last = 0
  for (const match of source.matchAll(pattern)) {
    if (match.index > last) tokens.push({ text: source.slice(last, match.index) })
    const groups = match.groups!
    const text = match[0]
    if (groups.annotation) tokens.push({ text, kind: 'annotation' })
    else if (groups.comment) tokens.push({ text, kind: 'comment' })
    else if (groups.string || groups.color) tokens.push({ text, kind: 'string' })
    else if (groups.number) tokens.push({ text, kind: 'number' })
    else if (groups.operator) tokens.push({ text, kind: 'operator' })
    else {
      const end = match.index + text.length
      const follows = (sticky: RegExp) => { sticky.lastIndex = end; return sticky.test(source) }
      const kind = keywords.has(text) ? 'keyword' : literals.has(text) ? 'literal'
        : namespaces.has(text) && follows(memberAccess) ? 'namespace'
        : follows(callOpen) || follows(genericCall) ? 'function'
        : types.has(text) ? 'type' : undefined
      tokens.push(kind ? { text, kind } : { text })
    }
    last = match.index + text.length
  }
  if (last < source.length) tokens.push({ text: source.slice(last) })
  return tokens
}

/** The 1-based line of a diagnostic: the one it names (「第 4 行，第 6 欄：…」),
 *  else the first line using the identifier it reports as undeclared, outside
 *  strings and comments. */
export function diagnosticLine(message: string, source = ''): number | undefined {
  const match = /第\s*(\d+)\s*行/.exec(message)
  if (match) return Number(match[1])
  const name = /(?:Undeclared identifier|Could not find function or function reference) ["'`]([A-Za-z_][\w.]*)["'`]/.exec(message)?.[1]
  if (!name) return undefined
  let line = 1
  for (const token of tokenizePine(source)) {
    if (token.text === name.split('.')[0] && token.kind !== 'string' && token.kind !== 'comment' && token.kind !== 'annotation') return line
    line += token.text.split('\n').length - 1
  }
  return undefined
}

export type PineCompletion = { name: string; kind: '函式' | '變數' | '常數' | '關鍵字' | '型別' }

/** The v6 names that complete a prefix, as TradingView's editor suggests them:
 *  names starting with the prefix (a namespace prefix lists its members),
 *  shortest first, then alphabetically. */
export function completePine(names: readonly PineCompletion[], prefix: string, limit = 12): PineCompletion[] {
  if (!prefix) return []
  return names.filter(item => item.name.startsWith(prefix) && item.name !== prefix)
    .sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name)).slice(0, limit)
}

/** The identifier being typed before the caret, unless the caret is in a
 *  comment or a string. */
export function completionPrefix(source: string, caret: number): string {
  const line = source.slice(source.lastIndexOf('\n', caret - 1) + 1, caret)
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (quote) { if (char === '\\') i++; else if (char === quote) quote = '' }
    else if (char === '"' || char === "'") quote = char
    else if (char === '/' && line[i + 1] === '/') return ''
  }
  if (quote) return ''
  return /[A-Za-z_][\w.]*$/.exec(line)?.[0] ?? ''
}
