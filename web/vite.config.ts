import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { pineWorkerAssets } from './pine-worker-build'
import { pineSourceOffer } from './pine-source-offer'
import { pineVelaCompatibility } from './pine-vela-build'
import { pineVelaLegend } from './pine-vela-legend-build'
import { pineVelaReplay } from './pine-vela-replay-build'
import { pineVelaLoad } from './pine-vela-load-build'
import { pineVelaPanels } from './pine-vela-panels-build'
import { pineVelaCandles } from './pine-vela-candles-build'
import { pineVelaTables } from './pine-vela-tables-build'

const api = 'http://localhost:8080'

// The Pine workspace's own chunk is the chart renderer that the compatibility
// reports bind (PineWorkspace-*.js, exactly one). The code editor and its
// styles, shared with the Pine script notifications, get a chunk of their own.
const sharedPineEditor = /[\\/]src[\\/]components[\\/](?:PineCodeEditor\.tsx|PineWorkspace\.css)$/

export default defineConfig({build:{rollupOptions:{output:{manualChunks:id=>sharedPineEditor.test(id)?'pine-code-editor':undefined}}},
  plugins:[react(),pineWorkerAssets(),pineSourceOffer(),pineVelaCompatibility(),pineVelaReplay(),pineVelaLoad(),pineVelaPanels(),pineVelaCandles(),pineVelaTables(),pineVelaLegend()],server:{proxy:{'/api':{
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
