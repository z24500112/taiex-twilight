import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import * as libm from '../src/pine-libm.ts'

// testdata/pine-java-math-oracle.json.gz holds java.lang.Math and StrictMath
// results for random, wide-range and special arguments. TradingView computes
// Pine math functions with java.lang.Math, so the site must return the same bits.
const oracle = JSON.parse(gunzipSync(readFileSync(new URL('../../testdata/pine-java-math-oracle.json.gz', import.meta.url))))
const bits = hex => { const view = new DataView(new ArrayBuffer(8)); view.setBigUint64(0, BigInt('0x' + hex)); return view.getFloat64(0) }

test('the Pine math functions return the bits of java.lang.Math for every recorded argument', () => {
  const mismatches = {}
  let checked = 0
  for (const line of oracle.lines) {
    const [call, result] = line.split(' = ')
    const [name, a, b] = call.split(' ')
    const fn = libm[name.replace(/^M/, '')]
    assert.ok(fn, name)
    const got = name === 'pow' ? fn(bits(a), bits(b)) : fn(bits(a)), want = bits(result)
    checked++
    if (!(Object.is(got, want) || (Number.isNaN(got) && Number.isNaN(want)))) (mismatches[name] ??= []).push(call)
  }
  assert.ok(checked > 70000)
  assert.deepEqual(mismatches, {})
})
