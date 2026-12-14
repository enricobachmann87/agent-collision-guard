import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const cli = resolve('guard.mjs')
const patch = (file = 'secret.txt') => ({ tool_name: 'apply_patch',
  tool_input: { command: '*** Begin Patch\n*** Update File: ' + file + '\n@@\n+private-data\n*** End Patch' } })
const edit = file_path => ({ tool_name: 'Edit', tool_input: { file_path } })
const bash = command => ({ tool_name: 'Bash', tool_input: { command } })

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'collision guard '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, 'main repo'), state = join(dir, 'state')
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' })
  git('init', '-q', repo)
  const env = { ...process.env, ACG_STATE_DIR: state }
  function args(id, tool, cwd = repo, host = 'claude') {
    return [[cli, 'hook', host], { env, encoding: 'utf8', input: JSON.stringify({
      session_id: id, cwd, hook_event_name: 'PreToolUse', ...tool
    }) }]
  }
  function run(...params) {
    const out = execFileSync(process.execPath, ...args(...params))
    if (!out) return ''
    const obj = JSON.parse(out)
    assert.deepEqual(Object.keys(obj), ['hookSpecificOutput'])
    assert.deepEqual(Object.keys(obj.hookSpecificOutput).sort(), ['additionalContext', 'hookEventName'])
    assert.equal(obj.hookSpecificOutput.hookEventName, 'PreToolUse')
    return obj.hookSpecificOutput.additionalContext
  }
  return { dir, repo, state, run, git, args }
}

test('demo: two agents, one checkout, then the same file', t => {
  const { repo, run } = fixture(t)
  assert.equal(run('a', patch(), repo, 'codex'), '')
  assert.equal(run('a', patch(), repo, 'codex'), '')
  const first = run('a', edit('other.txt'))
  assert.match(first, /same checkout/)
  assert.equal(run('a', edit('other.txt')), '')
  const next = run('a', edit(join(repo, 'secret.txt')))
  assert.match(next, /same file/)
  assert.equal(run('a', edit('secret.txt')), '')
  if (process.env.ACG_DEMO) console.log(first, '\n', next)
})

test('linked worktrees get a lighter warning, independent repos stay quiet', t => {
  const { repo, run, git, dir } = fixture(t)
  git('-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'base')
  const linked = join(dir, 'linked')
  git('-C', repo, 'worktree', 'add', '-q', '--detach', linked)
  git('init', '-q', 'separate')
  run('a', edit('x'))
  assert.match(run('b', edit('x'), linked), /separate worktree/)
  assert.equal(run('c', edit('x'), join(dir, 'separate')), '')
  assert.equal(run('d', edit('x'), dir), '')
})

test('absolute paths, multiple patch files and new directories', t => {
  const { run, dir, repo } = fixture(t)
  run('a', patch('one\n*** Add File: ' + join(repo, 'new dir/two')), dir, 'codex')
  assert.match(run('b', edit('new dir/two')), /same file/)
})

test('read-only shell activity registers silently and SessionEnd clears it', t => {
  const { run, repo, dir } = fixture(t)
  run('a', bash('git -C "' + repo + '" status'), dir)
  assert.equal(run('b', bash('ls')), '')
  assert.match(run('b', bash('git commit -m hello')), /same checkout/)
  run('a', { hook_event_name: 'SessionEnd' }, dir)
  assert.equal(run('b', edit('x')), '')
})

test('state excludes inputs, ignores invalid data and expires', t => {
  const { state, run, repo } = fixture(t)
  run('../../sensitive-id', patch(), repo, 'codex')
  const files = readdirSync(state)
  assert.ok(files.length)
  for (const file of files) {
    const path = join(state, file)
    const raw = readFileSync(path, 'utf8')
    assert.doesNotMatch(raw + file, /sensitive-id|secret.txt|private-data|main repo/)
    writeFileSync(path, JSON.stringify({ ...JSON.parse(raw), at: 1 }))
  }
  writeFileSync(join(state, 'a'.repeat(64) + '-' + 'b'.repeat(64) + '.json'), '{')
  assert.equal(run('b', edit('secret.txt')), '')
})

test('concurrent first writes produce at least one warning', async t => {
  const { args } = fixture(t)
  const results = await Promise.all(['one', 'two'].map(id => new Promise((ok, fail) => {
    const [argv, options] = args(id, edit('x'))
    const child = spawn(process.execPath, argv, { env: options.env })
    let output = ''
    child.stdout.on('data', data => { output += data })
    child.on('error', fail)
    child.on('close', code => code ? fail(Error(String(code))) : ok(output))
    child.stdin.end(options.input)
  })))
  assert.match(results.join(''), /same file/)
})

test('invalid input and unavailable storage fail open', t => {
  const { run, state } = fixture(t)
  writeFileSync(state, 'preserve')
  assert.equal(run('a', edit('x')), '')
  assert.equal(readFileSync(state, 'utf8'), 'preserve')
  assert.equal(execFileSync(process.execPath, [cli, 'hook', 'codex'], { input: '{', encoding: 'utf8' }), '')
})

test('generated shell commands deliver both host formats and end sessions', t => {
  const { repo, state } = fixture(t)
  const invoke = (host, event, tool) => {
    const { hooks } = JSON.parse(execFileSync(process.execPath, [cli, 'config', host]))
    const registration = hooks[event][0]
    if (tool) assert.match(tool.tool_name, new RegExp(registration.matcher))
    return execFileSync('/bin/sh', ['-c', registration.hooks[0].command], {
      env: { ...process.env, ACG_STATE_DIR: state }, cwd: repo, encoding: 'utf8',
      input: JSON.stringify({ session_id: 'same-id', cwd: repo, hook_event_name: event, ...tool })
    })
  }
  assert.equal(invoke('claude', 'PreToolUse', edit('x')), '')
  assert.match(invoke('codex', 'PreToolUse', patch('x')), /Claude Code session.*same file/)
  invoke('claude', 'SessionEnd')
  invoke('codex', 'SessionEnd')
  assert.deepEqual(readdirSync(state), [])
})

test('install merges idempotently, keeps foreign hooks and uninstall restores them', t => {
  const { dir } = fixture(t)
  const file = join(dir, 'conf', 'hooks.json')
  const foreign = { matcher: 'X', hooks: [{ type: 'command', command: 'other-tool' }] }
  mkdirSync(join(dir, 'conf'))
  writeFileSync(file, JSON.stringify({ model: 'keep', hooks: { PreToolUse: [foreign] } }))
  const env = { ...process.env, ACG_CONFIG_FILE: file }
  const cmd = mode => execFileSync(process.execPath, [cli, mode, 'codex'], { env, encoding: 'utf8' })
  cmd('install')
  cmd('install')
  const installed = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(installed.model, 'keep')
  assert.equal(installed.hooks.PreToolUse.length, 2)
  assert.deepEqual(installed.hooks.PreToolUse[0], foreign)
  assert.equal(installed.hooks.SessionEnd.length, 1)
  cmd('uninstall')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { model: 'keep', hooks: { PreToolUse: [foreign] } })
})
