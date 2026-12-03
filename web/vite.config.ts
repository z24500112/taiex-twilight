import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { pineWorkerAssets } from './pine-worker-build'
import { pineSourceOffer } from './pine-source-offer'
import { pineVelaCompatibility } from './pine-vela-build'
import { pineVelaLegend } from './pine-vela-legend-build'
export default defineConfig({plugins:[react(),pineWorkerAssets(),pineSourceOffer(),pineVelaCompatibility(),pineVelaLegend()],server:{proxy:{'/api':'http://localhost:8080'}}})

