// Usage: node scripts/pine-capture-receiver.mjs [port] [directory]
// Receives the native TradingView captures that a browser session posts from
// the chart page, and writes each one to the directory (tmp/pine-captures by
// default) under the name given in the query string. It listens on the
// loopback interface only and answers the browser's CORS and private network
// preflight for the TradingView origin and the local site.
import {createServer} from 'node:http'
import {createHash} from 'node:crypto'
import {mkdirSync, writeFileSync} from 'node:fs'
import {dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const port = Number(process.argv[2] ?? 47321)
const directory = resolve(root, process.argv[3] ?? 'tmp/pine-captures')
mkdirSync(directory, {recursive: true})
// TradingView chart pages, and the local site for snapshots of its own API.
const allowed = /^(https:\/\/([a-z]+\.)?tradingview\.com|http:\/\/localhost:8080)$/

createServer((req, res) => {
  const origin = req.headers.origin ?? ''
  if (allowed.test(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    res.setHeader('Access-Control-Allow-Private-Network', 'true')
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }
  const url = new URL(req.url, 'http://127.0.0.1')
  const name = url.searchParams.get('name') ?? ''
  if (req.method !== 'POST' || url.pathname !== '/capture' || !/^[\w.-]+$/.test(name) || !allowed.test(origin)) {
    res.writeHead(400); res.end('bad request'); return
  }
  const chunks = []
  req.on('data', chunk => chunks.push(chunk))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    try { JSON.parse(body.toString('utf8')) } catch { res.writeHead(422); res.end('not JSON'); return }
    writeFileSync(resolve(directory, name), body)
    const sha256 = createHash('sha256').update(body).digest('hex')
    process.stdout.write(`${new Date().toISOString()}\t${name}\t${body.length}\t${sha256}\n`)
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({name, bytes: body.length, sha256}))
  })
}).listen(port, '127.0.0.1', () => process.stdout.write(`listening on 127.0.0.1:${port}, writing to ${directory}\n`))
