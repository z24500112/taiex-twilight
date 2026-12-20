// SPDX-License-Identifier: AGPL-3.0-only
//
// The reference for the Rust Pine parser (pine-rs/pine-syntax): runs the
// JavaScript engine's own lexer and parser — PineTS 0.13.1 (Copyright (C)
// 2026 LuxAlgo, AGPL-3.0-only) with the changes web/*-build.ts make to them —
// over .pine files and prints one JSON line per file:
//   {"file", "ok": true, "ast": <PineTS syntax tree>}
//   {"file", "ok": false, "error": {"message", "line", "column", "text"}}
// `text` is the parser's message; `message`, `line`, `column` are it split
// at its ` at line:column`.
//
// The TypeScript sources are read from the source map of the PineTS bundle
// the site builds from (web/node_modules/pinets), written to a temporary
// directory with `.mts` import specifiers, patched there, and loaded with
// Node's TypeScript support:
//
//   node --experimental-transform-types pine-rs/tools/parse-oracle.mjs [--time] (--list FILE | FILE...)
//
// Build-time changes applied (each must match its site exactly once):
//   lexer   f($x error, `\` at the end of a line in """ strings, v6 color literals
//   parser  _stockStart on statements and if/switch, enum member _pos,
//           _stockArgumentStart, _stockGroupStart, _stockIfBlock,
//           _stockReturnsValue, _stockLoopResult, varip fields
//           (stockVarip), the field-assignment error, corporate-event
//           namespaces in NAMESPACE_COLLISION_NAMES
// Not applied (they only change how PineTS lowers the tree for JavaScript,
// not what it accepts or where it reports): the range-loop header rewrite
// (pine-execution-build.ts) and the map.new<K, V>() argument list
// (pine-collections-build.ts); the v5-only line-wrap check.

import {createHash} from 'node:crypto'
import {mkdirSync, readFileSync, writeFileSync, existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const mapFile = join(root, 'web/node_modules/pinets/dist/pinets.min.browser.es.js.map')

const files = {
  tokens: 'transpiler/pineToJS/tokens.ts',
  lexer: 'transpiler/pineToJS/lexer.ts',
  ast: 'transpiler/pineToJS/ast.ts',
  imports: 'transpiler/pineToJS/imports.ts',
  parser: 'transpiler/pineToJS/parser.ts',
  version: 'transpiler/pineToJS/version.ts',
  settings: 'transpiler/settings.ts',
}

function patch(source, name, before, after) {
  const count = source.split(before).length - 1
  if (count !== 1) throw Error(`${name}: patch site found ${count} times: ${before.slice(0, 80)}`)
  return source.replace(before, () => after)
}

function patchSources(sources) {
  let {lexer, parser, settings} = sources

  // f($x: TradingView reports the whole `$name` token (site engine, v6).
  lexer = patch(lexer, 'lexer', `            if (this.readOperatorOrPunctuation()) {
                continue;
            }

            throw new Error(\`Unexpected character '\${ch}' at \${this.line}:\${this.column}\`);`,
  `            if (this.readOperatorOrPunctuation()) {
                continue;
            }
            if (ch === '$' && this.tokens.at(-1)?.type === TokenType.LPAREN && this.tokens.at(-2)?.type === TokenType.IDENTIFIER &&
                /^[ \\t]*\\/\\/@version[ \\t]*=[ \\t]*6\\b/m.test(this.source)) {
                const token = /^\\$[A-Za-z_][A-Za-z_0-9]*/.exec(this.source.slice(this.pos));
                if (token) throw Object.assign(new Error('Mismatched input "' + token[0] + '" expecting set ")" at ' + this.line + ':' + this.column), {stockPineCode: 'CE10013'});
            }

            throw new Error(\`Unexpected character '\${ch}' at \${this.line}:\${this.column}\`);`)

  // A backslash ending a physical line in a """ string stays `\` `n`.
  lexer = patch(lexer, 'lexer', `            if (ch === '\\\\') {
                value += this.readEscape(quote);
                continue;
            }
            value += this.advance();
        }

        throw new Error(\`Unterminated multiline string`,
  `            if (ch === '\\\\') {
                if (this.peek(1)?.charCodeAt(0) === 10) {
                    this.advance();
                    this.advance();
                    this.line++;
                    this.column = 1;
                    value += String.fromCharCode(92) + 'n';
                    continue;
                }
                value += this.readEscape(quote);
                continue;
            }
            value += this.advance();
        }

        throw new Error(\`Unterminated multiline string`)

  // v6 color literals: normalized value, marked, spelling and start kept.
  lexer = patch(lexer, 'lexer', `        this.addToken(TokenType.STRING, value); // Treat as string`,
  `        const version6 = (this.stockColorVersion6 ??= /^[ \\t]*\\/\\/@version[ \\t]*=[ \\t]*6\\b/m.test(this.source));
        this.addToken(TokenType.STRING, version6 ? (value.length === 7 ? value + 'ff' : value).toUpperCase() : value);
        const token = this.tokens.at(-1);
        token._stockColorLiteral = true;
        token._stockColorSpelling = value;
        token.startColumn = startCol;`)

  parser = patch(parser, 'parser', `        const startLine = this.peek().line;

        // Skip comments`,
  `        const startLine = this.peek().line, stockStart = this.startOf(this.peek());

        // Skip comments`)
  parser = patch(parser, 'parser', `        if (stmt) {
            stmt._line = startLine;
            `,
  `        if (stmt) {
            stmt._line = startLine;
            stmt._stockStart = stockStart;
            `)

  // Enum members record their position.
  parser = patch(parser, 'parser', `            const memberName = this.expectName().value;`,
    `            const memberToken = this.expectName(), memberName = memberToken.value, memberPos = this.startOf(memberToken);`)
  parser = patch(parser, 'parser', `members.push({ name: memberName, title: memberTitle });`,
    `members.push({ name: memberName, title: memberTitle, pos: memberPos });`)
  parser = patch(parser, 'parser', `new Property(new Identifier(m.name), new Literal(m.title !== null ? m.title : m.name))`,
    `new Property(Object.assign(new Identifier(m.name), { _pos: m.pos }), new Literal(m.title !== null ? m.title : m.name))`)

  // varip fields keep the qualifier.
  parser = patch(parser, 'parser', `            if (this.match(TokenType.KEYWORD, 'varip')) {
                this.advance();
            }`,
  `            const stockVarip = this.match(TokenType.KEYWORD, 'varip');
            if (stockVarip) {
                this.advance();
            }`)
  parser = patch(parser, 'parser', `fields.push({ type: this.inferFieldType(defaultValue), name: fieldName, defaultValue });`,
    `fields.push({ type: this.inferFieldType(defaultValue), name: fieldName, defaultValue, stockVarip });`)
  parser = patch(parser, 'parser', `fields.push({ type: fieldType, name: fieldName, defaultValue });`,
    `fields.push({ type: fieldType, name: fieldName, defaultValue, stockVarip });`)

  // `f().x := v` (statements parsed by parseStatement only).
  parser = patch(parser, 'parser', `                    this.advance();
                    this.skipNewlines(true);
                    const right = this.parseExpression();

                    // Simple assignment with = creates variable declaration
                    if (op === '=' && expr.type === 'Identifier') {
                        this.assertDeclarableName(expr, startToken);
                        this.assertNotTupleAssignment(expr, right, startToken);
                        stmt =`,
  `                    this.advance();
                    this.skipNewlines(true);
                    if (expr.type === 'MemberExpression' && !expr.computed && expr.object.type === 'CallExpression') {
                        const error = new Error('Unable to determine the object for the field assignment. Try putting the object into a separate variable before assigning values to its fields. at ' + this.startOf(startToken));
                        error.name = 'PineTypeError';
                        throw error;
                    }
                    const right = this.parseExpression();

                    // Simple assignment with = creates variable declaration
                    if (op === '=' && expr.type === 'Identifier') {
                        this.assertDeclarableName(expr, startToken);
                        this.assertNotTupleAssignment(expr, right, startToken);
                        stmt =`)

  // Argument positions the site's checks report at.
  parser = patch(parser, 'parser', `                rejectTupleArg(value, valueToken, userParams ? name : undefined);`,
  `                rejectTupleArg(value, valueToken, userParams ? name : undefined);
                if (name === 'calc_bars_count' || name === 'timeframe_gaps' || name === 'max_bars_back' || calleeName === 'max_bars_back')
                    value._stockArgumentStart = this.startOf(valueToken);`)
  parser = patch(parser, 'parser', `                rejectTupleArg(value, argToken, userParams?.[args.length]);
                args.push(value);`,
  `                rejectTupleArg(value, argToken, userParams?.[args.length]);
                if (calleeName === 'max_bars_back' || calleeName === 'indicator' && args.length === 6 || calleeName === 'strategy' && args.length === 9 ||
                    calleeName === 'request.security' && args.length === 7 || calleeName === 'request.security_lower_tf' && args.length === 6)
                    value._stockArgumentStart = this.startOf(argToken);
                args.push(value);`)

  // if / switch keep their start; if-expressions are marked.
  parser = patch(parser, 'parser', `    parseIfExpression() {
        this.expect(TokenType.KEYWORD, 'if');`,
  `    parseIfExpression() {
        const start = this.startOf(this.peek()), expr = this.stockParseIfExpression();
        expr._stockIfBlock = true;
        expr._stockStart = start;
        return expr;
    }
    stockParseIfExpression() {
        this.expect(TokenType.KEYWORD, 'if');`)
  parser = patch(parser, 'parser', `    parseIfStatement() {
        this.expect(TokenType.KEYWORD, 'if');`,
  `    parseIfStatement() {
        const start = this.startOf(this.peek()), stmt = this.stockParseIfStatement();
        stmt._stockStart = start;
        return stmt;
    }
    stockParseIfStatement() {
        this.expect(TokenType.KEYWORD, 'if');`)
  parser = patch(parser, 'parser', `    parseSwitchExpression() {
        this.expect(TokenType.KEYWORD, 'switch');`,
  `    parseSwitchExpression() {
        const start = this.startOf(this.peek()), expr = this.stockParseSwitchExpression();
        expr._stockStart = start;
        return expr;
    }
    stockParseSwitchExpression() {
        this.expect(TokenType.KEYWORD, 'switch');`)

  parser = patch(parser, 'parser', `            for (let branch = last; branch; branch = branch.alternate?.type === 'IfStatement' ? branch.alternate : null) {`,
    `            for (let branch = last; branch; branch = branch.alternate?.type === 'IfStatement' ? branch.alternate : null) {
                branch._stockReturnsValue = true;`)
  parser = patch(parser, 'parser', `        const assignTmp = (value: any) => new ExpressionStatement(new AssignmentExpression('=', new Identifier(tmp), value));`,
    `        const assignTmp = (value: any) => {
            const assignment: any = new AssignmentExpression('=', new Identifier(tmp), value);
            assignment._stockLoopResult = true;
            return new ExpressionStatement(assignment);
        };`)

  // ( expr ) records where the group starts.
  parser = patch(parser, 'parser', `        if (this.match(TokenType.LPAREN)) {
            this.advance();
            this.skipNewlines();
            const expr = this.parseExpression();
            this.skipNewlines();
            this.expect(TokenType.RPAREN);
            return expr;
        }`,
  `        if (this.match(TokenType.LPAREN)) {
            const start = this.startOf(this.peek());
            this.advance();
            this.skipNewlines();
            const expr = this.parseExpression();
            this.skipNewlines();
            this.expect(TokenType.RPAREN);
            expr._stockGroupStart = start;
            return expr;
        }`)

  parser = patch(parser, 'parser', `            const node = new Literal(str.value);`,
    `            const node = new Literal(str.value);
            (node as any)._stockColorLiteral = str._stockColorLiteral === true;
            (node as any)._stockColorSpelling = str._stockColorSpelling;`)

  settings = patch(settings, 'settings', `    'settlement_as_close',
]);`, `    'settlement_as_close',
    'earnings',
    'dividends',
    'splits',
]);`)

  return {...sources, lexer, parser, settings}
}

async function loadEngine() {
  const map = JSON.parse(readFileSync(mapFile, 'utf8'))
  const sources = {}
  for (const [key, rel] of Object.entries(files)) {
    const index = map.sources.findIndex(s => s.endsWith('/src/' + rel))
    if (index < 0) throw Error('PineTS source not in the source map: ' + rel)
    sources[key] = map.sourcesContent[index].replace(/\r\n/g, '\n')
  }
  const patched = patchSources(sources)
  const hash = createHash('sha256').update(JSON.stringify(patched)).digest('hex').slice(0, 16)
  const dir = join(tmpdir(), 'pine-rs-oracle-' + hash)
  if (!existsSync(join(dir, 'parser.mts'))) {
    mkdirSync(dir, {recursive: true})
    for (const [key, text] of Object.entries(patched)) {
      const fixed = text
        .replace(/from '\.\.\/settings'/g, `from './settings.mts'`)
        .replace(/from '\.\/(tokens|lexer|ast|imports|parser|version)'/g, `from './$1.mts'`)
      writeFileSync(join(dir, key + '.mts'), fixed)
    }
  }
  const load = name => import(pathToFileURL(join(dir, name + '.mts')).href)
  const [{Lexer}, {Parser}] = await Promise.all([load('lexer'), load('parser')])
  return {Lexer, Parser}
}

// `... at L:C` at the end of the message or before a ` - ` explanation.
export function splitPosition(text) {
  const match = / at (-?\d+):(-?\d+)(?=$| - )/.exec(text)
  if (!match) return {message: text, line: 0, column: 0, text}
  return {
    message: text.slice(0, match.index) + text.slice(match.index + match[0].length),
    line: Number(match[1]),
    column: Number(match[2]),
    text,
  }
}

function args() {
  const argv = process.argv.slice(2)
  const out = {time: false, list: []}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--time') out.time = true
    else if (argv[i] === '--list') out.list.push(...readFileSync(argv[++i], 'utf8').split(/\r?\n/).filter(Boolean))
    else out.list.push(argv[i])
  }
  return out
}

const {Lexer, Parser} = await loadEngine()
const options = args()
const replacer = function (key, value) {
  // CallExpression keeps the same array as `args` and `arguments`.
  if (key === 'args' && this.type === 'CallExpression' && this.arguments === value) return undefined
  return value
}
let parseNs = 0n
const lines = []
for (const file of options.list) {
  const source = readFileSync(file, 'utf8')
  const started = process.hrtime.bigint()
  let ast, error
  try {
    const tokens = new Lexer(source).tokenize()
    ast = new Parser(tokens).parse()
  } catch (e) {
    error = splitPosition(String(e?.message ?? e))
    if (!(e instanceof Error) || e.constructor !== Error) error.crash = e?.name ?? typeof e
    if (e?.name === 'PineTypeError') delete error.crash
  }
  parseNs += process.hrtime.bigint() - started
  lines.push(JSON.stringify(error ? {file, ok: false, error} : {file, ok: true, ast}, replacer))
  if (lines.length >= 64) {
    process.stdout.write(lines.join('\n') + '\n')
    lines.length = 0
  }
}
if (lines.length) process.stdout.write(lines.join('\n') + '\n')
if (options.time) process.stderr.write(`oracle: ${options.list.length} files, lex+parse ${(Number(parseNs) / 1e9).toFixed(3)} s\n`)
