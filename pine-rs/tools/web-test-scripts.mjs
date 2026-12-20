// SPDX-License-Identifier: AGPL-3.0-only
//
// The Pine scripts written out literally in web/tests/*.test.mjs: string
// and template literals starting with `//@version`, `+` chains of such
// literals and `[...].join('\n')` arrays of them. Scripts assembled at run
// time from variables are skipped. Used by parse-compare.mjs --web-tests.

import {readdirSync, readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {join} from 'node:path'

export function webTestScripts(root) {
  const require = createRequire(join(root, 'web/package.json'))
  const acorn = require('acorn')
  const walk = require('acorn-walk')
  const scripts = new Set()

  // The text of a node made only of string literals, or undefined.
  const text = node => {
    if (node.type === 'Literal' && typeof node.value === 'string') return node.value
    if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked
    if (node.type === 'BinaryExpression' && node.operator === '+') {
      const left = text(node.left), right = text(node.right)
      return left !== undefined && right !== undefined ? left + right : undefined
    }
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && node.callee.property.name === 'join' &&
        node.callee.object.type === 'ArrayExpression' && node.arguments.length === 1) {
      const separator = text(node.arguments[0])
      const parts = node.callee.object.elements.map(e => e && text(e))
      return separator !== undefined && parts.every(p => p !== undefined) ? parts.join(separator) : undefined
    }
    return undefined
  }

  const dir = join(root, 'web/tests')
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.mjs')) continue
    let ast
    try {
      ast = acorn.parse(readFileSync(join(dir, name), 'utf8'), {ecmaVersion: 'latest', sourceType: 'module'})
    } catch {
      continue
    }
    const visit = node => {
      const value = text(node)
      if (value !== undefined && /^\s*\/\/@version/.test(value)) scripts.add(value)
    }
    walk.full(ast, visit)
  }
  return [...scripts]
}
