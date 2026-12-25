import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createZipArchive } from '../scripts/package.mjs'
import {
  buildReleaseNotes,
  compareSemver,
  evaluateRelease,
  parseSemver,
  validateManifest,
  verifyPackageAsset
} from '../scripts/release.mjs'

const currentManifest = JSON.parse(readFileSync('shuttle/ghost.json', 'utf8'))

test('current shuttle/ghost.json satisfies release and githubRelease auto-update requirements', () => {
  const info = validateManifest(currentManifest)
  assert.equal(info.id, 'shuttle')
  assert.equal(info.githubRelease, 'qsoyq/cindy-shuttle-plugin')
  assert.ok(currentManifest.settingsHtml, 'githubRelease requires settingsHtml')
  assert.ok(parseSemver(info.version))
  assert.ok(info.releaseNotes.length > 0)

  assert.throws(
    () => validateManifest({ ...currentManifest, settingsHtml: undefined }),
    /githubRelease requires settingsHtml/
  )
})

test('semver parser and comparator enforce strict versions and prerelease precedence', () => {
  assert.equal(parseSemver('v0.1.0'), null)
  assert.equal(parseSemver('01.2.0'), null)
  assert.equal(parseSemver('0.1'), null)
  assert.equal(parseSemver('0.1.0+build.1'), null)
  assert.ok(parseSemver('0.1.0'))
  assert.ok(parseSemver('0.1.0-rc.1'))
  assert.equal(compareSemver('0.2.0', '0.1.0'), 1)
  assert.equal(compareSemver('0.1.0', '0.1.0'), 0)
  assert.equal(compareSemver('0.1.0', '0.2.0'), -1)
  assert.equal(compareSemver('0.1.0', '0.1.0-rc.1'), 1)
  assert.equal(compareSemver('0.1.0-rc.2', '0.1.0-rc.10'), -1)
})

test('evaluateRelease publishes only on strictly newer version with no existing tag or release', () => {
  const base = { ...currentManifest, version: '0.2.0' }
  const prev = { ...currentManifest, version: '0.1.0' }

  const bump = evaluateRelease({
    currentManifest: base,
    beforeManifest: prev,
    existingTags: ['v0.1.0'],
    existingReleaseTags: ['v0.1.0']
  })
  assert.equal(bump.shouldRelease, true)
  assert.equal(bump.tag, 'v0.2.0')
  assert.equal(bump.assetName, 'shuttle-0.2.0.cindy')
  assert.equal(bump.markLatest, true)

  assert.equal(evaluateRelease({
    currentManifest: base,
    beforeManifest: base,
    existingTags: ['v0.1.0'],
    existingReleaseTags: ['v0.1.0']
  }).reason, 'version_unchanged')

  assert.equal(evaluateRelease({
    currentManifest: prev,
    beforeManifest: base,
    existingTags: [],
    existingReleaseTags: []
  }).reason, 'version_not_increased')

  assert.equal(evaluateRelease({
    currentManifest: base,
    beforeManifest: prev,
    existingTags: ['v0.1.0', 'v0.2.0'],
    existingReleaseTags: ['v0.1.0']
  }).reason, 'tag_exists')
})

test('verifyPackageAsset checks zip integrity, embedded ghost.json parity, githubRelease repo, and sha256', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shuttle-release-test-'))
  try {
    const manifest020 = { ...currentManifest, version: '0.2.0' }
    writeFileSync(join(dir, 'ghost.json'), JSON.stringify(manifest020))
    const goodZip = join(dir, 'shuttle-0.2.0.cindy')
    createZipArchive(goodZip, ['ghost.json'], dir)

    const verified = verifyPackageAsset(goodZip, manifest020, { expectedRepo: 'qsoyq/cindy-shuttle-plugin' })
    assert.match(verified.sha256, /^[0-9a-f]{64}$/)
    assert.ok(verified.size > 0)

    assert.throws(
      () => verifyPackageAsset(goodZip, { ...currentManifest, version: '0.2.1' }),
      /Package manifest mismatch/
    )
    assert.throws(
      () => verifyPackageAsset(goodZip, manifest020, { expectedRepo: 'other/repo' }),
      /githubRelease repository mismatch/
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildReleaseNotes formats manifest notes, asset, sha256 and optional generated changelog', () => {
  const sha = 'b'.repeat(64)
  const notes = buildReleaseNotes({
    manifest: currentManifest,
    repo: 'qsoyq/cindy-shuttle-plugin',
    tag: `v${currentManifest.version}`,
    assetName: `shuttle-${currentManifest.version}.cindy`,
    sha256: sha,
    generatedNotes: "## What's Changed\n* Phase 1 & 2"
  })
  assert.match(notes, /### 更新内容/)
  assert.ok(notes.includes(currentManifest.releaseNotes))
  assert.ok(notes.includes(`shuttle-${currentManifest.version}.cindy`))
  assert.ok(notes.includes(`SHA-256 \`${sha}\``))
  assert.ok(notes.includes(`https://github.com/qsoyq/cindy-shuttle-plugin/blob/v${currentManifest.version}/README.md`))
})
