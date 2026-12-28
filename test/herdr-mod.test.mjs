import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildHandoffMarkdown,
  buildHandoffTask,
  filterKettuSessions,
  findMatchingSpace,
  formatAgo,
  mapKettuAgentToCli,
  normalizeBridgeUrl,
  safeFileSlug,
  statusColorKey,
  statusLabel,
} from '../mods/kettu-sync/format.js'
import {
  discoverBridgeUrl,
  pushHerdrTerminalToKettu,
  syncAllKettuSessions,
  syncKettuSessionToHerdr,
} from '../mods/kettu-sync/bridge.js'

test('format helpers validate loopback URLs, map agents, and filter sessions', () => {
  assert.equal(normalizeBridgeUrl('http://127.0.0.1:52113/abc/'), 'http://127.0.0.1:52113/abc')
  assert.equal(normalizeBridgeUrl('http://localhost:8080/sec'), 'http://localhost:8080/sec')
  assert.equal(normalizeBridgeUrl('https://evil.example.com/sec'), null)
  assert.equal(normalizeBridgeUrl('not-a-url'), null)

  assert.equal(safeFileSlug('ks/1:abc def'), 'ks-1-abc-def')

  const installed = [
    { key: 'claude', installed: true, run: ['my-claude'] },
    { key: 'codex', installed: false, run: ['codex'] },
  ]
  assert.deepEqual(mapKettuAgentToCli('claude-code~work', installed), ['my-claude'])
  assert.deepEqual(mapKettuAgentToCli('codex', installed), ['codex'])
  assert.equal(mapKettuAgentToCli('unknown-custom', installed), null)

  assert.equal(statusColorKey('running', 'none'), 'working')
  assert.equal(statusColorKey('ready', 'permission'), 'blocked')
  assert.equal(statusColorKey('ready', 'unread'), 'done')
  assert.equal(statusLabel('failed', 'error'), 'Error')
  assert.equal(formatAgo(1000, 1000 + 125000), '2m')

  const md = buildHandoffMarkdown(
    { id: 's1', title: 'API fix', agent: 'codex', projectPath: '/repo/a', branch: 'feat', updatedAt: 1700000000000 },
    [{ number: 1, user: 'Fix bug', assistant: 'Fixed.' }],
  )
  assert.match(md, /# API fix/)
  assert.match(md, /Fixed\./)
  assert.match(buildHandoffTask({ title: 'API fix' }, '/tmp/handoff.md'), /\/tmp\/handoff\.md/)

  const spaces = [
    { id: 'sp1', folder: '/repo', machine: null },
    { id: 'sp2', folder: '/repo/app', machine: null },
    { id: 'sp3', folder: '/repo/app', machine: 'vps' },
  ]
  assert.equal(findMatchingSpace(spaces, '/repo/app/src').id, 'sp2')
  assert.equal(findMatchingSpace(spaces, '/other'), null)

  const filtered = filterKettuSessions(
    [
      { id: '1', title: 'Auth refactor', projectName: 'web', agent: 'claude-code' },
      { id: '2', title: 'DB backup', projectName: 'ops', agent: 'codex' },
    ],
    'auth',
  )
  assert.equal(filtered.length, 1)
  assert.equal(filtered[0].id, '1')
})

test('discoverBridgeUrl prefers saved URL then falls back to pairing file', async () => {
  const fromSaved = await discoverBridgeUrl({
    getSavedUrl: () => 'http://127.0.0.1:9001/saved/',
    appHome: () => '/home/u/.config/herdr-app',
    readTextFile: async () => JSON.stringify({ url: 'http://127.0.0.1:9002/file' }),
  })
  assert.equal(fromSaved, 'http://127.0.0.1:9001/saved')

  const fromFile = await discoverBridgeUrl({
    getSavedUrl: () => '',
    appHome: () => '/home/u/.config/herdr-app',
    readTextFile: async () => JSON.stringify({ url: 'http://127.0.0.1:9002/file' }),
  })
  assert.equal(fromFile, 'http://127.0.0.1:9002/file')
})

test('syncKettuSessionToHerdr focuses live bound terminal or opens tab and records binding', async () => {
  const ran = []
  const notes = []
  const focusedRes = await syncKettuSessionToHerdr(
    { id: 'ks-1', title: 'Live one' },
    'http://127.0.0.1:9999/sec',
    {
      terminals: () => [{ address: 't7', state: 'live', labels: { 'kettu.session': 'ks-1' } }],
      run: (cmd, args) => ran.push({ cmd, args }),
      notify: (n) => notes.push(n),
    },
  )
  assert.equal(focusedRes.reused, true)
  assert.equal(focusedRes.address, 't7')
  assert.equal(ran[0].cmd, 'pane.focus')

  const written = []
  const hcCalls = []
  const posted = []
  const runCalls = []
  let lsCount = 0
  const syncRes = await syncKettuSessionToHerdr(
    { id: 'ks-2', title: 'New sync', projectPath: '/repo/app', agent: 'claude-code' },
    'http://127.0.0.1:9999/sec',
    {
      appHome: () => '/home/u/.config/herdr-app',
      readTextFile: async () => null,
      writeTextFile: async (p, text) => { written.push({ p, text }) },
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      knownAgents: async () => [{ key: 'claude', installed: true, run: ['claude'] }],
      spaces: () => [{ id: 'sp-app', folder: '/repo/app', machine: null }],
      terminals: () => [],
      hc: async (args) => {
        hcCalls.push(args)
        if (args[0] === 'ls') {
          lsCount += 1
          return {
            code: 0,
            stdout: JSON.stringify({
              terminals: lsCount === 1 ? [{ address: 't1', state: 'live' }] : [{ address: 't1', state: 'live' }, { address: 't2', state: 'live' }],
            }),
            stderr: '',
          }
        }
        return { code: 0, stdout: '', stderr: '' }
      },
      run: (cmd, args) => runCalls.push({ cmd, args }),
      fetch: async (url, opts) => {
        if (url.endsWith('/transcript')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              session: { id: 'ks-2', title: 'New sync', projectPath: '/repo/app', agent: 'claude-code' },
              turns: [{ number: 1, user: 'Hi', assistant: 'Hello' }],
            }),
          }
        }
        if (url.endsWith('/bindings')) {
          posted.push(JSON.parse(opts.body))
          return { ok: true, status: 200, json: async () => ({ ok: true }) }
        }
        return { ok: false, status: 404, text: async () => 'not found' }
      },
      notify: (n) => notes.push(n),
    },
  )
  assert.equal(syncRes.reused, false)
  assert.equal(syncRes.address, 't2')
  assert.equal(written.length, 1)
  assert.equal(runCalls[0].cmd, 'tab.new')
  assert.equal(runCalls[0].args.space, 'sp-app')
  assert.ok(hcCalls.some((c) => c[0] === 'label' && c[1] === 't2' && c[2] === 'kettu.session=ks-2'))
  assert.equal(posted[0].kettuSessionId, 'ks-2')
  assert.equal(posted[0].herdrAddress, 't2')
})

test('pushHerdrTerminalToKettu and syncAllKettuSessions work against bridge', async () => {
  const notes = []
  const pushed = await pushHerdrTerminalToKettu(
    { address: 't3', title: 'Refactor' },
    'http://127.0.0.1:9999/sec',
    {
      fetch: async (url, opts) => {
        assert.match(url, /\/import-from-herdr$/)
        assert.equal(JSON.parse(opts.body).address, 't3')
        return { ok: true, status: 200, json: async () => ({ reused: false, session: { id: 'ks-3', title: 'Refactor' } }) }
      },
      notify: (n) => notes.push(n),
    },
  )
  assert.equal(pushed.session.id, 'ks-3')

  const synced = await syncAllKettuSessions(
    [
      { id: 'already', archived: false, herdrAddress: 't1' },
      { id: 'archived', archived: true },
    ],
    'http://127.0.0.1:9999/sec',
    {
      terminals: () => [{ address: 't1', state: 'live', labels: {} }],
      fetch: async () => { throw new Error('should not be called') },
    },
  )
  assert.equal(synced.length, 0)
})
