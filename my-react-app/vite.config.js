import { researchAssets } from './researchAssets.js'
import { defineConfig } from 'vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'

// https://vite.dev/config/
export default defineConfig({
  publicDir: false,
  server: { fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.local/**'] } },
  plugins: [
    {
      name: 'local-research',
      apply: (_, env) => env.mode === 'research',
      configureServer: researchAssets,
      configurePreviewServer: researchAssets,
    },
    react(),
    babel({ presets: [reactCompilerPreset()] }),
  ],
})
