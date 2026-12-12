import { defineConfig, normalizePath } from 'vite'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import uni from '@dcloudio/vite-plugin-uni'

// uni-app places files outside UNI_INPUT_DIR in the shared vendor chunk.
// Resolve only the pure calculation modules as part of the opt-in subpackage.
function ledgerModules() {
  const source = resolve(process.cwd(), '../../src')
  const folder = normalizePath(resolve(process.cwd(), 'src/subledger/engine')) + '/'
  const modules = new Set(['core.mjs', 'assistant.mjs', 'agent.mjs', 'watch.mjs', 'memory.mjs'])
  return {
    name: 'ledger-subpackage',
    enforce: 'pre',
    resolveId(id, importer) {
      if (!importer) return
      const internal = importer.startsWith(folder)
      if (!internal && !importer.endsWith('/subledger/channel.mjs')) return
      const file = id.split('/').pop()
      if (modules.has(file) && id === (internal ? './' : '../../../../src/') + file) return folder + file
    },
    load(id) {
      if (!id.startsWith(folder) || !modules.has(id.slice(folder.length))) return
      const original = resolve(source, id.slice(folder.length))
      this.addWatchFile(original)
      return readFileSync(original, 'utf8')
    },
  }
}

export default defineConfig({
  plugins: [ledgerModules(), uni()],
  build: { target: 'es2022' },
})
