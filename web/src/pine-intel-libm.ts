// TradingView runs Pine on Java, whose java.lang.Math sin, cos, tan, exp, log,
// log10 and pow are the Intel libm algorithms on x86_64, and which returns x*x
// for pow(x, 2). JavaScript engines compute these functions differently, so
// the last bit of a Pine result could depend on the user's browser. This module
// executes Intel's own x86_64 code for them, translated by
// scripts/pine-libm-translate.mjs from third_party/intel-libm (Copyright (c)
// 2014, Intel Corporation, BSD 3-clause license), on a small interpreter of the
// SSE2 and integer instructions that code uses. The results are verified bit
// for bit against Java by web/tests/pine-libm.test.mjs.
import { memoryImage, programs, rcppsTable } from './pine-intel-libm-program.ts'

type Operand = {k: 'x', n: number} | {k: 'r', n: number, s: number} | {k: 'i', v: string} | {k: 'l', t: number} |
  {k: 'm', base: number, index: number, scale: number, disp: number}
type Instruction = [string, ...Operand[]]

const decoded = typeof atob === 'function'
  ? Uint8Array.from(atob(memoryImage), c => c.charCodeAt(0))
  : new Uint8Array((globalThis as unknown as {Buffer: {from(s: string, e: string): Uint8Array}}).Buffer.from(memoryImage, 'base64'))
const stackSize = 4096
const memory = new Uint8Array(decoded.length + stackSize)
memory.set(decoded)
const view = new DataView(memory.buffer)

// Sixteen xmm registers and a scratch register for memory sources.
const xmm = new ArrayBuffer(17 * 16)
const f64 = new Float64Array(xmm), f32 = new Float32Array(xmm), u32 = new Uint32Array(xmm),
  i32 = new Int32Array(xmm), u16 = new Uint16Array(xmm), q64 = new BigUint64Array(xmm), x8 = new Uint8Array(xmm)
const scratch = 16
const gpr = new Array<bigint>(16).fill(0n)
let cf = false, zf = false, sf = false, of = false

const mask = (s: number) => (1n << BigInt(s)) - 1n
const sign = (v: bigint, s: number) => ((v >> BigInt(s - 1)) & 1n) === 1n
function readR(n: number, s: number) { return gpr[n] & mask(s) }
function writeR(n: number, s: number, v: bigint) {
  if (s === 64) gpr[n] = BigInt.asUintN(64, v)
  else if (s === 32) gpr[n] = BigInt.asUintN(32, v)
  else gpr[n] = (gpr[n] & ~mask(s)) | (BigInt.asUintN(s, v))
}
function address(o: {base: number, index: number, scale: number, disp: number}) {
  let a = BigInt(o.disp)
  if (o.base >= 0) a += gpr[o.base]
  if (o.index >= 0) a += gpr[o.index] * BigInt(o.scale)
  return Number(BigInt.asUintN(64, a))
}
function immediate(o: {v: string}) { return o.v.startsWith('-') ? -BigInt(o.v.slice(1)) : BigInt(o.v) }
// An integer source operand of the given size.
function integer(o: Operand, s: number): bigint {
  if (o.k === 'r') return readR(o.n, s)
  if (o.k === 'i') return BigInt.asUintN(s, immediate(o))
  if (o.k === 'm') {
    const a = address(o)
    return s === 64 ? view.getBigUint64(a, true) : s === 32 ? BigInt(view.getUint32(a, true)) : BigInt(view.getUint16(a, true))
  }
  throw Error('integer operand')
}
// The xmm register holding a source operand; memory is loaded into the scratch register.
function source(o: Operand, bytes: number) {
  if (o.k === 'x') return o.n
  if (o.k !== 'm') throw Error('xmm operand')
  const a = address(o)
  x8.fill(0, scratch * 16, scratch * 16 + 16)
  x8.set(memory.subarray(a, a + bytes), scratch * 16)
  return scratch
}
function flagsResult(r: bigint, s: number) { zf = r === 0n; sf = sign(r, s) }
function add(a: bigint, b: bigint, s: number, carry = 0n) {
  const full = a + b + carry, r = full & mask(s)
  cf = full > mask(s); of = sign(a, s) === sign(b, s) && sign(r, s) !== sign(a, s)
  flagsResult(r, s); return r
}
function sub(a: bigint, b: bigint, s: number, borrow = 0n) {
  const r = BigInt.asUintN(s, a - b - borrow)
  cf = a < b + borrow; of = sign(a, s) !== sign(b, s) && sign(r, s) !== sign(a, s)
  flagsResult(r, s); return r
}
function logic(r: bigint, s: number) { cf = false; of = false; flagsResult(r, s); return r }
function shift(kind: 'shl' | 'shr' | 'sar', a: bigint, count: number, s: number) {
  count &= s === 64 ? 63 : 31
  if (!count) return a
  let r: bigint
  if (kind === 'shl') { r = (a << BigInt(count)) & mask(s); cf = ((a >> BigInt(s - count)) & 1n) === 1n; of = sign(r, s) !== cf }
  else if (kind === 'shr') { r = a >> BigInt(count); cf = ((a >> BigInt(count - 1)) & 1n) === 1n; of = sign(a, s) }
  else { const signed = BigInt.asIntN(s, a); r = BigInt.asUintN(s, signed >> BigInt(count)); cf = ((signed >> BigInt(count - 1)) & 1n) === 1n; of = false }
  flagsResult(r, s); return r
}
function truncate(x: number, s: 32 | 64) {
  const limit = s === 32 ? 2 ** 31 : 2 ** 63
  if (!(x > -limit - 1 && x < limit)) return s === 32 ? 0x80000000n : 0x8000000000000000n
  return BigInt.asUintN(s, BigInt(Math.trunc(x)))
}
// RCPPS is an approximation whose bits are specific to the processor. On Intel
// processors its result depends only on the top 11 mantissa bits of the input,
// and the result mantissa does not depend on the exponent. A zero or subnormal
// input gives an infinity, an infinity gives zero, and a result below the
// normal range is zero.
const single = new DataView(new ArrayBuffer(4))
function reciprocal(x: number) {
  single.setFloat32(0, x)
  const bits = single.getUint32(0), negative = bits & 0x80000000, e = (bits >>> 23) & 0xff, m = bits & 0x7fffff
  if (e === 0xff) return m ? NaN : negative ? -0 : 0
  if (e === 0) return negative ? -Infinity : Infinity
  const exponent = 253 - e
  if (exponent <= 0) return negative ? -0 : 0
  single.setUint32(0, (negative | (exponent << 23) | (rcppsTable[m >>> 12] & 0x7fffff)) >>> 0)
  return single.getFloat32(0)
}

function execute(code: Instruction[]) {
  let pc = 0
  for (;;) {
    const [op, a, b, c] = code[pc++]
    switch (op) {
      case 'ret': return f64[0]
      case 'jmp': pc = (a as {t: number}).t; break
      case 'je': if (zf) pc = (a as {t: number}).t; break
      case 'jne': if (!zf) pc = (a as {t: number}).t; break
      case 'ja': if (!cf && !zf) pc = (a as {t: number}).t; break
      case 'jae': case 'jnb': if (!cf) pc = (a as {t: number}).t; break
      case 'jb': if (cf) pc = (a as {t: number}).t; break
      case 'jbe': if (cf || zf) pc = (a as {t: number}).t; break
      case 'jl': if (sf !== of) pc = (a as {t: number}).t; break
      case 'jle': if (zf || sf !== of) pc = (a as {t: number}).t; break
      case 'jg': if (!zf && sf === of) pc = (a as {t: number}).t; break
      case 'jge': if (sf === of) pc = (a as {t: number}).t; break
      // Integer instructions. AT&T order: source, destination.
      case 'movl': case 'movq': case 'movw': {
        const s = op === 'movl' ? 32 : op === 'movw' ? 16 : 64
        if (b.k === 'x') {
          // movq to an xmm register clears its upper half.
          const n = b.n
          if (a.k === 'x') q64[2 * n] = q64[2 * a.n]
          else if (a.k === 'm') q64[2 * n] = view.getBigUint64(address(a), true)
          else q64[2 * n] = integer(a, 64)
          q64[2 * n + 1] = 0n
        } else if (a.k === 'x') {
          if (b.k === 'm') view.setBigUint64(address(b), q64[2 * a.n], true)
          else writeR((b as {n: number}).n, 64, q64[2 * a.n])
        } else if (b.k === 'm') {
          const v = integer(a, s), at = address(b)
          if (s === 64) view.setBigUint64(at, v, true); else if (s === 32) view.setUint32(at, Number(v), true); else view.setUint16(at, Number(v), true)
        } else writeR((b as {n: number}).n, s, integer(a, s))
        break
      }
      case 'movd': {
        if (b.k === 'x') { const n = b.n; if (a.k === 'r' && a.s === 64) q64[2 * n] = readR(a.n, 64); else { q64[2 * n] = 0n; u32[4 * n] = Number(integer(a, 32)) } q64[2 * n + 1] = 0n }
        else if (a.k === 'x' && b.k === 'r') { if (b.s === 64) writeR(b.n, 64, q64[2 * a.n]); else writeR(b.n, 32, BigInt(u32[4 * a.n])) }
        else throw Error('movd form')
        break
      }
      case 'addl': case 'addq': { const s = op === 'addl' ? 32 : 64, d = b as {n: number}; writeR(d.n, s, add(readR(d.n, s), integer(a, s), s)); break }
      case 'subl': case 'subq': { const s = op === 'subl' ? 32 : 64, d = b as {n: number}; writeR(d.n, s, sub(readR(d.n, s), integer(a, s), s)); break }
      case 'sbbq': { const d = b as {n: number}; writeR(d.n, 64, sub(readR(d.n, 64), integer(a, 64), 64, cf ? 1n : 0n)); break }
      case 'cmpl': case 'cmpq': case 'cmpw': { const s = op === 'cmpl' ? 32 : op === 'cmpq' ? 64 : 16; sub(integer(b, s), integer(a, s), s); break }
      case 'testl': logic(integer(b, 32) & integer(a, 32), 32); break
      case 'andl': case 'andq': case 'andw': { const s = op === 'andl' ? 32 : op === 'andq' ? 64 : 16, d = b as {n: number}; writeR(d.n, s, logic(readR(d.n, s) & integer(a, s), s)); break }
      case 'orl': case 'orq': { const s = op === 'orl' ? 32 : 64, d = b as {n: number}; writeR(d.n, s, logic(readR(d.n, s) | integer(a, s), s)); break }
      case 'xorl': { const d = b as {n: number}; writeR(d.n, 32, logic(readR(d.n, 32) ^ integer(a, 32), 32)); break }
      case 'negl': { const d = a as {n: number}; const v = readR(d.n, 32); writeR(d.n, 32, sub(0n, v, 32)); cf = v !== 0n; break }
      case 'notl': { const d = a as {n: number}; writeR(d.n, 32, ~readR(d.n, 32)); break }
      case 'shll': case 'shlq': case 'shrl': case 'shrq': case 'sarl': {
        const s = op.endsWith('q') ? 64 : 32, d = b as {n: number}, kind = op.slice(0, 3) as 'shl' | 'shr' | 'sar'
        const count = a.k === 'i' ? Number(immediate(a)) : Number(readR((a as {n: number}).n, 8))
        writeR(d.n, s, shift(kind, readR(d.n, s), count, s)); break
      }
      case 'imulq': { const d = b as {n: number}; const full = BigInt.asIntN(64, readR(d.n, 64)) * BigInt.asIntN(64, integer(a, 64)); const r = BigInt.asUintN(64, full); cf = of = BigInt.asIntN(64, r) !== full; flagsResult(r, 64); writeR(d.n, 64, r); break }
      case 'bsr': {
        const s = (a as {s: number}).s, v = integer(a, s), d = b as {n: number}
        zf = v === 0n
        if (!zf) writeR(d.n, s, BigInt(v.toString(2).length - 1))
        break
      }
      case 'lea': writeR((b as {n: number}).n, 64, BigInt(address(a as Operand & {k: 'm'}))); break
      case 'pushq': gpr[4] -= 8n; view.setBigUint64(Number(gpr[4]), readR((a as {n: number}).n, 64), true); break
      case 'popq': writeR((a as {n: number}).n, 64, view.getBigUint64(Number(gpr[4]), true)); gpr[4] += 8n; break
      // SSE2 instructions.
      case 'movapd': case 'movdqa': { const s = source(a, 16), d = (b as {n: number}).n; if (b.k !== 'x') throw Error('store form'); q64[2 * d] = q64[2 * s]; q64[2 * d + 1] = q64[2 * s + 1]; break }
      case 'movsd': {
        if (b.k === 'm') view.setFloat64(address(b), f64[2 * (a as {n: number}).n], true)
        else if (a.k === 'm') { const d = (b as {n: number}).n; f64[2 * d] = view.getFloat64(address(a), true); q64[2 * d + 1] = 0n }
        else q64[2 * (b as {n: number}).n] = q64[2 * (a as {n: number}).n]
        break
      }
      case 'movddup': { const s = source(a, 8), d = (b as {n: number}).n; q64[2 * d] = q64[2 * s]; q64[2 * d + 1] = q64[2 * s]; break }
      case 'addsd': { const s = source(a, 8), d = (b as {n: number}).n; f64[2 * d] = f64[2 * d] + f64[2 * s]; break }
      case 'subsd': { const s = source(a, 8), d = (b as {n: number}).n; f64[2 * d] = f64[2 * d] - f64[2 * s]; break }
      case 'mulsd': { const s = source(a, 8), d = (b as {n: number}).n; f64[2 * d] = f64[2 * d] * f64[2 * s]; break }
      case 'divsd': { const s = source(a, 8), d = (b as {n: number}).n; f64[2 * d] = f64[2 * d] / f64[2 * s]; break }
      case 'addpd': { const s = source(a, 16), d = (b as {n: number}).n; f64[2 * d] += f64[2 * s]; f64[2 * d + 1] += f64[2 * s + 1]; break }
      case 'subpd': { const s = source(a, 16), d = (b as {n: number}).n; f64[2 * d] -= f64[2 * s]; f64[2 * d + 1] -= f64[2 * s + 1]; break }
      case 'mulpd': { const s = source(a, 16), d = (b as {n: number}).n; f64[2 * d] *= f64[2 * s]; f64[2 * d + 1] *= f64[2 * s + 1]; break }
      case 'mulss': { const s = source(a, 4), d = (b as {n: number}).n; f32[4 * d] = Math.fround(f32[4 * d] * f32[4 * s]); break }
      case 'andpd': case 'pand': { const s = source(a, 16), d = (b as {n: number}).n; q64[2 * d] &= q64[2 * s]; q64[2 * d + 1] &= q64[2 * s + 1]; break }
      case 'orpd': case 'orps': { const s = source(a, 16), d = (b as {n: number}).n; q64[2 * d] |= q64[2 * s]; q64[2 * d + 1] |= q64[2 * s + 1]; break }
      case 'xorpd': case 'pxor': { const s = source(a, 16), d = (b as {n: number}).n; q64[2 * d] ^= q64[2 * s]; q64[2 * d + 1] ^= q64[2 * s + 1]; break }
      case 'unpcklpd': { const s = (a as {n: number}).n, d = (b as {n: number}).n; q64[2 * d + 1] = q64[2 * s]; break }
      case 'unpckhpd': { const s = (a as {n: number}).n, d = (b as {n: number}).n; const hi = q64[2 * s + 1]; q64[2 * d] = q64[2 * d + 1]; q64[2 * d + 1] = hi; break }
      case 'pshufd': {
        const imm = Number(immediate(a as {v: string})), s = (b as {n: number}).n, d = (c as {n: number}).n
        const lanes = [u32[4 * s], u32[4 * s + 1], u32[4 * s + 2], u32[4 * s + 3]]
        for (let i = 0; i < 4; i++) u32[4 * d + i] = lanes[(imm >> (2 * i)) & 3]
        break
      }
      case 'psllq': case 'psrlq': {
        const d = (b as {n: number}).n
        const count = a.k === 'i' ? Number(immediate(a)) : Number(q64[2 * (a as {n: number}).n] > 64n ? 64n : q64[2 * (a as {n: number}).n])
        for (const i of [2 * d, 2 * d + 1]) q64[i] = count > 63 ? 0n : op === 'psllq' ? BigInt.asUintN(64, q64[i] << BigInt(count)) : q64[i] >> BigInt(count)
        break
      }
      case 'psrld': { const count = Number(immediate(a as {v: string})), d = (b as {n: number}).n; for (let i = 4 * d; i < 4 * d + 4; i++) u32[i] = count > 31 ? 0 : u32[i] >>> count; break }
      case 'psrad': { const count = Math.min(31, Number(immediate(a as {v: string}))), d = (b as {n: number}).n; for (let i = 4 * d; i < 4 * d + 4; i++) i32[i] = i32[i] >> count; break }
      case 'paddd': { const s = source(a, 16), d = (b as {n: number}).n; for (let i = 0; i < 4; i++) i32[4 * d + i] = (i32[4 * d + i] + i32[4 * s + i]) | 0; break }
      case 'psubd': { const s = source(a, 16), d = (b as {n: number}).n; for (let i = 0; i < 4; i++) i32[4 * d + i] = (i32[4 * d + i] - i32[4 * s + i]) | 0; break }
      case 'paddq': { const s = source(a, 16), d = (b as {n: number}).n; for (const i of [0, 1]) q64[2 * d + i] = BigInt.asUintN(64, q64[2 * d + i] + q64[2 * s + i]); break }
      case 'pextrw': writeR((c as {n: number}).n, 32, BigInt(u16[8 * (b as {n: number}).n + (Number(immediate(a as {v: string})) & 7)])); break
      case 'pinsrw': u16[8 * (c as {n: number}).n + (Number(immediate(a as {v: string})) & 7)] = Number(integer(b, 32) & 0xffffn); break
      case 'cvtsi2sd': f64[2 * (b as {n: number}).n] = Number(BigInt.asIntN(32, integer(a, 32))); break
      case 'cvtsi2sdq': f64[2 * (b as {n: number}).n] = Number(BigInt.asIntN(64, integer(a, 64))); break
      case 'cvttsd2si': { const d = b as {n: number, s: number}; writeR(d.n, d.s, truncate(f64[2 * (a as {n: number}).n], d.s as 32 | 64)); break }
      case 'cvttpd2dq': {
        const s = (a as {n: number}).n, d = (b as {n: number}).n, lo = f64[2 * s], hi = f64[2 * s + 1]
        u32[4 * d] = Number(truncate(lo, 32)); u32[4 * d + 1] = Number(truncate(hi, 32)); u32[4 * d + 2] = 0; u32[4 * d + 3] = 0
        break
      }
      case 'cvtdq2pd': { const s = (a as {n: number}).n, d = (b as {n: number}).n, lo = i32[4 * s], hi = i32[4 * s + 1]; f64[2 * d] = lo; f64[2 * d + 1] = hi; break }
      case 'rcpps': { const s = (a as {n: number}).n, d = (b as {n: number}).n; for (let i = 0; i < 4; i++) f32[4 * d + i] = reciprocal(f32[4 * s + i]); break }
      default: throw Error('unsupported instruction ' + op)
    }
  }
}

function call(name: string, x: number, y = 0) {
  gpr.fill(0n)
  gpr[4] = BigInt(memory.length - 8)
  q64.fill(0n)
  f64[0] = x
  f64[2] = y
  cf = zf = sf = of = false
  return execute(programs[name] as unknown as Instruction[])
}

export const sin = (x: number) => call('sin', x)
export const cos = (x: number) => call('cos', x)
export const tan = (x: number) => call('tan', x)
export const exp = (x: number) => call('exp', x)
export const log = (x: number) => call('log', x)
export const log10 = (x: number) => call('log10', x)
// java.lang.Math.pow returns NaN for a NaN exponent and for a base of
// magnitude one with an infinite exponent, where the C library returns 1.
// HotSpot computes pow(x, 2) as x*x and, on Java 17 and later, a positive
// base to the power 0.5 as its square root.
export function pow(x: number, y: number) {
  if (y === 0) return 1
  if (Number.isNaN(y) || (Math.abs(x) === 1 && !Number.isFinite(y))) return NaN
  if (y === 2) return x * x
  if (y === 0.5 && x > 0) return Math.sqrt(x)
  return call('pow', x, y)
}
