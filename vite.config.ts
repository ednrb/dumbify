import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import { crx } from '@crxjs/vite-plugin'
import manifest from './src/manifest.ts'

// Chrome injects a manifest-declared content script before any of our own code runs, so
// main.css hid YouTube whether or not the extension was switched on - the "off" path
// could only reveal the page again after an async storage read, which showed as a blank
// frame. Registering the script from the service worker instead means "off" injects
// nothing at all.
//
// crxjs still needs the manifest entry to know what to build and how to hash it, so the
// entry is lifted out of the built manifest here and handed to the worker as data.
// Build only: `vite dev` relies on the static declaration for content-script HMR.
// chrome.scripting speaks camelCase where the manifest speaks snake_case, and it
// rejects the whole call on an unknown property rather than ignoring it - passing
// `run_at` straight through threw, so nothing was ever injected. Translate here, at
// build time, so the worker registers exactly what it is given.
const toRegistration = (script: Record<string, unknown>) => Object.fromEntries(
  Object.entries(script).map(([key, value]) => [key.replace(/_(\w)/g, (_, c) => c.toUpperCase()), value]))

function deferContentScripts(): Plugin {
  return {
    name: 'dumbify-defer-content-scripts',
    apply: 'build',
    enforce: 'post',
    // crxjs writes manifest.json itself, after generateBundle - it is not in the bundle
    // to rewrite there, so this edits the file it left behind.
    writeBundle({ dir }) {
      const manifestPath = resolve(dir!, 'manifest.json')
      const { content_scripts: scripts, ...manifest } = JSON.parse(readFileSync(manifestPath, 'utf8'))
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
      writeFileSync(
        resolve(dir!, 'content-scripts.json'),
        JSON.stringify(scripts.map(toRegistration), null, 2)
      )
    },
  }
}

// `--mode firefox` and `--mode edge` build into their own folders, so they never overwrite dist/.
export default defineConfig(({ mode }) => {
  const firefox = mode === 'firefox'
  return {
    plugins: [crx({ manifest, browser: firefox ? 'firefox' : 'chrome' }), deferContentScripts()],
    publicDir: 'src/public',
    build: {
      outDir: firefox ? 'dist-firefox' : mode === 'edge' ? 'dist-edge' : 'dist',
      rollupOptions: {
        // The settings page's live preview is a page of its own, loaded in a frame, so
        // nothing in the manifest points at it for crxjs to find.
        input: { preview: 'src/preview/index.html' },
      },
    },
  }
})
