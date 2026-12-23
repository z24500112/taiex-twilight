// SPDX-License-Identifier: AGPL-3.0-only
//
// The JavaScript engine as the notification service runs it: the bundle with
// the changes of web/src/pine-server-runtime.ts (values nobody reads back keep
// no history; DESIGN.md §1.14, DESIGN-M3.md §M6). The comparisons with
// request.* use this one.
//
//   const {serverRuntimePath} = require('./server-runtime.cjs')
//   const runtime = await serverRuntimePath()       // of web/dist/pine-runtime.js
//
// The changed bundle is written once per bundle and rules, to the system's
// temporary folder (or PINE_RS_TMP).
'use strict'
const {createHash} = require('node:crypto')
const {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} = require('node:fs')
const {stripTypeScriptTypes} = require('node:module')
const os = require('node:os')
const path = require('node:path')

const root = path.resolve(__dirname, '..', '..')
const plainRuntime = path.join(root, 'web', 'dist', 'pine-runtime.js')

async function serverRuntimePath(runtime = plainRuntime) {
  process.removeAllListeners('warning')
  const code = readFileSync(runtime, 'utf8')
  const rules = readFileSync(path.join(root, 'web', 'src', 'pine-server-runtime.ts'), 'utf8')
  const hash = createHash('sha256').update(code).update(rules).digest('hex').slice(0, 16)
  const folder = path.join(process.env.PINE_RS_TMP ?? os.tmpdir(), 'pine-rs-tools')
  const file = path.join(folder, `pine-runtime-server-${hash}.js`)
  if (existsSync(file)) return file
  const {serverRuntime} = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(rules)).toString('base64'))
  const made = serverRuntime(code)
  if (!made.optimized) throw Error('pine-server-runtime.ts 套用失敗：' + made.problem)
  mkdirSync(folder, {recursive: true})
  const partial = `${file}.${process.pid}`
  writeFileSync(partial, made.code)
  renameSync(partial, file)
  return file
}

/** `--runtime plain|server|<file>` of the comparison tools. */
async function runtimeOption(value) {
  if (value === undefined || value === 'plain') return plainRuntime
  return value === 'server' ? serverRuntimePath() : path.resolve(value)
}

module.exports = {serverRuntimePath, runtimeOption, plainRuntime}
