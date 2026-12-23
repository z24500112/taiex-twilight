// SPDX-License-Identifier: AGPL-3.0-only
//
// Usage: node pine-rs/tools/gen-intel-libm.mjs
//
// Compiles the Intel x86_64 libm programs that web/src/pine-intel-libm.ts
// interprets (web/src/pine-intel-libm-program.ts, translated by
// scripts/pine-libm-translate.mjs from third_party/intel-libm) into Rust:
// pine-rs/pine-num/src/intel_program.rs. Each function becomes one Rust
// function whose basic blocks are the arms of a `match`; each instruction is a
// statement on the machine state of pine-rs/pine-num/src/intel.rs, which
// implements the instructions with the semantics of the JavaScript
// interpreter. Constant loads from the memory image become literals, and the
// stack slots are resolved at compile time, so the only memory left at run
// time is the table lookups of indexed loads.
//
// The output depends only on the program file, so running this again on the
// same input reproduces intel_program.rs byte for byte.
import {readFileSync, writeFileSync} from 'node:fs'
import {dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const input = 'web/src/pine-intel-libm-program.ts'
const output = 'pine-rs/pine-num/src/intel_program.rs'
const source = readFileSync(resolve(root, input), 'utf8')
const match = (re, what) => { const m = re.exec(source); if (!m) throw Error('no ' + what + ' in ' + input); return m[1] }
const image = Buffer.from(JSON.parse(match(/^export const memoryImage = (".*")\r?$/m, 'memoryImage')), 'base64')
const rcppsNote = match(/^\/\/ (.*)\r?\nexport const rcppsTable/m, 'RCPPS description')
const rcpps = JSON.parse(match(/^export const rcppsTable = new Uint32Array\((\[.*\])\)\r?$/m, 'rcppsTable'))
const programs = JSON.parse(match(/^export const programs: Record<string, unknown\[\]\[\]> = (.*?)\r?$/m, 'programs'))
if (rcpps.length !== 2048) throw Error('the RCPPS table needs 2048 entries')
if (image.length % 16) throw Error('the memory image is not 16-byte aligned')

const order = ['sin', 'cos', 'tan', 'exp', 'log', 'log10', 'pow']
for (const name of Object.keys(programs)) if (!order.includes(name)) throw Error('unexpected program ' + name)

const RSP = 4
const gprNames = {
  64: ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15'],
  32: ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi', 'r8d', 'r9d', 'r10d', 'r11d', 'r12d', 'r13d', 'r14d', 'r15d'],
  16: ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di', 'r8w', 'r9w', 'r10w', 'r11w', 'r12w', 'r13w', 'r14w', 'r15w'],
  8: ['al', 'cl', 'dl', 'bl', 'spl', 'bpl', 'sil', 'dil', 'r8b', 'r9b', 'r10b', 'r11b', 'r12b', 'r13b', 'r14b', 'r15b'],
}
const immediate = o => o.v.startsWith('-') ? -BigInt(o.v.slice(1)) : BigInt(o.v)
const u64 = v => { const h = BigInt.asUintN(64, BigInt(v)).toString(16); return '0x' + h.replace(/\B(?=(?:[\da-f]{4})+$)/g, '_') }
const mask = s => (1n << BigInt(s)) - 1n

// The AT&T text of an instruction, for the comment above its statement.
function text(op, operands) {
  const one = o => {
    if (o.k === 'x') return '%xmm' + o.n
    if (o.k === 'r') return '%' + gprNames[o.s][o.n]
    if (o.k === 'i') return '$' + o.v
    if (o.k === 'l') return 'L' + o.t
    const base = o.base < 0 ? (o.index < 0 ? '%rip' : '') : '%' + gprNames[64][o.base]
    const index = o.index < 0 ? '' : ',%' + gprNames[64][o.index] + (o.scale !== 1 ? ',' + o.scale : '')
    return (o.disp ? o.disp : '') + '(' + base + index + ')'
  }
  return operands.length ? op + ' ' + operands.map(one).join(', ') : op
}

// The rsp offset before each instruction, relative to rsp at entry. rsp only
// moves by pushq, popq and immediate subq/addq, and is otherwise only the base
// of stack operands, so every stack operand is a fixed slot.
function stackOffsets(name, code) {
  const offsets = new Array(code.length)
  const work = [[0, 0]]
  while (work.length) {
    const [pc, offset] = work.pop()
    if (pc >= code.length) throw Error(`${name}: runs past its last instruction`)
    if (offsets[pc] !== undefined) {
      if (offsets[pc] !== offset) throw Error(`${name}:${pc}: rsp differs between paths`)
      continue
    }
    offsets[pc] = offset
    const [op, a, b] = code[pc]
    let next = offset
    if (op === 'pushq') next -= 8
    else if (op === 'popq') next += 8
    else if ((op === 'subq' || op === 'addq') && b.k === 'r' && b.n === RSP) {
      if (a.k !== 'i') throw Error(`${name}:${pc}: rsp moves by a register`)
      next += (op === 'subq' ? -1 : 1) * Number(immediate(a))
    }
    for (const o of code[pc].slice(1)) {
      if (o.k === 'r' && o.n === RSP && !((op === 'subq' || op === 'addq') && o === b)) throw Error(`${name}:${pc}: rsp used as a value`)
      if (o.k === 'r' && op === 'pushq' && o.n === RSP) throw Error(`${name}:${pc}: pushq %rsp`)
      if (o.k === 'm' && o.index === RSP) throw Error(`${name}:${pc}: rsp as an index`)
    }
    if (op === 'ret') continue
    if (op === 'jmp') { work.push([a.t, next]); continue }
    if (op.startsWith('j')) work.push([a.t, next])
    work.push([pc + 1, next])
  }
  return offsets
}

// Byte widths of the memory operands, by instruction and operand position.
const memoryWidth = {
  movl: 4, movw: 2, movq: 8, movsd: 8, addsd: 8, subsd: 8, mulsd: 8, divsd: 8, movddup: 8,
  movapd: 16, movdqa: 16, addpd: 16, subpd: 16, mulpd: 16, andpd: 16, pand: 16, orpd: 16, orps: 16,
  xorpd: 16, pxor: 16, paddd: 16, psubd: 16, paddq: 16, cmpl: 4, cmpq: 8, cmpw: 2, testl: 4,
  addl: 4, addq: 8, subl: 4, subq: 8, andl: 4, andq: 8, andw: 2, orl: 4, orq: 8, xorl: 4, sbbq: 8, imulq: 8,
}

let stackBytes = 0
const compiled = []
for (const name of order) {
  const code = programs[name]
  const offsets = stackOffsets(name, code)
  // Stack slots: byte index = rsp offset + displacement - lowest such sum.
  let low = 0, high = 0
  const touch = (at, width) => { low = Math.min(low, at); high = Math.max(high, at + width) }
  code.forEach(([op, ...operands], pc) => {
    if (offsets[pc] === undefined) return
    if (op === 'pushq') touch(offsets[pc] - 8, 8)
    if (op === 'popq') touch(offsets[pc], 8)
    for (const o of operands) if (o.k === 'm' && o.base === RSP && op !== 'lea') {
      const width = memoryWidth[op]
      if (!width) throw Error(`${name}:${pc}: no width for ${op}`)
      touch(offsets[pc] + o.disp, width)
    }
  })
  stackBytes = Math.max(stackBytes, high - low)
  const slot = (pc, o) => offsets[pc] + o.disp - low

  // A literal of `width` bytes of the memory image.
  const literal = (at, width) => {
    if (at < 0 || at + width > image.length) throw Error(`${name}: constant outside the memory image`)
    if (width === 16) return `[${u64(image.readBigUInt64LE(at))}, ${u64(image.readBigUInt64LE(at + 8))}]`
    return u64(width === 8 ? image.readBigUInt64LE(at) : width === 4 ? image.readUInt32LE(at) : image.readUInt16LE(at))
  }
  // The run-time address of a table operand.
  const address = o => {
    const terms = []
    if (o.base >= 0) terms.push(`c.r[${o.base}]`)
    if (o.index >= 0) terms.push(o.scale === 1 ? `c.r[${o.index}]` : `c.r[${o.index}].wrapping_mul(${o.scale})`)
    if (!terms.length) throw Error('an absolute address')
    let expression = terms[0]
    for (const term of terms.slice(1)) expression += `.wrapping_add(${term})`
    if (o.disp) expression += `.wrapping_add(${u64(o.disp)})`
    return expression
  }
  const isConstant = o => o.base < 0 && o.index < 0
  // Loads of `width` bytes; 16-byte loads give [u64; 2], the others u64.
  const load = (pc, o, width) => {
    if (o.base === RSP) return width === 16 ? `[c.stack_load(${slot(pc, o)}, 8), c.stack_load(${slot(pc, o) + 8}, 8)]` : `c.stack_load(${slot(pc, o)}, ${width})`
    if (isConstant(o)) return literal(o.disp, width)
    return width === 16 ? `c.load128(${address(o)})` : `c.load(${address(o)}, ${width})`
  }
  const store = (pc, o, width, value) => {
    if (o.base !== RSP) throw Error(`${name}:${pc}: a store outside the stack`)
    return `c.stack_store(${slot(pc, o)}, ${width}, ${value});`
  }
  const reg = o => { if (o.k !== 'r') throw Error('register operand'); return o.n }
  const xmm = o => { if (o.k !== 'x') throw Error('xmm operand'); return o.n }
  const get = (n, s) => s === 64 ? `c.r[${n}]` : `c.get(${n}, ${s})`
  const set = (n, s, value) => s === 64 ? `c.r[${n}] = ${value};` : `c.set(${n}, ${s}, ${value});`
  // An integer source operand of s bits, zero-extended to u64.
  const integer = (pc, o, s) => {
    if (o.k === 'r') return get(o.n, s)
    if (o.k === 'i') return u64(BigInt.asUintN(s, immediate(o)))
    if (o.k === 'm') return load(pc, o, s / 8)
    throw Error(`${name}:${pc}: integer operand`)
  }
  // The low 64 bits of an xmm source operand of `width` bytes.
  const low64 = (pc, o, width) => o.k === 'x' ? `c.x[${o.n}][0]` : load(pc, o, width === 16 ? 8 : width)
  const pair = (pc, o) => o.k === 'x' ? `c.x[${o.n}]` : load(pc, o, 16)
  const size = op => op.endsWith('q') ? 64 : op.endsWith('w') ? 16 : 32

  function statement(pc, op, a, b, c3) {
    switch (op) {
      case 'movl': case 'movq': case 'movw': {
        const s = op === 'movl' ? 32 : op === 'movw' ? 16 : 64
        if (b.k === 'x') {
          const value = a.k === 'x' ? `c.x[${a.n}][0]` : a.k === 'm' ? load(pc, a, 8) : integer(pc, a, 64)
          return `c.x[${b.n}] = [${value}, 0];`
        }
        if (a.k === 'x') return b.k === 'm' ? store(pc, b, 8, `c.x[${a.n}][0]`) : set(reg(b), 64, `c.x[${a.n}][0]`)
        if (b.k === 'm') return store(pc, b, s / 8, integer(pc, a, s))
        return set(reg(b), s, integer(pc, a, s))
      }
      case 'movd':
        if (b.k === 'x') return `c.x[${b.n}] = [${a.k === 'r' && a.s === 64 ? get(a.n, 64) : integer(pc, a, 32)}, 0];`
        if (a.k === 'x' && b.k === 'r') return b.s === 64 ? set(b.n, 64, `c.x[${a.n}][0]`) : set(b.n, 32, `c.x[${a.n}][0] & 0xffff_ffff`)
        throw Error('movd form')
      case 'addl': case 'addq': { const s = size(op); return `{ let v = c.add(${get(reg(b), s)}, ${integer(pc, a, s)}, ${s}, 0); ${set(b.n, s, 'v')} }` }
      case 'subl': case 'subq': { const s = size(op); return `{ let v = c.sub(${get(reg(b), s)}, ${integer(pc, a, s)}, ${s}, 0); ${set(b.n, s, 'v')} }` }
      case 'sbbq': return `{ let borrow = u64::from(c.cf); let v = c.sub(${get(reg(b), 64)}, ${integer(pc, a, 64)}, 64, borrow); ${set(b.n, 64, 'v')} }`
      case 'cmpl': case 'cmpq': case 'cmpw': { const s = size(op); return `c.sub(${integer(pc, b, s)}, ${integer(pc, a, s)}, ${s}, 0);` }
      case 'testl': return `c.logic(${integer(pc, b, 32)} & ${integer(pc, a, 32)}, 32);`
      case 'andl': case 'andq': case 'andw': case 'orl': case 'orq': case 'xorl': {
        const s = size(op), operator = op.startsWith('and') ? '&' : op.startsWith('or') ? '|' : '^'
        return `{ let v = c.logic(${get(reg(b), s)} ${operator} ${integer(pc, a, s)}, ${s}); ${set(b.n, s, 'v')} }`
      }
      case 'negl': return `{ let v = c.get(${reg(a)}, 32); let r = c.sub(0, v, 32, 0); ${set(a.n, 32, 'r')} c.cf = v != 0; }`
      case 'notl': return set(reg(a), 32, `!c.get(${a.n}, 32)`)
      case 'shll': case 'shlq': case 'shrl': case 'shrq': case 'sarl': {
        const s = size(op), kind = op.slice(0, 3)
        const count = a.k === 'i' ? u64(BigInt.asUintN(64, immediate(a))) : `c.get(${reg(a)}, 8)`
        return `{ let v = c.${kind}(${get(reg(b), s)}, ${count}, ${s}); ${set(b.n, s, 'v')} }`
      }
      case 'imulq': return `{ let v = c.imul(${get(reg(b), 64)}, ${integer(pc, a, 64)}); ${set(b.n, 64, 'v')} }`
      case 'bsr': { const s = a.s; return `{ let v = ${integer(pc, a, s)}; c.bsr(${reg(b)}, ${s}, v); }` }
      case 'lea':
        if (a.k !== 'm' || a.base === RSP) throw Error(`${name}:${pc}: lea form`)
        return set(reg(b), 64, isConstant(a) ? u64(a.disp) : address(a))
      case 'pushq': return `c.stack_store(${offsets[pc] - 8 - low}, 8, ${get(reg(a), 64)});`
      case 'popq': return `{ let v = c.stack_load(${offsets[pc] - low}, 8); ${set(reg(a), 64, 'v')} }`
      // SSE2 instructions.
      case 'movapd': case 'movdqa': return `c.x[${xmm(b)}] = ${pair(pc, a)};`
      case 'movsd':
        if (b.k === 'm') return store(pc, b, 8, `c.x[${xmm(a)}][0]`)
        if (a.k === 'm') return `c.x[${xmm(b)}] = [${load(pc, a, 8)}, 0];`
        return `c.x[${xmm(b)}][0] = c.x[${xmm(a)}][0];`
      case 'movddup': return `{ let v = ${low64(pc, a, 8)}; c.x[${xmm(b)}] = [v, v]; }`
      case 'addsd': case 'subsd': case 'mulsd': case 'divsd': return `c.x[${xmm(b)}][0] = ${op}(c.x[${b.n}][0], ${low64(pc, a, 8)});`
      case 'addpd': case 'subpd': case 'mulpd': return `c.x[${xmm(b)}] = ${op}(c.x[${b.n}], ${pair(pc, a)});`
      case 'mulss': return `c.x[${xmm(b)}][0] = mulss(c.x[${xmm(b)}][0], c.x[${xmm(a)}][0]);`
      case 'andpd': case 'pand': case 'orpd': case 'orps': case 'xorpd': case 'pxor': {
        const helper = op === 'andpd' || op === 'pand' ? 'and128' : op === 'xorpd' || op === 'pxor' ? 'xor128' : 'or128'
        return `c.x[${xmm(b)}] = ${helper}(c.x[${b.n}], ${pair(pc, a)});`
      }
      case 'unpcklpd': return `c.x[${xmm(b)}][1] = c.x[${xmm(a)}][0];`
      case 'unpckhpd': return `{ let hi = c.x[${xmm(a)}][1]; c.x[${xmm(b)}][0] = c.x[${b.n}][1]; c.x[${b.n}][1] = hi; }`
      case 'pshufd': return `c.x[${xmm(c3)}] = pshufd(c.x[${xmm(b)}], ${Number(immediate(a))});`
      case 'psllq': case 'psrlq': {
        const count = a.k === 'i' ? u64(BigInt.asUintN(64, immediate(a))) : `c.x[${xmm(a)}][0].min(64)`
        return `c.x[${xmm(b)}] = ${op}(c.x[${b.n}], ${count});`
      }
      case 'psrld': case 'psrad': return `c.x[${xmm(b)}] = ${op}(c.x[${b.n}], ${u64(BigInt.asUintN(64, immediate(a)))});`
      case 'paddd': case 'psubd': case 'paddq': return `c.x[${xmm(b)}] = ${op}(c.x[${b.n}], ${pair(pc, a)});`
      case 'pextrw': return set(reg(c3), 32, `pextrw(c.x[${xmm(b)}], ${Number(immediate(a)) & 7})`)
      case 'pinsrw': return `c.x[${xmm(c3)}] = pinsrw(c.x[${c3.n}], ${Number(immediate(a)) & 7}, ${integer(pc, b, 32)});`
      case 'cvtsi2sd': return `c.x[${xmm(b)}][0] = f64::from(${integer(pc, a, 32)} as u32 as i32).to_bits();`
      case 'cvtsi2sdq': return `c.x[${xmm(b)}][0] = (${integer(pc, a, 64)} as i64 as f64).to_bits();`
      case 'cvttsd2si': return set(reg(b), b.s, `truncate${b.s}(f64::from_bits(c.x[${xmm(a)}][0]))`)
      case 'cvttpd2dq': return `c.x[${xmm(b)}] = cvttpd2dq(c.x[${xmm(a)}]);`
      case 'cvtdq2pd': return `c.x[${xmm(b)}] = cvtdq2pd(c.x[${xmm(a)}]);`
      case 'rcpps': return `c.x[${xmm(b)}] = rcpps(c.x[${xmm(a)}]);`
      default: throw Error(`${name}:${pc}: unsupported instruction ${op}`)
    }
  }

  const conditions = {
    je: 'c.zf', jne: '!c.zf', ja: '!c.cf && !c.zf', jae: '!c.cf', jnb: '!c.cf', jb: 'c.cf', jbe: 'c.cf || c.zf',
    jl: 'c.sf != c.of', jle: 'c.zf || c.sf != c.of', jg: '!c.zf && c.sf == c.of', jge: 'c.sf == c.of',
  }
  // Basic blocks start at the entry, at jump targets and after jumps.
  const leaders = new Set([0])
  code.forEach(([op, a], pc) => {
    if (op === 'ret' || op.startsWith('j')) { if (pc + 1 < code.length) leaders.add(pc + 1) }
    if (op.startsWith('j')) leaders.add(a.t)
  })
  const starts = [...leaders].sort((x, y) => x - y)
  const blockOf = new Map(starts.map((pc, i) => [pc, i]))
  const lines = []
  const argument = name === 'pow' ? 'x: f64, y: f64' : 'x: f64'
  lines.push(`pub(crate) fn ${name}(${argument}) -> f64 {`)
  lines.push(`    let mut c = Cpu::new(x.to_bits(), ${name === 'pow' ? 'y.to_bits()' : '0'});`)
  lines.push('    let mut block = 0u16;')
  lines.push('    loop {')
  lines.push('        match block {')
  starts.forEach((start, i) => {
    const end = i + 1 < starts.length ? starts[i + 1] : code.length
    lines.push(`            ${i} => {`)
    let terminated = false
    for (let pc = start; pc < end; pc++) {
      const [op, a, b, c3] = code[pc]
      lines.push(`                // ${pc}: ${text(op, code[pc].slice(1))}`)
      if (op === 'ret') { lines.push('                return f64::from_bits(c.x[0][0]);'); terminated = true; continue }
      if (op === 'jmp') { lines.push(`                block = ${blockOf.get(a.t)};`); lines.push('                continue;'); terminated = true; continue }
      if (op.startsWith('j')) {
        if (!conditions[op]) throw Error(`${name}:${pc}: unsupported jump ${op}`)
        lines.push(`                if ${conditions[op]} {`)
        lines.push(`                    block = ${blockOf.get(a.t)};`)
        lines.push('                    continue;')
        lines.push('                }')
        continue
      }
      if ((op === 'subq' || op === 'addq') && b.k === 'r' && b.n === RSP) { lines.push('                // (the stack slots are resolved at compile time)'); continue }
      lines.push('                ' + statement(pc, op, a, b, c3))
    }
    if (!terminated) {
      if (end >= code.length) throw Error(`${name}: falls off its end`)
      lines.push(`                block = ${blockOf.get(end)};`)
    }
    lines.push('            }')
  })
  lines.push('            _ => unreachable!(),')
  lines.push('        }')
  lines.push('    }')
  lines.push('}')
  compiled.push({name, instructions: code.length, blocks: starts.length, text: lines.join('\n')})
}
stackBytes = Math.ceil(stackBytes / 16) * 16

const words = []
for (let at = 0; at < image.length; at += 8) words.push(u64(image.readBigUInt64LE(at)))
const wordLines = []
for (let i = 0; i < words.length; i += 4) wordLines.push('    ' + words.slice(i, i + 4).join(', ') + ',')
const rcppsLines = []
for (let i = 0; i < rcpps.length; i += 8) rcppsLines.push('    ' + rcpps.slice(i, i + 8).map(v => '0x' + v.toString(16).padStart(8, '0')).join(', ') + ',')

const intelNotice = readFileSync(resolve(root, 'third_party/intel-libm/e_exp.S'), 'utf8').split(/\r?\n/)
const noticeEnd = intelNotice.indexOf('*/')
if (!intelNotice[0].startsWith('/*') || noticeEnd < 0) throw Error('no Intel notice in e_exp.S')
const notice = intelNotice.slice(1, noticeEnd).map(l => ('// ' + l).trimEnd())

const out = [
  '// SPDX-License-Identifier: BSD-3-Clause',
  '//',
  '// @generated by pine-rs/tools/gen-intel-libm.mjs from web/src/pine-intel-libm-program.ts,',
  '// which scripts/pine-libm-translate.mjs translates from third_party/intel-libm',
  '// (s_sin.S, s_cos.S, s_tan.S, e_exp.S, e_log.S, e_log10.S, e_pow.S, from Android',
  '// bionic). Do not edit; regenerate with',
  '//',
  '//     node pine-rs/tools/gen-intel-libm.mjs',
  '//',
  '// The instruction sequences and constant tables below are Intel\'s:',
  '//',
  ...notice,
  '',
  'use crate::intel::{',
  '    addpd, addsd, and128, cvtdq2pd, cvttpd2dq, divsd, mulpd, mulsd, mulss, or128, paddd, paddq, pextrw,',
  '    pinsrw, pshufd, psllq, psrad, psrld, psrlq, psubd, rcpps, subpd, subsd, truncate32, truncate64, xor128,',
  '    Cpu,',
  '};',
  '',
  `/// Bytes of stack that the functions use below their entry stack pointer.`,
  `pub(crate) const STACK_BYTES: usize = ${stackBytes};`,
  '',
  `/// The constant tables of the seven functions (${image.length} bytes), as little-endian`,
  '/// 64-bit words. Indexed loads read them through [`IMAGE`].',
  `const IMAGE_WORDS: [u64; ${words.length}] = [`,
  ...wordLines,
  '];',
  '',
  `/// The constant tables as bytes, at the addresses the programs compute.`,
  `pub(crate) static IMAGE: [u8; ${image.length}] = {`,
  `    let mut bytes = [0u8; ${image.length}];`,
  '    let mut i = 0;',
  `    while i < ${words.length} {`,
  '        let word = IMAGE_WORDS[i].to_le_bytes();',
  '        let mut j = 0;',
  '        while j < 8 {',
  '            bytes[8 * i + j] = word[j];',
  '            j += 1;',
  '        }',
  '        i += 1;',
  '    }',
  '    bytes',
  '};',
  '',
  `/// ${rcppsNote}`,
  '/// Entry i is the result for the input 1 + i/2048.',
  'pub(crate) static RCPPS: [u32; 2048] = [',
  ...rcppsLines,
  '];',
  ...compiled.flatMap(f => ['', `/// ${f.name}: ${f.instructions} instructions in ${f.blocks} basic blocks.`, f.text]),
  '',
].join('\n')
writeFileSync(resolve(root, output), out)
process.stdout.write(JSON.stringify({output, bytes: out.length, stackBytes, image: image.length,
  functions: Object.fromEntries(compiled.map(f => [f.name, {instructions: f.instructions, blocks: f.blocks}]))}) + '\n')
