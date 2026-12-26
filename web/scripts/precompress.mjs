// node precompress.mjs <folder>: a brotli and a gzip copy beside every large
// file of a build that shrinks by it. The server sends them as they are
// (internal/httpapi/server.go, servePacked).
import {readdirSync,readFileSync,statSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {brotliCompressSync,constants,gzipSync} from 'node:zlib'

const [folder] = process.argv.slice(2)
if (!folder) throw Error('usage: node precompress.mjs <folder>')
let files = 0, before = 0, after = 0
for (const name of readdirSync(folder,{recursive:true})) {
  const path = join(folder,String(name))
  if (!/\.(?:js|css|html|svg|json|txt|csv|wasm)$/.test(path) || !statSync(path).isFile()) continue
  const bytes = readFileSync(path)
  if (bytes.length < 4096) continue
  const br = brotliCompressSync(bytes,{params:{[constants.BROTLI_PARAM_QUALITY]:11,[constants.BROTLI_PARAM_SIZE_HINT]:bytes.length}})
  const gz = gzipSync(bytes,{level:9})
  if (br.length < bytes.length*0.9) writeFileSync(path+'.br',br)
  if (gz.length < bytes.length*0.9) writeFileSync(path+'.gz',gz)
  files++; before += bytes.length; after += Math.min(br.length,bytes.length)
}
console.log(`${files} files, ${(before/1e6).toFixed(1)} MB, ${(after/1e6).toFixed(1)} MB with brotli`)
