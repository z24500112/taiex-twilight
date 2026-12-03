// SPDX-License-Identifier: Apache-2.0
// Adapted for dense JavaScript arrays from Apache Commons Math 3.6.1,
// TriDiagonalTransformer and EigenDecomposition (symmetric path).
// Copyright 2001-2016 The Apache Software Foundation.

const epsilon = Number.EPSILON / 2

function tridiagonal(matrix: number[][]) {
  const size = matrix.length
  const householder = matrix.map(row => row.slice())
  const values = Array<number>(size).fill(0)
  const offDiagonal = Array<number>(size).fill(0)
  const projected = Array<number>(size).fill(0)
  for (let k = 0; k < size - 1; k++) {
    const axis = householder[k]
    values[k] = axis[k]
    let square = 0
    for (let j = k + 1; j < size; j++) square += axis[j] * axis[j]
    const edge = (axis[k + 1] > 0 ? -1 : 1) * Math.sqrt(square)
    offDiagonal[k] = edge
    if (edge === 0) continue

    // Update only the upper triangle with the symmetric rank-two update.
    axis[k + 1] -= edge
    const coefficient = -1 / (edge * axis[k + 1])
    projected.fill(0, k + 1)
    for (let i = k + 1; i < size; i++) {
      const row = householder[i]
      let dot = row[i] * axis[i]
      for (let j = i + 1; j < size; j++) {
        dot += row[j] * axis[j]
        projected[j] += row[j] * axis[i]
      }
      projected[i] = coefficient * (projected[i] + dot)
    }
    let correction = 0
    for (let i = k + 1; i < size; i++) correction += projected[i] * axis[i]
    correction *= coefficient / 2
    for (let i = k + 1; i < size; i++) projected[i] -= correction * axis[i]
    for (let i = k + 1; i < size; i++) {
      for (let j = i; j < size; j++) householder[i][j] -= axis[i] * projected[j] + projected[i] * axis[j]
    }
  }
  values[size - 1] = householder[size - 1][size - 1]

  // Reconstruct the transposed Householder basis in reverse reflector order.
  const basis = Array.from({ length: size }, () => Array<number>(size).fill(0))
  for (let k = size - 1; k >= 1; k--) {
    const axis = householder[k - 1]
    basis[k][k] = 1
    if (axis[k] === 0) continue
    const edge = offDiagonal[k - 1]
    const inverse = 1 / (edge * axis[k])
    const factor = 1 / edge
    basis[k][k] = 1 + factor * axis[k]
    for (let i = k + 1; i < size; i++) basis[k][i] = factor * axis[i]
    for (let row = k + 1; row < size; row++) {
      let dot = 0
      for (let i = k + 1; i < size; i++) dot += basis[row][i] * axis[i]
      dot *= inverse
      basis[row][k] = dot * axis[k]
      for (let i = k + 1; i < size; i++) basis[row][i] += dot * axis[i]
    }
  }
  basis[0][0] = 1
  return { values, offDiagonal, vectors: basis.map((_, i) => basis.map(row => row[i])) }
}

export function symmetricEigen(matrix: number[][]) {
  const { values, offDiagonal, vectors } = tridiagonal(matrix)
  const size = values.length
  const noise = epsilon * Math.max(...values.map(Math.abs), ...offDiagonal.map(Math.abs))
  for (let i = 0; i < size; i++) {
    if (Math.abs(values[i]) <= noise) values[i] = 0
    if (Math.abs(offDiagonal[i]) <= noise) offDiagonal[i] = 0
  }

  // Implicit QL iteration. Keep the direction of the accumulated Givens
  // rotations, since flipping a valid eigenvector changes Pine's output.
  for (let first = 0; first < size; first++) {
    for (let iterations = 0; ; iterations++) {
      let last = first
      while (last < size - 1) {
        const magnitude = Math.abs(values[last]) + Math.abs(values[last + 1])
        if (magnitude + Math.abs(offDiagonal[last]) === magnitude) break
        last++
      }
      if (last === first) break
      if (iterations === 30) throw Error('matrix eigenvalue decomposition did not converge.')

      const edge = offDiagonal[first]
      let shift = (values[first + 1] - values[first]) / (2 * edge)
      let rotation = Math.sqrt(1 + shift * shift)
      shift = values[last] - values[first] + edge / (shift < 0 ? shift - rotation : shift + rotation)
      let previous = 0, sin = 1, cos = 1
      let index = last - 1
      for (; index >= first; index--) {
        const component = sin * offDiagonal[index]
        const edgeCos = cos * offDiagonal[index]
        if (Math.abs(component) >= Math.abs(shift)) {
          cos = shift / component
          rotation = Math.sqrt(cos * cos + 1)
          offDiagonal[index + 1] = component * rotation
          sin = 1 / rotation
          cos *= sin
        } else {
          sin = component / shift
          rotation = Math.sqrt(sin * sin + 1)
          offDiagonal[index + 1] = shift * rotation
          cos = 1 / rotation
          sin *= cos
        }
        if (offDiagonal[index + 1] === 0) {
          values[index + 1] -= previous
          offDiagonal[last] = 0
          break
        }
        shift = values[index + 1] - previous
        rotation = (values[index] - shift) * sin + 2 * cos * edgeCos
        previous = sin * rotation
        values[index + 1] = shift + previous
        shift = cos * rotation - edgeCos
        for (const row of vectors) {
          const next = row[index + 1]
          row[index + 1] = sin * row[index] + cos * next
          row[index] = cos * row[index] - sin * next
        }
      }
      if (rotation === 0 && index >= first) continue
      values[first] -= previous
      offDiagonal[first] = shift
      offDiagonal[last] = 0
    }
  }
  for (let i = 0; i < size; i++) {
    let largest = i
    for (let j = i + 1; j < size; j++) if (values[j] > values[largest]) largest = j
    if (i === largest) continue
    ;[values[i], values[largest]] = [values[largest], values[i]]
    for (const row of vectors) [row[i], row[largest]] = [row[largest], row[i]]
  }
  const zero = epsilon * Math.max(...values.map(Math.abs))
  return { values: values.map(value => Math.abs(value) < zero ? 0 : value), vectors }
}
