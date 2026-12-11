import { build } from 'tsdown'

await build({
  entry: ['src/client.tsx'],
  outDir: 'lib',
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  sourcemap: true,
  clean: false,
  dts: false,
  deps: { neverBundle: ['react', 'react/jsx-runtime'] },
  outputOptions: {
    entryFileNames: 'client.js',
    banner: 'window.__ModuleLoader__.load({ id: "dsh-compact-enhanced", factory: (require) => {',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
    footer: 'return module.exports; } });',
  },
})
