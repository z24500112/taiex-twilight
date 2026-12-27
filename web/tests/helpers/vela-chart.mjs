import {readdirSync, readFileSync} from 'node:fs'

// The chart component as the build changes it (pine-vela-*-build.ts), without a page.
const dist = new URL('../../node_modules/@luxalgo/vela/dist/', import.meta.url)
const file = readdirSync(dist).find(name => /^chunk-.*\.js$/.test(name) && readFileSync(new URL(name, dist), 'utf8').includes('  reexecuteIndicators() {'))

/** A class with these methods of the component alone, by their names (with the arguments
 *  where several classes have one). */
export function velaMethods(plugins, names) {
  const code = plugins.reduce((code, plugin) => {
    const built = plugin.transform(code, '/node_modules/@luxalgo/vela/dist/' + file)
    return typeof built === 'string' ? built : built?.code ?? code
  }, readFileSync(new URL(file, dist), 'utf8'))
  const method = name => {
    const start = name.includes('(') ? code.indexOf(`  ${name} {\n`) : code.search(new RegExp('^  (async )?' + name + '\\(.*\\) \\{$', 'm'))
    if (start < 0) throw Error('no method ' + name)
    return code.slice(start, code.indexOf('\n  }\n', start) + 5)
  }
  const constant = name => code.match(new RegExp('^var ' + name + ' = .*;$', 'm'))?.[0] ?? ''
  return Function(`${['SINGLE_LOAD_BARS', 'CHUNK_BARS', 'PREVIEW_BARS', 'FIRST_PAINT_BARS'].map(constant).join('\n')}
    const isDataUnavailableError = () => false, nativeIndicatorEntry = () => true, normalizeBars = bars => bars, clockCorrection = {observeCandle() {}};
    return class {\n${names.map(method).join('')}}`)()
}
