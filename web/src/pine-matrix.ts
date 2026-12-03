import { EigenvalueDecomposition, SingularValueDecomposition } from 'ml-matrix'
import { symmetricEigen } from './pine-symmetric-eigen'

export function pineMatrixEigen(matrix: number[][]) {
  const size = matrix.length
  if (!size) return { values: [], vectors: [] }
  if (matrix.some(row => row.some(value => !Number.isFinite(value)))) {
    return { values: Array<number>(size).fill(NaN), vectors: matrix.map(row => row.map(() => NaN)) }
  }

  const tolerance = 5 * size * size * Number.EPSILON
  const symmetric = matrix.every((row, i) => row.every((value, j) => {
    if (j <= i) return true
    const other = matrix[j][i]
    return Math.abs(value - other) <= Math.max(Math.abs(value), Math.abs(other)) * tolerance
  }))
  if (symmetric) return symmetricEigen(matrix)

  // The real Schur decomposition preserves adjacent real and imaginary
  // columns for a complex pair, in its original decomposition order.
  const result = new EigenvalueDecomposition(matrix)
  return { values: result.realEigenvalues, vectors: result.eigenvectorMatrix.to2DArray() }
}

/**
 * TradingView's matrix.inv: LU elimination with partial pivoting (the largest
 * magnitude in the column, the first on a tie), as for the matching
 * determinant, then forward substitution and back substitution subtracting
 * from the last column down. The native matrix probe agrees on every 2330
 * daily bar from 2021. Returns undefined for a singular matrix.
 */
export function pineMatrixInverse(matrix: number[][]): number[][] | undefined {
  const size = matrix.length
  const upper = matrix.map(row => [...row])
  const lower: number[][] = matrix.map((_, i) => matrix.map((_, j) => i === j ? 1 : 0))
  const order = matrix.map((_, i) => i)
  for (let column = 0; column < size; column++) {
    let pivot = column
    for (let row = column + 1; row < size; row++)
      if (Math.abs(upper[row][column]) > Math.abs(upper[pivot][column])) pivot = row
    if (upper[pivot][column] === 0) return
    if (pivot !== column) {
      ;[upper[column], upper[pivot]] = [upper[pivot], upper[column]]
      ;[order[column], order[pivot]] = [order[pivot], order[column]]
      for (let k = 0; k < column; k++) [lower[column][k], lower[pivot][k]] = [lower[pivot][k], lower[column][k]]
    }
    for (let row = column + 1; row < size; row++) {
      const factor = upper[row][column] / upper[column][column]
      lower[row][column] = factor
      for (let k = column; k < size; k++) upper[row][k] -= factor * upper[column][k]
    }
  }
  const inverse = matrix.map(() => Array<number>(size).fill(0))
  for (let target = 0; target < size; target++) {
    const value = Array<number>(size)
    for (let row = 0; row < size; row++) {
      let sum = order[row] === target ? 1 : 0
      for (let k = 0; k < row; k++) sum -= lower[row][k] * value[k]
      value[row] = sum
    }
    for (let row = size - 1; row >= 0; row--) {
      let sum = value[row]
      for (let k = size - 1; k > row; k--) sum -= upper[row][k] * value[k]
      value[row] = sum / upper[row][row]
    }
    for (let row = 0; row < size; row++) inverse[row][target] = value[row]
  }
  return inverse
}

export function pineMatrixPseudoInverse(matrix: number[][]) {
  const columns = matrix[0]?.length ?? 0
  if (!columns) return []
  if (matrix.some(row => row.some(value => !Number.isFinite(value)))) {
    return Array.from({ length: columns }, () => Array<number>(matrix.length).fill(NaN))
  }
  // A square invertible matrix has the same pseudo-inverse as matrix.inv
  // (the native probe agrees bar by bar).
  if (matrix.length === columns) {
    const inverse = pineMatrixInverse(matrix)
    if (inverse?.every(row => row.every(Number.isFinite))) return inverse
  }
  // Solve in the original matrix's singular directions. This preserves
  // rectangular shapes and omits zero singular values of dependent rows.
  return new SingularValueDecomposition(matrix, { autoTranspose: true }).inverse().to2DArray()
}
