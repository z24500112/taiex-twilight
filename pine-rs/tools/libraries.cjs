// SPDX-License-Identifier: AGPL-3.0-only
//
// Pine libraries for the tools (M6). A script and the libraries it imports are
// one text here: behind the script comes, for each library, the line
//
//   //=== library <user>/<name>/<version>
//
// and its source. engine-oracle.cjs sends the engines the script alone and
// answers their `library` reads (`[user, name, version]`) from the rest, then
// from the libraries the site brings along (internal/httpapi/pine_scripts.go)
// and the ones testdata/ has, else with the site's 404. A library whose source
// is the one line `//=== null` is answered with null.
'use strict'
const {readFileSync} = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..', '..')
const MARK = /^\/\/=== library (\S+)[ \t]*$/m
const MISSING = {error: '找不到腳本或指定的函式庫版本', status: 404}

const files = {
  'TradingView/ZigZag/9': 'internal/httpapi/pine_libraries/ZigZag-9.pine',
  'TradingView/RelativeValue/3': 'internal/httpapi/pine_libraries/RelativeValue-3-compat.pine',
  'TradingView/RelativeValue/4': 'internal/httpapi/pine_libraries/RelativeValue-4.pine',
  'TradingView/ta/14': 'internal/httpapi/pine_libraries/ta-14.pine',
  'SiteUser/StockProbeLib/1': 'testdata/pine-tv-taiwan-v6-library-20261206-StockProbeLib-1.pine',
  'SiteUser/StockProbeLib/2': 'testdata/pine-tv-taiwan-v6-library-20261206-StockProbeLib-2.pine',
}
const known = new Map()
function bundled(name) {
  if (!Object.hasOwn(files, name)) return undefined
  if (!known.has(name)) known.set(name, readFileSync(path.join(root, files[name]), 'utf8'))
  return known.get(name)
}

/** The script alone and its libraries by path. */
function splitLibraries(text) {
  const parts = text.split(MARK), libraries = new Map()
  for (let i = 1; i < parts.length; i += 2) libraries.set(parts[i], parts[i + 1].replace(/^\n/, ''))
  return {source: parts[0], libraries}
}

/** One text of a script and its libraries (`{path: source}`). */
const joinLibraries = (source, libraries) =>
  [source.replace(/\n*$/, '\n'), ...Object.entries(libraries).map(([name, text]) => `//=== library ${name}\n${text}`)].join('')

/** The answer to a `library` read. */
function answerLibrary(libraries, [user, name, version]) {
  const at = `${user}/${name}/${version}`, source = libraries.get(at) ?? bundled(at)
  if (source === undefined) return MISSING
  return {value: source.trim() === '//=== null' ? null : source}
}

module.exports = {splitLibraries, joinLibraries, answerLibrary}
