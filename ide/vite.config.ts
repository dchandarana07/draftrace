import { defineConfig, type Plugin } from 'vite'

/**
 * The library ships CSS that it injects itself; Vite must hand it over as a string
 * instead of extracting it. (Recipe from the @codingame/monaco-vscode-api README.)
 */
const vscodeCssAsString: Plugin = {
  name: 'load-vscode-css-as-string',
  enforce: 'pre',
  async resolveId(source, importer, options) {
    const resolved = await this.resolve(source, importer, options)
    if (resolved && /node_modules\/(@codingame\/monaco-vscode|vscode|monaco-editor).*\.css$/.test(resolved.id)) {
      return { ...resolved, id: resolved.id + '?inline' }
    }
    return undefined
  },
}

export default defineConfig({
  // Served by the main app under /ide/ as a standalone page.
  base: '/ide/',
  build: { target: 'esnext', chunkSizeWarningLimit: 20_000, assetsInlineLimit: 0 },
  worker: { format: 'es' },
  plugins: [vscodeCssAsString],
  esbuild: { minifySyntax: false },
})
