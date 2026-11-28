import { defineConfig } from 'vite';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, 'src');

// Multi-entry Manifest V3 build. HTML pages keep their relative location
// (popup/popup.html, ...) and the service worker is emitted with a stable
// name so manifest.json can reference it. manifest.json and icons live in
// /public and are copied verbatim.
export default defineConfig(({ mode }) => ({
  root,
  publicDir: resolve(__dirname, 'public'),
  base: '',
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: true,
    target: 'chrome116',
    sourcemap: mode === 'development' ? 'inline' : false,
    minify: mode !== 'development',
    modulePreload: false,
    rollupOptions: {
      input: {
        'service-worker': resolve(root, 'background/service-worker.ts'),
        popup: resolve(root, 'popup/popup.html'),
        options: resolve(root, 'options/options.html'),
        offscreen: resolve(root, 'offscreen/offscreen.html'),
        player: resolve(root, 'player/player.html'),
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === 'service-worker' ? 'service-worker.js' : 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
  worker: {
    format: 'es',
  },
}));
