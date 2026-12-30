#!/usr/bin/env node
// Version-agnostic internal patch tool: rewrites content anchors in upstream source,
// fails atomically when an anchor is missing, and reports exactly which anchor drifted.
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

const ROLE = {
  artifact: 'artifact-origin',
  download: 'download-origin',
  shareParser: 'share-link-parser',
  shareExamples: 'share-link-examples',
  buildConfig: 'build-config'
}

function usage() {
  return `Usage:
  node scripts/internal/patch-orca-internal.mjs --repo <upstream-checkout> --origin <https-origin> [options]

Options:
  --repo <path>            Upstream Orca source checkout (default: current directory)
  --origin <url>           Internal Orca Cloud origin, e.g. https://cloud.corp.example
  --publisher <name>       Windows publisherName for electron-updater signature checks
  --publish-owner <name>   GitHub release owner for app-update.yml (default: ymichaelson)
  --publish-repo <name>    GitHub release repo for app-update.yml (default: orca)
  --unsigned               Build without a certificate: disable update signature enforcement
  --check                  Dry run: match anchors and validate without writing files
  --report <path>          Write a Markdown patch report (also written on failure)
  --help                   Show this help
`
}

function normalizeOrigin(value) {
  if (!value || !value.trim()) {
    throw new Error('--origin is required (for example https://cloud.corp.example)')
  }
  const raw = value.trim()
  if (!/^(?:https:\/\/)?[a-z0-9.-]+(?::\d+)?\/?$/i.test(raw)) {
    throw new Error(
      `Invalid --origin "${value}": use an HTTPS hostname or origin without credentials, a path, or query parameters.`
    )
  }
  const url = new URL(raw.includes('://') ? raw : `https://${raw}`)
  if (url.protocol !== 'https:' || !url.hostname || url.hostname.endsWith('.') || url.port === '0') {
    throw new Error(`Invalid --origin "${value}": an HTTPS origin is required.`)
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error(
      `Invalid --origin "${value}": origin must not contain credentials, a path, query parameters, or a fragment.`
    )
  }
  return url.origin
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function walkFiles(root, extensions, out = []) {
  if (!existsSync(root)) {
    return out
  }
  for (const name of readdirSync(root)) {
    if (name === 'node_modules' || name === '.git' || name === 'dist' || name === 'out' || name === '.build') {
      continue
    }
    const full = join(root, name)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      walkFiles(full, extensions, out)
    } else if (extensions.includes(extname(name))) {
      out.push(full)
    }
  }
  return out
}

function findObjectBlock(text, key) {
  const match = new RegExp(`\\b${escapeRegExp(key)}\\s*:\\s*\\{`).exec(text)
  if (!match) {
    return null
  }
  const open = text.indexOf('{', match.index)
  let depth = 0
  let quote = null
  let lineComment = false
  let blockComment = false
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i]
    const next = text[i + 1]
    if (lineComment) {
      if (ch === '\n') lineComment = false
      continue
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false
        i += 1
      }
      continue
    }
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '/' && next === '/') {
      lineComment = true
      i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      blockComment = true
      i += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return { start: open, end: i, text: text.slice(open, i + 1) }
      }
    }
  }
  return null
}

function replaceRange(content, block, regex, replacement) {
  const next = block.text.replace(regex, replacement)
  if (next === block.text) {
    return null
  }
  return content.slice(0, block.start) + next + content.slice(block.end + 1)
}

class Patcher {
  constructor({ repo, origin }) {
    this.repo = resolve(repo)
    this.origin = origin
    this.originJson = JSON.stringify(origin)
    this.originHost = new URL(origin).hostname
    this.originHasDefaultPort = new URL(origin).port === ''
    this.original = new Map()
    this.staged = new Map()
    this.rows = []
    this.failures = []
    this.warnings = []
  }

  abs(rel) {
    return join(this.repo, ...rel.split('/'))
  }

  exists(rel) {
    return this.staged.has(this.abs(rel)) || existsSync(this.abs(rel))
  }

  current(rel) {
    const abs = this.abs(rel)
    if (!this.original.has(abs)) {
      if (!existsSync(abs)) return null
      this.original.set(abs, readFileSync(abs, 'utf8'))
    }
    return this.staged.has(abs) ? this.staged.get(abs) : this.original.get(abs)
  }

  set(rel, content) {
    this.staged.set(this.abs(rel), content)
  }

  row(role, file, anchor, strategy, hits, status = 'ok', detail = '') {
    this.rows.push({ role, file, anchor, strategy, hits, status, detail })
  }

  fail(role, file, anchor, expected, actual) {
    this.failures.push({ role, file, anchor, expected, actual })
    this.row(role, file, anchor, 'none', 0, 'failed', 'anchor not found')
  }

  describe(rel, hints = []) {
    const content = this.current(rel)
    if (content === null) return 'file not found'
    const lines = content.split(/\r?\n/)
    const matched = []
    for (let i = 0; i < lines.length; i += 1) {
      if (hints.some((hint) => lines[i].includes(hint))) {
        matched.push(`${i + 1}: ${lines[i].trim()}`)
      }
    }
    if (matched.length > 0) {
      return matched.slice(0, 16).join('\n')
    }
    return `no hint lines matched; first 20 lines:\n${lines
      .slice(0, 20)
      .map((line, index) => `${index + 1}: ${line.trim()}`)
      .join('\n')}`
  }

  applyCandidates(role, rel, anchor, candidates, hints = []) {
    if (!this.exists(rel)) {
      this.fail(role, rel, anchor, candidates.map((c) => c.regex.toString()).join('\n'), 'file not found')
      return false
    }
    const content = this.current(rel)
    for (const candidate of candidates) {
      if (candidate.already?.(content)) {
        this.row(role, rel, anchor, candidate.name, 1, 'already-applied')
        return true
      }
      const matches = [...content.matchAll(candidate.regex)]
      if (matches.length === 0) {
        continue
      }
      const next = content.replace(candidate.regex, candidate.replace)
      if (next === content) {
        this.row(role, rel, anchor, candidate.name, matches.length, 'already-applied')
        return true
      }
      this.set(rel, next)
      this.row(
        role,
        rel,
        anchor,
        candidate.name,
        matches.length,
        candidate.fallback ? 'fallback' : 'ok',
        candidate.note ?? ''
      )
      if (candidate.fallback) {
        this.warnings.push(`${role}: used fallback anchor "${candidate.name}" in ${rel}`)
      }
      return true
    }
    this.fail(
      role,
      rel,
      anchor,
      candidates.map((c) => `${c.name}: ${c.regex}`).join('\n'),
      this.describe(rel, hints)
    )
    return false
  }
}

function patchArtifactOrigin(p) {
  const rel = 'src/main/artifacts/artifact-cloud-config.ts'
  const role = ROLE.artifact
  if (!p.exists(rel)) {
    p.fail(role, rel, 'file', 'file exists', 'file not found')
    return false
  }
  let ok = true
  const content = p.current(rel)
  const urlVar = /\b(?:const|let|var)\s+(\w+)\s*=\s*new\s+URL\s*\(/.exec(content)?.[1] ?? 'url'

  ok =
    p.applyCandidates(
      role,
      rel,
      'default-artifact-url',
      [
        {
          name: 'PRODUCTION_ARTIFACTS_API_URL',
          regex: /(const\s+PRODUCTION_ARTIFACTS_API_URL\s*=\s*)(['"`])https:\/\/share\.onorca\.dev\2/g,
          replace: (_m, prefix, quote) => `${prefix}${quote}${p.origin}${quote}`,
          already: (text) => new RegExp(`PRODUCTION_ARTIFACTS_API_URL\\s*=\\s*['"\`]${escapeRegExp(p.origin)}['"\`]`).test(text)
        },
        {
          name: 'artifact URL const (fallback)',
          regex: /(const\s+\w*ARTIFACT\w*URL\s*=\s*)(['"`])https:\/\/[^'"`]+\2/gi,
          replace: (_m, prefix, quote) => `${prefix}${quote}${p.origin}${quote}`,
          fallback: true
        },
        {
          name: 'share.onorca.dev literal (fallback)',
          regex: /(['"`])https:\/\/share\.onorca\.dev\1/g,
          replace: (_m, quote) => `${quote}${p.origin}${quote}`,
          fallback: true
        }
      ],
      ['PRODUCTION_ARTIFACTS_API_URL', 'share.onorca.dev']
    ) && ok

  const firstPartyVar =
    /\b(?:const|let|var)\s+(\w+)\s*=\s*\[[^\]]*['"]onorca\.dev['"][^\]]*\]\.some\s*\(/.exec(p.current(rel))?.[1] ??
    'firstParty'
  const fpEsc = escapeRegExp(firstPartyVar)
  ok =
    p.applyCandidates(
      role,
      rel,
      'first-party-allowlist',
      [
        {
          name: 'firstParty assignment prefix',
          regex: new RegExp(`(\\b(?:const|let|var)\\s+${fpEsc}\\s*=\\s*)`, 'g'),
          replace: (_m, prefix) => `${prefix}${urlVar}.origin === ${p.originJson} || `,
          already: (text) => text.includes(`${urlVar}.origin === ${p.originJson}`)
        },
        {
          name: 'firstParty guard condition (fallback)',
          regex: new RegExp(`(\\bif\\s*\\(\\s*!${fpEsc}\\s*&&\\s*!loopback\\s*\\))`, 'g'),
          replace: () => `if (!${firstPartyVar} && !loopback && ${urlVar}.origin !== ${p.originJson})`,
          fallback: true
        }
      ],
      ['firstParty', 'onorca.dev', 'loopback', 'Artifact API URLs must use']
    ) && ok

  return ok
}

function patchDownloadOrigin(p) {
  const role = ROLE.download
  const files = walkFiles(join(p.repo, 'src', 'main'), ['.ts', '.tsx'])
    .map((abs) => relative(p.repo, abs).split(sep).join('/'))
    .sort()
  const relevant = files.filter((rel) => {
    const content = p.current(rel)
    return content !== null && content.includes('storage.googleapis.com')
  })
  if (relevant.length === 0) {
    p.fail(
      role,
      'src/main/**/*.ts',
      'download-origin',
      "array literal containing 'https://storage.googleapis.com'",
      `scanned ${files.length} files under src/main; none contain storage.googleapis.com`
    )
    return false
  }

  let hits = 0
  const arrayRegex = /(\[\s*)(['"`])https:\/\/storage\.googleapis\.com\2(\s*\])/g
  for (const rel of relevant) {
    const content = p.current(rel)
    if (content.includes(p.originJson) && ![...content.matchAll(arrayRegex)].length) {
      p.row(role, rel, 'download-origin-array', 'already-applied', 1, 'already-applied')
      hits += 1
      continue
    }
    const matches = [...content.matchAll(arrayRegex)]
    if (matches.length === 0) continue
    const next = content.replace(
      arrayRegex,
      (_m, pre, quote, post) => `${pre}${quote}https://storage.googleapis.com${quote}, ${p.originJson}${post}`
    )
    p.set(rel, next)
    p.row(role, rel, 'download-origin-array', 'array-literal', matches.length)
    hits += matches.length
  }
  if (hits > 0) return true

  const literalRegex = /(['"`])https:\/\/storage\.googleapis\.com\1/g
  for (const rel of relevant) {
    const content = p.current(rel)
    if (!/origins|allowedDownloadOrigins|DownloadOrigins/i.test(content)) continue
    const matches = [...content.matchAll(literalRegex)]
    if (matches.length === 0) continue
    const next = content.replace(literalRegex, (_m, quote) => `${quote}https://storage.googleapis.com${quote}, ${p.originJson}`)
    p.set(rel, next)
    p.row(role, rel, 'download-origin-literal', 'literal-fallback', matches.length, 'fallback')
    p.warnings.push(`${role}: used fallback literal match in ${rel}`)
    hits += matches.length
  }
  if (hits > 0) return true

  p.fail(
    role,
    relevant.join(', '),
    'download-origin',
    "['https://storage.googleapis.com'] array literal or literal in an origins file",
    relevant.map((rel) => `--- ${rel}\n${p.describe(rel, ['storage.googleapis.com', 'origins', 'allowedDownloadOrigins'])}`).join('\n')
  )
  return false
}

function patchShareLinkParser(p) {
  const rel = 'src/shared/skills/sharing/skill-share-link.ts'
  const role = ROLE.shareParser
  if (!p.exists(rel)) {
    p.fail(role, rel, 'file', 'file exists', 'file not found')
    return false
  }
  const content = p.current(rel)
  if (content.includes(p.originJson)) {
    p.row(role, rel, 'internal-origin-allowed', 'already-applied', 1, 'already-applied')
    return true
  }
  const setVar = /\b(?:const|let|var)\s+(\w+)\s*=\s*new\s+Set\(\s*\[[^\]]*app\.orca\.dev[^\]]*\]\s*\)/.exec(content)?.[1]
  if (!setVar) {
    p.fail(
      role,
      rel,
      'share-host-set',
      "const <name> = new Set([... 'app.orca.dev' ...])",
      p.describe(rel, ['app.orca.dev', 'new Set', 'PRODUCTION_HOSTS', 'hostname'])
    )
    return false
  }
  const setEsc = escapeRegExp(setVar)
  const candidates = [
    {
      name: 'parseShareId host guard',
      regex: new RegExp(
        `(\\bif\\s*\\(\\s*!${setEsc}\\.has\\(\\s*(\\w+)\\.hostname\\s*\\)\\s*&&\\s*!)(\\w+)(\\s*\\))`,
        'g'
      ),
      replace: (_m, _prefix, urlVar, devVar, close) =>
        `if (!${setVar}.has(${urlVar}.hostname) && !(${urlVar}.origin === ${p.originJson} && !${urlVar}.username && !${urlVar}.password) && !${devVar}${close}`
    },
    {
      name: 'set.has(hostname) expression (fallback)',
      regex: new RegExp(`${setEsc}\\.has\\(\\s*(\\w+)\\.hostname\\s*\\)`, 'g'),
      replace: (_m, urlVar) =>
        `(${setVar}.has(${urlVar}.hostname) || (${urlVar}.origin === ${p.originJson} && !${urlVar}.username && !${urlVar}.password))`,
      fallback: true
    }
  ]
  if (p.originHasDefaultPort) {
    candidates.push({
      name: 'hostname set entry (fallback)',
      regex: new RegExp(`(new\\s+Set\\(\\s*\\[[^\\]]*app\\.orca\\.dev[^\\]]*)(\\]\\s*\\))`, 'g'),
      replace: (_m, pre, post) => `${pre}, '${p.originHost}'${post}`,
      fallback: true
    })
  }
  return p.applyCandidates(role, rel, 'internal-origin-allowed', candidates, [
    'PRODUCTION_HOSTS',
    'app.orca.dev',
    '.hostname',
    'hostname'
  ])
}

function patchShareLinkExamples(p) {
  const role = ROLE.shareExamples
  const files = walkFiles(join(p.repo, 'src', 'renderer'), ['.ts', '.tsx'])
    .map((abs) => relative(p.repo, abs).split(sep).join('/'))
    .sort()
  const relevant = files.filter((rel) => {
    const content = p.current(rel)
    return content !== null && content.includes('app.orca.dev')
  })
  if (relevant.length === 0) {
    p.fail(
      role,
      'src/renderer/**/*.{ts,tsx}',
      'renderer-share-links',
      'https://app.orca.dev/(skills|bots)/share/',
      `scanned ${files.length} renderer files; none contain app.orca.dev`
    )
    return false
  }

  let hits = 0
  const shareRegex = /https:\/\/app\.orca\.dev\/(?=(?:skills|bots)\/share\/)/g
  for (const rel of relevant) {
    const content = p.current(rel)
    if (content.includes(`${p.origin}/`) && ![...content.matchAll(shareRegex)].length) {
      p.row(role, rel, 'renderer-share-links', 'already-applied', 1, 'already-applied')
      hits += 1
      continue
    }
    const matches = [...content.matchAll(shareRegex)]
    if (matches.length === 0) continue
    const next = content.replace(shareRegex, () => `${p.origin}/`)
    p.set(rel, next)
    p.row(role, rel, 'renderer-share-links', 'share-url-prefix', matches.length)
    hits += matches.length
  }
  if (hits === 0) {
    const broadRegex = /https:\/\/app\.orca\.dev\//g
    for (const rel of relevant) {
      const content = p.current(rel)
      const isShareFile =
        content.includes('/share/') ||
        /SkillsPage|BotShareReceiveFlow|SkillInstallReviewContent/.test(rel)
      if (!isShareFile) continue
      const matches = [...content.matchAll(broadRegex)]
      if (matches.length === 0) continue
      const next = content.replace(broadRegex, () => `${p.origin}/`)
      p.set(rel, next)
      p.row(role, rel, 'renderer-share-links', 'any-app-orca-dev-fallback', matches.length, 'fallback')
      p.warnings.push(`${role}: used fallback broad app.orca.dev replacement in ${rel}`)
      hits += matches.length
    }
  }
  if (hits === 0) {
    p.fail(
      role,
      relevant.join(', '),
      'renderer-share-links',
      'https://app.orca.dev/(skills|bots)/share/',
      relevant.map((rel) => `--- ${rel}\n${p.describe(rel, ['app.orca.dev', 'share/'])}`).join('\n')
    )
    return false
  }

  const leftoverRegex = /https:\/\/app\.orca\.dev\/(?:skills|bots)\/share\//g
  for (const rel of relevant) {
    const content = p.current(rel)
    const leftover = [...content.matchAll(leftoverRegex)].length
    if (leftover > 0) {
      p.fail(
        role,
        rel,
        'renderer-share-links-leftover',
        'no remaining https://app.orca.dev/(skills|bots)/share/',
        p.describe(rel, ['app.orca.dev'])
      )
      return false
    }
  }
  return true
}

function patchBuildConfig(p, { publisher, publishOwner, publishRepo, unsigned }) {
  const rel = 'config/electron-builder.config.cjs'
  const role = ROLE.buildConfig
  if (!p.exists(rel)) {
    p.fail(role, rel, 'file', 'file exists', 'file not found')
    return false
  }
  let content = p.current(rel)
  let ok = true

  const publishBlock = findObjectBlock(content, 'publish')
  if (!publishBlock) {
    p.fail(role, rel, 'publish-block', 'publish: { provider, owner, repo }', p.describe(rel, ['publish', 'owner:', 'repo:']))
    ok = false
  } else {
    const ownerRegex = /(\bowner\s*:\s*)(['"`])[^'"`]*\2/g
    const ownerMatches = [...publishBlock.text.matchAll(ownerRegex)]
    if (ownerMatches.length > 0) {
      content = replaceRange(content, publishBlock, ownerRegex, (_m, prefix) => `${prefix}${JSON.stringify(publishOwner)}`)
      p.row(role, rel, 'publish-owner', 'publish-block-owner', ownerMatches.length)
    } else {
      const fallbackRegex = /\bowner\s*:\s*['"]stablyai['"]/g
      const fallbackMatches = [...content.matchAll(fallbackRegex)]
      if (fallbackMatches.length > 0) {
        content = content.replace(fallbackRegex, `owner: ${JSON.stringify(publishOwner)}`)
        p.row(role, rel, 'publish-owner', 'stablyai-owner-fallback', fallbackMatches.length, 'fallback')
        p.warnings.push(`${role}: used fallback owner replacement`)
      } else {
        p.fail(role, rel, 'publish-owner', 'owner: <value> inside publish block', p.describe(rel, ['publish', 'owner:']))
        ok = false
      }
    }

    const publishBlockAfter = findObjectBlock(content, 'publish')
    if (publishBlockAfter) {
      const repoRegex = /(\brepo\s*:\s*)([^\n,}]+)/g
      const repoMatches = [...publishBlockAfter.text.matchAll(repoRegex)]
      if (repoMatches.length > 0) {
        content = replaceRange(content, publishBlockAfter, repoRegex, (_m, prefix) => `${prefix}${JSON.stringify(publishRepo)}`)
        p.row(role, rel, 'publish-repo', 'publish-block-repo', repoMatches.length)
      } else {
        p.fail(role, rel, 'publish-repo', 'repo: <value> inside publish block', p.describe(rel, ['publish', 'repo:']))
        ok = false
      }
    }
  }

  const sigBlock = findObjectBlock(content, 'signtoolOptions')
  if (!sigBlock) {
    p.row(role, rel, 'signtool-sign-hook', 'not-present', 0, 'skipped', 'signtoolOptions block absent')
  } else {
    const signRegex = /(\n[ \t]*)sign\s*:\s*signWindowsUninstallerViaSignPath\s*,?/g
    const signMatches = [...sigBlock.text.matchAll(signRegex)]
    if (signMatches.length > 0) {
      content = replaceRange(content, sigBlock, signRegex, () => '')
      p.row(role, rel, 'signtool-sign-hook', 'remove-signpath-hook', signMatches.length)
    } else if (/\bsign\s*:/.test(sigBlock.text)) {
      const fallbackRegex = /(\n[ \t]*)sign\s*:\s*[\w$.]+\s*,?/g
      const fallbackMatches = [...sigBlock.text.matchAll(fallbackRegex)]
      if (fallbackMatches.length > 0) {
        content = replaceRange(content, sigBlock, fallbackRegex, () => '')
        p.row(role, rel, 'signtool-sign-hook', 'remove-sign-hook-fallback', fallbackMatches.length, 'fallback')
        p.warnings.push(`${role}: removed a non-SignPath signtool sign hook via fallback`)
      } else {
        p.fail(role, rel, 'signtool-sign-hook', 'no sign: hook inside signtoolOptions', p.describe(rel, ['signtoolOptions', 'sign:']))
        ok = false
      }
    } else {
      p.row(role, rel, 'signtool-sign-hook', 'already-absent', 0, 'skipped')
    }
  }

  if (publisher) {
    const currentSig = findObjectBlock(content, 'signtoolOptions')
    if (currentSig && /publisherName\s*:/.test(currentSig.text)) {
      const pubRegex = /(\bpublisherName\s*:\s*)([^\n,}]+)/g
      const pubMatches = [...currentSig.text.matchAll(pubRegex)]
      content = replaceRange(content, currentSig, pubRegex, (_m, prefix) => `${prefix}${JSON.stringify(publisher)}`)
      p.row(role, rel, 'publisher-name', 'signtool-publisherName', pubMatches.length)
    } else if (currentSig) {
      const insertAt = currentSig.start + 1
      content = `${content.slice(0, insertAt)}\n      publisherName: ${JSON.stringify(publisher)},${content.slice(insertAt)}`
      p.row(role, rel, 'publisher-name', 'signtool-insert', 1)
    } else {
      const winBlock = findObjectBlock(content, 'win')
      if (winBlock) {
        const insertAt = winBlock.start + 1
        content = `${content.slice(0, insertAt)}\n    signtoolOptions: { publisherName: ${JSON.stringify(publisher)} },${content.slice(insertAt)}`
        p.row(role, rel, 'publisher-name', 'win-insert', 1, 'fallback')
        p.warnings.push(`${role}: inserted signtoolOptions into win block`)
      } else {
        p.fail(role, rel, 'publisher-name', 'win or signtoolOptions block', p.describe(rel, ['win:', 'signtoolOptions']))
        ok = false
      }
    }
  } else {
    p.row(role, rel, 'publisher-name', 'not-configured', 0, 'skipped', 'WIN_PUBLISHER_NAME not set; kept upstream publisherName')
  }

  if (unsigned) {
    const winBlock = findObjectBlock(content, 'win')
    if (!winBlock) {
      p.fail(role, rel, 'unsigned-update-check', 'win: { ... } block', p.describe(rel, ['win:']))
      ok = false
    } else {
      const directPropertyRegex = /(^|\n)([ \t]*)verifyUpdateCodeSignature\s*:\s*([^,\n]+)/g
      const directMatches = [...winBlock.text.matchAll(directPropertyRegex)]
      if (directMatches.length > 0) {
        content = replaceRange(content, winBlock, directPropertyRegex, (_m, lead, indent) => `${lead}${indent}verifyUpdateCodeSignature: false`)
        p.row(role, rel, 'unsigned-update-check', 'verifyUpdateCodeSignature-false', directMatches.length)
      } else {
        const insertAt = winBlock.start + 1
        content = `${content.slice(0, insertAt)}\n    verifyUpdateCodeSignature: false,${content.slice(insertAt)}`
        p.row(role, rel, 'unsigned-update-check', 'insert-verifyUpdateCodeSignature-false', 1)
      }
    }
  } else {
    p.row(role, rel, 'unsigned-update-check', 'signed-build', 0, 'skipped', 'certificate configured; kept upstream update signature verification')
  }

  p.set(rel, content)
  return ok
}

function syntaxCheck(p) {
  const results = []
  const tempDir = mkdtempSync(join(tmpdir(), 'orca-internal-patch-'))
  try {
    for (const [abs, content] of p.staged) {
      const original = p.original.get(abs)
      if (original === content) continue
      const ext = extname(abs).toLowerCase()
      if (!['.js', '.mjs', '.cjs'].includes(ext)) continue
      const rel = relative(p.repo, abs).split(sep).join('/')
      const tempFile = join(tempDir, `check-${results.length}${ext}`)
      writeFileSync(tempFile, content, 'utf8')
      try {
        execFileSync(process.execPath, ['--check', tempFile], { stdio: 'pipe', windowsHide: true })
        results.push({ file: rel, ok: true })
      } catch (error) {
        results.push({ file: rel, ok: false, error: String(error.stderr || error.message).trim() })
      }
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
  return results
}

function renderReport({ p, mode, version, changedFiles, syntaxResults }) {
  const lines = []
  lines.push('# Internal patch report')
  lines.push('')
  lines.push(`- mode: \`${mode}\``)
  lines.push(`- repo: \`${p.repo}\``)
  lines.push(`- origin: \`${p.origin}\``)
  lines.push(`- upstream version: \`${version ?? 'unknown'}\``)
  lines.push(`- result: ${p.failures.length === 0 ? '**passed**' : '**failed**'}`)
  lines.push('')
  lines.push('## Anchors')
  lines.push('')
  lines.push('| role | file | anchor | strategy | hits | status |')
  lines.push('| --- | --- | --- | --- | ---: | --- |')
  for (const row of p.rows) {
    lines.push(
      `| ${row.role} | \`${row.file}\` | ${row.anchor} | ${row.strategy} | ${row.hits} | ${row.status}${row.detail ? ` (${row.detail})` : ''} |`
    )
  }
  if (p.warnings.length > 0) {
    lines.push('')
    lines.push('## Warnings')
    lines.push('')
    for (const warning of p.warnings) lines.push(`- ${warning}`)
  }
  if (p.failures.length > 0) {
    lines.push('')
    lines.push('## Failures')
    lines.push('')
    for (const failure of p.failures) {
      lines.push(`### ${failure.role} / ${failure.anchor}`)
      lines.push('')
      lines.push(`- file: \`${failure.file}\``)
      lines.push('- expected:')
      lines.push('```text')
      lines.push(failure.expected)
      lines.push('```')
      lines.push('- actual:')
      lines.push('```text')
      lines.push(failure.actual)
      lines.push('```')
      lines.push('')
    }
  }
  if (syntaxResults.length > 0) {
    lines.push('## Syntax checks (`node --check`)')
    lines.push('')
    for (const result of syntaxResults) {
      lines.push(`- \`${result.file}\`: ${result.ok ? 'ok' : `FAILED\n\`\`\`text\n${result.error}\n\`\`\``}`)
    }
  }
  if (changedFiles.length > 0) {
    lines.push('')
    lines.push('## Changed files')
    lines.push('')
    for (const file of changedFiles) lines.push(`- \`${file}\``)
  }
  lines.push('')
  return lines.join('\n')
}

function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: 'string', default: process.cwd() },
      origin: { type: 'string' },
      publisher: { type: 'string', default: '' },
      'publish-owner': { type: 'string', default: 'ymichaelson' },
      'publish-repo': { type: 'string', default: 'orca' },
      unsigned: { type: 'boolean', default: false },
      check: { type: 'boolean', default: false },
      report: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false }
    },
    allowPositionals: false
  })
  if (values.help) {
    process.stdout.write(usage())
    return
  }
  const origin = normalizeOrigin(values.origin)
  const repo = resolve(values.repo)
  if (!existsSync(join(repo, 'package.json'))) {
    throw new Error(`--repo ${repo} does not look like an Orca checkout (package.json missing)`)
  }
  const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
  const p = new Patcher({ repo, origin })

  const ruleResults = [
    patchArtifactOrigin(p),
    patchDownloadOrigin(p),
    patchShareLinkParser(p),
    patchShareLinkExamples(p),
    patchBuildConfig(p, {
      publisher: values.publisher.trim(),
      publishOwner: values['publish-owner'].trim(),
      publishRepo: values['publish-repo'].trim(),
      unsigned: values.unsigned
    })
  ]

  const changedFiles = [...p.staged.entries()]
    .filter(([abs, content]) => p.original.get(abs) !== content)
    .map(([abs]) => relative(repo, abs).split(sep).join('/'))
    .sort()

  const syntaxResults = p.failures.length === 0 ? syntaxCheck(p) : []
  const syntaxFailures = syntaxResults.filter((result) => !result.ok)
  const passed = p.failures.length === 0 && syntaxFailures.length === 0 && ruleResults.every(Boolean)

  const mode = values.check ? 'check' : 'apply'
  const report = renderReport({ p, mode, version: pkg.version, changedFiles, syntaxResults })

  if (values.report) {
    writeFileSync(values.report, report, 'utf8')
  }

  if (!passed) {
    for (const failure of p.failures) {
      process.stderr.write(
        `\n[patch] FAILED ${failure.role}/${failure.anchor} in ${failure.file}\n` +
          `expected:\n${failure.expected}\nactual:\n${failure.actual}\n`
      )
    }
    for (const failure of syntaxFailures) {
      process.stderr.write(`\n[patch] FAILED node --check for ${failure.file}\n${failure.error}\n`)
    }
    process.stderr.write(
      `\nInternal patch failed: ${p.failures.length} anchor failure(s), ${syntaxFailures.length} syntax failure(s). No files were written.\n`
    )
    process.exitCode = 1
    return
  }

  if (!values.check) {
    for (const [abs, content] of p.staged) {
      if (p.original.get(abs) === content) continue
      writeFileSync(abs, content, 'utf8')
    }
  }

  process.stdout.write(report)
  if (values.check) {
    process.stdout.write(`\nDry run passed: ${changedFiles.length} file(s) would change. No files were written.\n`)
  } else {
    process.stdout.write(`\nApplied internal patches to ${changedFiles.length} file(s).\n`)
  }
}

try {
  main()
} catch (error) {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
}
