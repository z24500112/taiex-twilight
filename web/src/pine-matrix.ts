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

export function pineMatrixPseudoInverse(matrix: number[][]) {
  const columns = matrix[0]?.length ?? 0
  if (!columns) return []
  if (matrix.some(row => row.some(value => !Number.isFinite(value)))) {
    return Array.from({ length: columns }, () => Array<number>(matrix.length).fill(NaN))
  }
  // Solve in the original matrix's singular directions. This preserves
  // rectangular shapes and omits zero singular values of dependent rows.
  return new SingularValueDecomposition(matrix, { autoTranspose: true }).inverse().to2DArray()
}
