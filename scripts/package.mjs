import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { deflateRawSync } from 'node:zlib'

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

const CRC_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  CRC_TABLE[i] = c >>> 0
}

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function createZipPureNode(outPath, files, cwd) {
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const rel of files) {
    const nameStr = rel.replace(/\\/g, '/')
    const nameBuf = Buffer.from(nameStr, 'utf8')
    const raw = readFileSync(join(cwd, rel))
    const compressed = deflateRawSync(raw)
    const crc = crc32(raw)

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    local.writeUInt16LE(8, 8) // deflate
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)

    localParts.push(local, compressed)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)

    centralParts.push(central)
    offset += local.length + compressed.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  writeFileSync(outPath, Buffer.concat([...localParts, centralBuf, eocd]))
}

export function createZipArchive(outPath, files, cwd) {
  try {
    execFileSync('zip', ['-Xq', outPath, ...files], { cwd, stdio: 'pipe' })
    return
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  createZipPureNode(outPath, files, cwd)
}

export function verifyZipArchive(zipPath) {
  execFileSync('unzip', ['-tq', zipPath], { stdio: 'pipe' })
}

if (process.argv[1] && resolve(process.argv[1]) === resolve('scripts/package.mjs')) {
  for (const f of FILES) {
    if (!existsSync(`${PLUGIN_DIR}/${f}`)) throw Error(`Missing package file: ${PLUGIN_DIR}/${f}`)
  }
  mkdirSync('dist', { recursive: true })
  const out = resolve('dist', `${m.id}-${m.version}.cindy`)
  rmSync(out, { force: true })
  createZipArchive(out, FILES, PLUGIN_DIR)
  verifyZipArchive(out)
  console.log(out)
}
