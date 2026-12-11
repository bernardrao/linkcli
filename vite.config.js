import { createRequire } from 'node:module'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { getConnectableHost, normalizeLoopbackHost } from './shared/networkHosts.js'
import { legacySafariRegex } from './scripts/vite/legacy-safari-regex.js'

// The client shows the installed package version so it can be compared against the
// version the server process is actually running. Reading package.json here and
// injecting it keeps the frontend free of imports that reach outside src/.
const pkg = createRequire(import.meta.url)('./package.json')

export default defineConfig(({ command, mode }) => {
  // Load env file based on `mode` in the current working directory.
  const env = loadEnv(mode, process.cwd(), '')

  const configuredHost = env.HOST || '0.0.0.0'
  // if the host is not a loopback address, it should be used directly. 
  // This allows the vite server to EXPOSE all interfaces when the host 
  // is set to '0.0.0.0' or '::', while still using 'localhost' for browser 
  // URLs and proxy targets.
  const host = normalizeLoopbackHost(configuredHost)
  
  const proxyHost = getConnectableHost(configuredHost)
  // TODO: Remove support for legacy PORT variables in all locations in a future major release, leaving only SERVER_PORT.
  const serverPort = env.SERVER_PORT || env.PORT || 3001
  // Same rule as readBasePath() on the server: unset -> /linkcli, '' or '/' -> root.
  const basePath = env.BASE_PATH === undefined
    ? '/linkcli'
    : env.BASE_PATH.split('/').filter(Boolean).map((segment) => `/${segment}`).join('')

  return {
    // The build uses relative asset URLs so one bundle works under any BASE_PATH:
    // the server injects <base href> into index.html. The dev server has no such
    // page, so it serves from the absolute base path itself.
    base: command === 'build' ? './' : `${basePath}/`,
    plugins: [react(), legacySafariRegex()],
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version)
    },
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url))
      }
    },
    server: {
      host,
      port: parseInt(env.VITE_PORT) || 5173,
      proxy: {
        [`${basePath}/api`]: `http://${proxyHost}:${serverPort}`,
        [`${basePath}/health`]: `http://${proxyHost}:${serverPort}`,
        [`${basePath}/ws`]: {
          target: `ws://${proxyHost}:${serverPort}`,
          ws: true
        },
        [`${basePath}/shell`]: {
          target: `ws://${proxyHost}:${serverPort}`,
          ws: true
        },
        [`${basePath}/plugin-ws`]: {
          target: `ws://${proxyHost}:${serverPort}`,
          ws: true
        }
      }
    },
    build: {
      outDir: 'dist',
      chunkSizeWarningLimit: 1000,
      rollupOptions: {
        output: {
          manualChunks: {
            'vendor-react': ['react', 'react-dom', 'react-router-dom'],
            'vendor-codemirror': [
              '@uiw/react-codemirror',
              '@codemirror/lang-css',
              '@codemirror/lang-html',
              '@codemirror/lang-javascript',
              '@codemirror/lang-json',
              '@codemirror/lang-markdown',
              '@codemirror/lang-python',
              '@codemirror/theme-one-dark'
            ],
            'vendor-xterm': ['@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-clipboard', '@xterm/addon-webgl']
          }
        }
      }
    }
  }
})
