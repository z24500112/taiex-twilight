import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isOutdated, outdated, sawVersion } from '../src/app-version.ts'

test('a page is outdated once the site starts with a file it does not have', () => {
 const own = ['index-A.js', 'editor-1.css', 'index-A.css', 'Heatmap-9.css']
 assert.equal(isOutdated('index-A.js editor-1.css index-A.css', own), false)
 assert.equal(isOutdated('index-B.js editor-1.css index-A.css', own), true)
 // A change of the looks alone is a new version too.
 assert.equal(isOutdated('index-A.js editor-1.css index-B.css', own), true)
 // An answer without a version, or a page that was not built, says nothing.
 for (const version of [null, undefined, '']) assert.equal(isOutdated(version, own), false)
 assert.equal(isOutdated('index-B.js', []), false)
 assert.equal(isOutdated('index-B.js', ['index-A.css']), false)
})

test('outside a page nothing is ever outdated', () => {
 sawVersion('index-B.js')
 assert.equal(outdated(), '')
})
