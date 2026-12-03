// Usage: node scripts/pine-libm-translate.mjs
// Translates the Intel x86_64 libm sources in third_party/intel-libm into
// web/src/pine-intel-libm-program.ts: each function's instruction list, with
// labels resolved to instruction indices, and one memory image holding every
// constant table. web/src/pine-intel-libm.ts executes the program.
import {readFileSync, writeFileSync} from 'node:fs'
import {dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const files = {sin: 's_sin.S', cos: 's_cos.S', tan: 's_tan.S', exp: 'e_exp.S', log: 'e_log.S', log10: 'e_log10.S', pow: 'e_pow.S'}

const gprNames = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15']
const gpr = {}
gprNames.forEach((name, n) => { gpr[name] = [n, 64] })
for (const [n, name] of ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'].entries()) gpr[name] = [n, 32]
for (const [n, name] of ['ax', 'cx', 'dx', 'bx'].entries()) gpr[name] = [n, 16]
for (const [n, name] of ['al', 'cl', 'dl', 'bl'].entries()) gpr[name] = [n, 8]
for (let n = 8; n < 16; n++) { gpr[`r${n}d`] = [n, 32]; gpr[`r${n}w`] = [n, 16]; gpr[`r${n}b`] = [n, 8] }

const bytes = []
const labels = {}
const pending = []
const align = n => { while (bytes.length % n) bytes.push(0) }
const word = value => { const v = BigInt.asUintN(32, BigInt(value)); for (let i = 0n; i < 4n; i++) bytes.push(Number((v >> (8n * i)) & 0xffn)) }
const number = text => text.trim().startsWith('-') ? -Number(BigInt(text.trim().slice(1))) : Number(BigInt(text.trim()))

function splitOperands(text) {
  const out = []
  let depth = 0, current = ''
  for (const ch of text) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) { out.push(current.trim()); current = ''; continue }
    current += ch
  }
  if (current.trim()) out.push(current.trim())
  return out
}

function operand(text, scope) {
  if (text.startsWith('%xmm')) return {k: 'x', n: Number(text.slice(4))}
  if (text.startsWith('%')) {
    const reg = gpr[text.slice(1)]
    if (!reg) throw Error('unknown register ' + text)
    return {k: 'r', n: reg[0], s: reg[1]}
  }
  if (text.startsWith('$')) return {k: 'i', v: text.slice(1)}
  const memory = /^([^()]*)\(([^)]*)\)$/.exec(text)
  if (memory) {
    const [baseText, indexText, scaleText] = memory[2].split(',').map(s => s.trim())
    const base = baseText === '%rip' || !baseText ? -1 : gpr[baseText.slice(1)][0]
    const index = indexText ? gpr[indexText.slice(1)][0] : -1
    return {k: 'm', base, index, scale: scaleText ? Number(scaleText) : 1, disp: memory[1] ? displacement(memory[1], scope) : 0}
  }
  // A bare name is a jump target, or a memory reference without a base.
  return {k: 'l', name: text}
}

// A displacement is a number, a label, or a sum of both. Labels resolve after layout.
function displacement(text, scope) {
  const terms = text.replace(/-/g, '+-').split('+').filter(Boolean)
  const parts = terms.map(term => /^-?(0x[\da-f]+|\d+)$/i.test(term) ? {n: number(term)} : {label: `${scope}:${term}`})
  return parts.length === 1 && 'n' in parts[0] ? parts[0].n : parts
}

const programs = {}
for (const [fn, file] of Object.entries(files)) {
  const lines = readFileSync(resolve(root, 'third_party/intel-libm', file), 'utf8').split(/\r?\n/)
  const start = lines.findIndex(l => l.startsWith(`ENTRY(${fn})`)), end = lines.findIndex(l => l.startsWith(`END(${fn})`))
  if (start < 0 || end < 0) throw Error(`no ${fn} in ${file}`)
  const code = [], codeLabels = {}
  for (const raw of lines.slice(start + 1, end)) {
    const line = raw.replace(/\/\/.*$/, '').replace(/#.*$/, '').trim()
    if (!line || line.startsWith('.cfi') || line.startsWith('.p2align') || line.startsWith('.align')) continue
    const label = /^([.\w]+):$/.exec(line)
    if (label) { codeLabels[label[1]] = code.length; continue }
    const [op, ...rest] = line.split(/\s+/)
    code.push([op, ...splitOperands(rest.join(' ')).map(o => operand(o, file))])
  }
  for (const instr of code) for (const o of instr.slice(1)) {
    if (o.k === 'l') {
      if (!(o.name in codeLabels)) throw Error(`${fn}: unknown jump target ${o.name}`)
      o.t = codeLabels[o.name]
      delete o.name
    }
  }
  programs[fn] = code
  // The constant tables follow the function.
  for (const raw of lines.slice(end + 1)) {
    const line = raw.replace(/\/\/.*$/, '').replace(/#.*$/, '').trim()
    if (!line) continue
    const label = /^([.\w]+):$/.exec(line)
    if (label) { labels[`${file}:${label[1]}`] = bytes.length; continue }
    const [directive, ...args] = line.split(/\s+/)
    const values = args.join(' ').split(',').map(s => s.trim()).filter(Boolean)
    if (directive === '.align') align(Number(values[0]))
    else if (directive === '.long') values.forEach(word)
    else if (directive === '.byte') values.forEach(v => bytes.push(number(v) & 0xff))
    else if (directive === '.space') for (let i = 0; i < Number(values[0]); i++) bytes.push(0)
    else if (directive === '.section' && /eh_frame|note/.test(line)) break
    else if (!['.type', '.size', '.section', '.data', '.text', '.globl'].includes(directive)) throw Error(`${file}: unhandled directive ${line}`)
  }
}

// Resolve the labelled displacements.
for (const code of Object.values(programs)) for (const instr of code) for (const o of instr.slice(1)) {
  if (o.k === 'm' && Array.isArray(o.disp)) o.disp = o.disp.reduce((sum, part) => {
    if ('n' in part) return sum + part.n
    if (!(part.label in labels)) throw Error('unknown data label ' + part.label)
    return sum + labels[part.label]
  }, 0)
}
align(16)
const image = Buffer.from(bytes).toString('base64')
const header = `// Generated by scripts/pine-libm-translate.mjs from third_party/intel-libm
// (Copyright (c) 2014, Intel Corporation, BSD 3-clause license). Do not edit.
`
const rcpps = JSON.parse(readFileSync(resolve(root, 'third_party/intel-libm/rcpps-table.json'), 'utf8'))
if (rcpps.values.length !== 2048) throw Error('the RCPPS table needs 2048 entries')
writeFileSync(resolve(root, 'web/src/pine-intel-libm-program.ts'), header +
  `export const memoryImage = ${JSON.stringify(image)}\n` +
  `// ${rcpps.description}\nexport const rcppsTable = new Uint32Array(${JSON.stringify(rcpps.values.map(v => Number(v)))})\n` +
  `export const programs: Record<string, unknown[][]> = ${JSON.stringify(programs)}\n`)
process.stdout.write(JSON.stringify({bytes: bytes.length, instructions: Object.fromEntries(Object.entries(programs).map(([k, v]) => [k, v.length]))}) + '\n')
