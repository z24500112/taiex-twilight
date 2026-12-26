// SPDX-License-Identifier: AGPL-3.0-only
//
// `x = na` without a type ends a script (CE10097). The generators write it all
// the same; here nine scripts of ten get the type, the tenth keeps it.
/** @param {string} text @param {number} index */
export function typedNa(text, index) {
  if (index % 10 === 9) return text
  return text.replace(/^( *)(var |varip )?(\w+) = na$/gm, (_, indent, mode, name) =>
    `${indent}${mode ?? ''}${name.startsWith('arr') ? 'array<float>' : 'float'} ${name} = na`)
}
