#!/usr/bin/env node
// Verifies the packaged Windows build actually contains the internal origin and
// points electron-updater at the fork release feed.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

function usage() {
  return `Usage:
  node scripts/internal/verify-packaged-build.mjs --origin <https-origin> --version <x.y.z> [options]

Options:
  --dist <path>          electron-builder output directory (default: dist)
  --origin <url>         Internal origin injected by the patcher
  --version <x.y.z>      Expected upstream version
  --publish-owner <name> Expected app-update.yml owner (default: ymichaelson)
  --publish-repo <name>  Expected app-update.yml repo (default: orca)
  --help
`
}

function fail(message) {
  throw new Error(message)
}

function readAsarEntries(asarPath) {
  const bytes = readFileSync(asarPath)
  if (bytes.length < 16 || bytes.readUInt32LE(0) !== 4) {
    fail(`Invalid ASAR header: ${asarPath}`)
  }
  const headerSize = bytes.readUInt32LE(4)
  const jsonSize = bytes.readUInt32LE(12)
  if (headerSize + 8 > bytes.length || jsonSize + 4 > headerSize) {
    fail(`Invalid ASAR header lengths: ${asarPath}`)
  }
  const header = JSON.parse(bytes.toString('utf8', 16, 16 + jsonSize))
  const data = bytes.subarray(8 + headerSize)
  const entries = []
  const walk = (node, segments) => {
    for (const [name, entry] of Object.entries(node.files ?? {})) {
      if (!name || name === '.' || name === '..' || /[\\/:]/.test(name)) {
        fail(`Unsupported ASAR entry name: ${name}`)
      }
      const parts = [...segments, name]
      if (entry.files) {
        walk(entry, parts)
      } else if (!entry.link) {
        entries.push({ path: parts.join('/'), entry })
      }
    }
  }
  walk(header, [])
  return { bytes, data, entries }
}

function readAsarFile(asar, resourcesDir, name) {
  const entry = asar.entries.find((candidate) => candidate.path === name)?.entry
  if (!entry) return null
  if (entry.unpacked) {
    return readFileSync(join(resourcesDir, 'app.asar.unpacked', ...name.split('/')))
  }
  return asar.data.subarray(Number(entry.offset), Number(entry.offset) + entry.size)
}

function main() {
  const { values } = parseArgs({
    options: {
      dist: { type: 'string', default: 'dist' },
      origin: { type: 'string' },
      version: { type: 'string' },
      'publish-owner': { type: 'string', default: 'ymichaelson' },
      'publish-repo': { type: 'string', default: 'orca' },
      help: { type: 'boolean', short: 'h', default: false }
    },
    allowPositionals: false
  })
  if (values.help) {
    process.stdout.write(usage())
    return
  }
  if (!values.origin) fail('--origin is required')
  const origin = new URL(values.origin).origin
  const dist = resolve(values.dist)

  const installer = join(dist, 'orca-windows-setup.exe')
  const blockmap = `${installer}.blockmap`
  const latestYml = join(dist, 'latest.yml')
  for (const file of [installer, blockmap, latestYml]) {
    if (!existsSync(file) || statSync(file).size === 0) {
      fail(`Missing or empty Windows artifact: ${file}`)
    }
  }

  const latest = readFileSync(latestYml, 'utf8')
  if (values.version) {
    const versionMatch = /^version:\s*['"]?([^\s'"]+)['"]?\s*$/m.exec(latest)
    if (!versionMatch || versionMatch[1] !== values.version) {
      fail(`latest.yml version ${versionMatch?.[1] ?? '<missing>'} does not match ${values.version}`)
    }
  }
  if (!latest.includes('orca-windows-setup.exe')) {
    fail('latest.yml does not reference orca-windows-setup.exe')
  }
  const expectedSize = statSync(installer).size
  const sizeMatch = /^size:\s*(\d+)\s*$/m.exec(latest)
  if (sizeMatch && Number(sizeMatch[1]) !== expectedSize) {
    fail(`latest.yml size ${sizeMatch[1]} does not match installer size ${expectedSize}`)
  }

  const winUnpacked = join(dist, 'win-unpacked')
  const resourcesDir = join(winUnpacked, 'resources')
  const appUpdate = join(resourcesDir, 'app-update.yml')
  if (!existsSync(appUpdate)) {
    fail(`Missing app-update.yml: ${appUpdate}`)
  }
  const updateConfig = readFileSync(appUpdate, 'utf8')
  for (const [key, value] of [
    ['owner', values['publish-owner']],
    ['repo', values['publish-repo']]
  ]) {
    if (!new RegExp(`^${key}:\\s*['"]?${value}['"]?\\s*$`, 'm').test(updateConfig)) {
      fail(`app-update.yml ${key} is not ${value}:\n${updateConfig}`)
    }
  }

  const asarPath = join(resourcesDir, 'app.asar')
  if (!existsSync(asarPath)) fail(`Missing app.asar: ${asarPath}`)
  const asar = readAsarEntries(asarPath)
  const jsFiles = asar.entries
    .map((entry) => entry.path)
    .filter((name) => /^out\/(?:main|renderer)\/.*\.js$/.test(name))
  if (jsFiles.length === 0) fail('No main/renderer JS entries found in app.asar')

  let mainOriginHits = 0
  let rendererOriginHits = 0
  const leftoverShareLinks = []
  for (const name of jsFiles) {
    const bytes = readAsarFile(asar, resourcesDir, name)
    if (!bytes) continue
    const text = bytes.toString('utf8')
    const hits = text.split(origin).length - 1
    if (hits > 0) {
      if (name.startsWith('out/main/')) mainOriginHits += hits
      if (name.startsWith('out/renderer/')) rendererOriginHits += hits
    }
    if (name.startsWith('out/renderer/') && /https:\/\/app\.orca\.dev\/(?:skills|bots)\/share\//.test(text)) {
      leftoverShareLinks.push(name)
    }
  }
  if (mainOriginHits === 0) fail(`Internal origin ${origin} not found in any out/main JS chunk`)
  if (rendererOriginHits === 0) fail(`Internal origin ${origin} not found in any out/renderer JS chunk`)
  if (leftoverShareLinks.length > 0) {
    fail(`Renderer still contains app.orca.dev share links: ${leftoverShareLinks.join(', ')}`)
  }

  console.log(
    `Verified packaged build: version=${values.version ?? 'unknown'} origin=${origin} ` +
      `mainHits=${mainOriginHits} rendererHits=${rendererOriginHits} installerBytes=${expectedSize}`
  )
}

try {
  main()
} catch (error) {
  process.stderr.write(`verify-packaged-build failed: ${error.message}\n`)
  process.exitCode = 1
}
