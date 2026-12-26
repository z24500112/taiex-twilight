// SPDX-License-Identifier: AGPL-3.0-only
//
// Builds the engine for the browser (pine-wasm, DESIGN.md §2.13) and says how large it is.
//
//   node pine-rs/tools/build-wasm.mjs [<output.wasm>] [-j <threads>]
//
// Needs the target of the toolchain, `rustup target add wasm32-unknown-unknown`, and
// nothing else. The profile `wasm` of Cargo.toml has the settings.
import {spawnSync} from 'node:child_process'
import {copyFileSync, readFileSync} from 'node:fs'
import path from 'node:path'
import {brotliCompressSync, constants, gzipSync} from 'node:zlib'

const args = process.argv.slice(2), j = args.indexOf('-j'), threads = j < 0 ? [] : args.splice(j, 2)
const root = path.resolve(import.meta.dirname, '..'), target = 'wasm32-unknown-unknown'
// Data that has its address taken lies on a stack of the module's own; the calls
// themselves are on the browser's.
const env = {...process.env, RUSTFLAGS: '-C link-arg=-zstack-size=16777216'}
const {status} = spawnSync('cargo', ['build', '--offline', '--target', target, '--profile', 'wasm', '-p', 'pine-wasm', ...threads], {cwd: root, env, stdio: 'inherit'})
if (status) process.exit(status)
const built = path.join(root, 'target', target, 'wasm', 'pine_wasm.wasm'), out = args[0] ? path.resolve(args[0]) : built
if (out !== built) copyFileSync(built, out)
const bytes = readFileSync(out), mb = n => (n / 1e6).toFixed(2) + ' MB'
const brotli = brotliCompressSync(bytes, {params: {[constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length}})
console.log(`${out}\n${mb(bytes.length)}，gzip ${mb(gzipSync(bytes, {level: 9}).length)}，brotli ${mb(brotli.length)}`)
