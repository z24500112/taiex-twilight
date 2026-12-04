import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { pineWorkerAssets } from './pine-worker-build'
import { pineSourceOffer } from './pine-source-offer'
import { pineVelaCompatibility } from './pine-vela-build'
import { pineVelaLegend } from './pine-vela-legend-build'

const api = 'http://localhost:8080'

export default defineConfig({plugins:[react(),pineWorkerAssets(),pineSourceOffer(),pineVelaCompatibility(),pineVelaLegend()],server:{proxy:{'/api':{
  target: api, changeOrigin: true,
  // The API accepts writes only from its own origin ("請求來源不符"). The dev
  // server stands in for it: a request from the dev server's own pages
  // carries the API's origin, and any other Origin passes unchanged and is
  // still refused.
  configure: proxy => proxy.on('proxyReq', (outgoing, incoming) => {
    const origin = incoming.headers.origin
    if (origin && origin === 'http://' + incoming.headers.host) outgoing.setHeader('origin', api)
  }),
}}}})
