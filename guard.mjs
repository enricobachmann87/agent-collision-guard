import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const [mode, host] = process.argv.slice(2)
const hash = value => createHash('sha256').update(value).digest('hex')
const state = process.env.ACG_STATE_DIR || path.join(homedir(), '.agent-collision-guard')
const ttl = 30 * 60_000
const edits = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']
const matcher = '^(Bash|apply_patch|' + edits.join('|') + ')$'

// Prefer a stable `node` from PATH over a versioned install path that breaks on upgrade.
function nodeBinary() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(dir, 'node')
    try { fs.accessSync(candidate, fs.constants.X_OK); return path.resolve(candidate) } catch {}
  }
  return process.execPath
}

function config() {
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
  const command = [nodeBinary(), fileURLToPath(import.meta.url), 'hook', host].map(quote).join(' ')
  const hooks = [{ type: 'command', command, timeout: 8 }]
  return { hooks: { PreToolUse: [{ matcher, hooks }], SessionEnd: [{ hooks: [{ ...hooks[0], timeout: 3 }] }] } }
}

const isOurs = entry => (entry.hooks || []).some(h => /guard\.mjs'? 'hook'/.test(h.command || ''))

// Merge into (or remove from) the host's hook file. Other hooks stay untouched.
function install(remove) {
  const file = process.env.ACG_CONFIG_FILE || (host === 'codex'
    ? path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'hooks.json')
    : path.join(process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude'), 'settings.json'))
  const exists = fs.existsSync(file)
  const current = exists ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
  const hooks = { ...(current.hooks || {}) }
  for (const event of ['PreToolUse', 'SessionEnd']) {
    const kept = (hooks[event] || []).filter(entry => !isOurs(entry))
    if (!remove) kept.push(...config().hooks[event])
    if (kept.length) hooks[event] = kept
    else delete hooks[event]
  }
  if (exists) fs.copyFileSync(file, file + '.acg-backup')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ ...current, hooks }, null, 2) + '\n')
  console.log((remove ? 'Removed from ' : 'Installed in ') + file + (exists ? ' (backup: .acg-backup)' : ''))
}

// Inspect a small subset of shell syntax. Never evaluate the input.
function targets({ tool_name: tool, tool_input: input, cwd }) {
  if (edits.includes(tool)) {
    const file = input.file_path || input.notebook_path
    return file ? [{ file: path.resolve(cwd, file), write: true }] : []
  }
  const command = input.command
  if (tool === 'apply_patch') {
    return [...command.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)]
      .map(match => ({ file: path.resolve(cwd, match[1]), write: true }))
  }
  if (tool !== 'Bash') return []
  const match = command.match(/^\s*(?:git\s+-C|cd)\s+(?:"([^"]+)"|'([^']+)'|([^;&|\s]+))/)
  const dir = match ? path.resolve(cwd, (match[1] || match[2] || match[3]).replace(/^~(?=\/|$)/, homedir())) : cwd
  const write = /\bgit\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?(?:add|commit|push|checkout|switch|merge|rebase|reset|cherry-pick|restore|pull|worktree)\b/.test(command)
    || /(?:^|[;&|]\s*)\s*(?:rm|mv|cp|touch|tee|mkdir|apply_patch|sed\s+-i)\b|(?:^|[^>&])>{1,2}(?!&)/.test(command)
  return [{ dir, write }]
}

function identify(target, cache) {
  let dir = target.dir || path.dirname(target.file)
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir)
  if (!cache.has(dir)) {
    const output = execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute',
      '--show-toplevel', '--git-common-dir'], {
      encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: process.env.PATH, GIT_OPTIONAL_LOCKS: '0' }
    })
    const [root, common] = output.trimEnd().split('\n')
    cache.set(dir, { repo: hash(fs.realpathSync(common)), checkout: hash(fs.realpathSync(root)) })
  }
  return { ...cache.get(dir), write: target.write,
    file: target.file ? hash(path.join(fs.realpathSync(dir), path.relative(dir, target.file))) : null }
}

function save(name, value) {
  const tmp = path.join(state, randomUUID() + '.tmp')
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
  fs.renameSync(tmp, path.join(state, name))
}

function guard(event) {
  if (!event.session_id || !path.isAbsolute(state)) return
  const id = hash(host + ':' + event.session_id)
  const end = event.hook_event_name === 'SessionEnd'
  if (!end && (event.hook_event_name !== 'PreToolUse' || !path.isAbsolute(event.cwd))) return
  const cache = new Map(), current = []
  if (!end) {
    for (const target of targets(event)) {
      try { current.push(identify(target, cache)) } catch { /* Outside Git or Git unavailable. */ }
    }
    if (!current.length) return
  }
  fs.mkdirSync(state, { recursive: true, mode: 0o700 })
  const info = fs.lstatSync(state)
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) return
  const now = Date.now()
  // Publish before scanning so simultaneous first writers can see each other.
  for (const { repo, checkout, file } of current) {
    save(id + '-' + hash(repo + checkout + file) + '.json', { at: now, repo, checkout, file, host })
  }
  const seen = new Set(), warnings = new Map()
  for (const name of fs.readdirSync(state)) {
    if (!/^[a-f0-9]{64}-[a-f0-9]{64}\.json$/.test(name)) continue
    const location = path.join(state, name)
    const owner = name.slice(0, 64)
    try {
      if (end && owner === id) { fs.unlinkSync(location); continue }
      const stat = fs.lstatSync(location)
      if (!stat.isFile() || stat.size > 2048) continue
      const record = JSON.parse(fs.readFileSync(location, 'utf8'))
      if (!Number.isFinite(record.at) || record.at > now + 5000) continue
      if (now - record.at >= ttl) {
        // Other sessions can be updating a record. Only reap long-abandoned entries.
        if (now - stat.mtimeMs > 24 * 60 * 60_000) fs.unlinkSync(location)
        continue
      }
      if (owner === id) { seen.add(name); continue }
      for (const item of current) {
        if (!item.write || item.repo !== record.repo) continue
        const level = item.checkout !== record.checkout ? 1 : item.file && item.file === record.file ? 3 : 2
        const key = owner + item.repo + item.checkout
        if ((warnings.get(key)?.level || 0) < level) {
          warnings.set(key, { level, label: record.host === 'codex' ? 'Codex' : 'Claude Code' })
        }
      }
    } catch { /* Concurrent removal or invalid record. */ }
  }
  let best
  for (const [key, warning] of warnings) {
    const marker = level => id + '-' + hash(key + level) + '.json'
    if ([1, 2, 3].some(level => level >= warning.level && seen.has(marker(level)))) continue
    if (!best || best.level < warning.level) best = { ...warning, name: marker(warning.level) }
  }
  if (!best) return
  save(best.name, { at: now })
  const detail = [
    '',
    'in a separate worktree of this repository. Check for overlapping changes before merging.',
    'in the same checkout. Check git status and preserve other edits.',
    'on the same file in this checkout. Re-read it and check the diff before editing.'
  ][best.level]
  return { hookSpecificOutput: { hookEventName: 'PreToolUse',
    additionalContext: 'Agent Collision Guard: another ' + best.label + ' session was active ' + detail } }
}

if (!['codex', 'claude'].includes(host) || !['config', 'install', 'uninstall', 'hook'].includes(mode)) {
  console.error('Usage: node guard.mjs <install|uninstall|config|hook> <codex|claude>')
  process.exitCode = 2
} else if (mode === 'config') {
  console.log(JSON.stringify(config(), null, 2))
} else if (mode === 'install' || mode === 'uninstall') {
  try { install(mode === 'uninstall') } catch (error) {
    console.error('Could not update the hook file: ' + error.message)
    process.exitCode = 1
  }
} else {
  try {
    const result = guard(JSON.parse(fs.readFileSync(0, 'utf8')))
    if (result) console.log(JSON.stringify(result))
  } catch { /* An advisory hook should never interrupt the agent. */ }
}
