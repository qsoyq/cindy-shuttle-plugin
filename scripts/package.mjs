import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'

// Every file shipped in the .cindy package. Keep this allowlist explicit.
export const PLUGIN_DIR = 'shuttle'
const m = JSON.parse(readFileSync(`${PLUGIN_DIR}/ghost.json`, 'utf8'))
export const FILES = [
  'ghost.json',
  m.entry,
  m.node?.entry,
  m.icon,
  m.settingsHtml,
  m.panel?.html,
  'settings.js',
  'panel.js',
  'ui.js',
  'ui.css',
  ...(m.skill?.items || []).map(item => `${item.dir}/SKILL.md`),
  ...Object.values(m.locales || {}),
  ...Object.values(m.readme || {})
].filter(Boolean)

if (process.argv[1] && resolve(process.argv[1]) === resolve('scripts/package.mjs')) {
  for (const f of FILES) {
    if (!existsSync(`${PLUGIN_DIR}/${f}`)) throw Error(`Missing package file: ${PLUGIN_DIR}/${f}`)
  }
  mkdirSync('dist', { recursive: true })
  const out = resolve('dist', `${m.id}-${m.version}.cindy`)
  rmSync(out, { force: true })
  execFileSync('zip', ['-Xq', out, ...FILES], { cwd: PLUGIN_DIR })
  execFileSync('unzip', ['-tq', out])
  console.log(out)
}
