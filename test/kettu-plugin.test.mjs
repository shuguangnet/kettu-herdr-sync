import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { loadPlugin } from '@kettuai/plugin-api/testing'

const PLUGIN_DIR = path.resolve(import.meta.dirname, '..')

const makeSession = (overrides = {}) => ({
  id: 'ks-1',
  title: 'Refactor auth module',
  project: '/repo/alpha',
  projectPath: '/repo/alpha',
  projectKey: 'proj-alpha',
  projectName: 'alpha',
  agent: 'claude-code',
  state: 'ready',
  doing: null,
  parentId: null,
  createdAt: 1700000000000,
  updatedAt: 1700000100000,
  archived: false,
  origin: 'user',
  model: 'claude-sonnet-4',
  effort: 'high',
  mode: 'auto',
  branch: 'main',
  pullRequests: [],
  attention: 'none',
  waiting: 0,
  ...overrides,
})

const makeHerdrTerm = (overrides = {}) => ({
  address: 't1a',
  state: 'live',
  cwd: '/repo/alpha',
  turn: 4,
  agent: 'claude-code',
  where: 'alpha / 1',
  title: 'Fix login redirect',
  reported: true,
  status: { app: 'claude-code', state: 'done', title: 'Fix login redirect', msg: 'All tests pass' },
  labels: { where: 'alpha / 1' },
  foreground: { name: 'claude', pid: 12345 },
  ...overrides,
})

function createMockProcessRun({ terms = [makeHerdrTerm()], lsFail = false, readText = 'Hello from Herdr\nDone.' } = {}) {
  const calls = []
  const handler = async (prog) => {
    calls.push(prog)
    if (prog.command === 'node' && prog.args?.[0] === '-e') {
      // Pairing file or handoff writer: succeed without touching real disk in unit tests.
      if (prog.input && prog.input.includes('"url"')) {
        return { exitCode: 0, stdout: '/home/test/.config/herdr-app/kettu-sync-bridge.json', stderr: '' }
      }
      if (prog.args.length >= 3 && prog.args[2] === '12345') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ sessionId: 'claude-uuid-1', name: 'Fix login redirect', excerpt: '## User\nhi' }),
          stderr: '',
        }
      }
      return { exitCode: 0, stdout: '/home/test/.config/herdr-app/data/kettu-sync/handoff-ks-1.md', stderr: '' }
    }
    if (prog.command === 'herdr-core' || prog.command === 'hc') {
      const sub = prog.args?.[0]
      if (sub === 'ls') {
        if (lsFail) return { exitCode: 1, stdout: '', stderr: 'daemon not running' }
        return { exitCode: 0, stdout: JSON.stringify({ terminals: terms }), stderr: '' }
      }
      if (sub === 'get') {
        const addr = prog.args?.[1]
        const found = terms.find((t) => t.address === addr)
        if (!found) return { exitCode: 1, stdout: '', stderr: 'not found' }
        return { exitCode: 0, stdout: JSON.stringify(found), stderr: '' }
      }
      if (sub === 'read') {
        return { exitCode: 0, stdout: JSON.stringify({ text: readText }), stderr: '' }
      }
      if (sub === 'label') {
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      if (sub === 'run') {
        return { exitCode: 0, stdout: JSON.stringify({ address: 't9z' }), stderr: '' }
      }
    }
    if (prog.command === 'herdr-app') {
      if (prog.args?.[0] === 'ls') return { exitCode: 1, stdout: '', stderr: 'no window' }
      if (prog.args?.[0] === 'do') return { exitCode: 0, stdout: JSON.stringify({ terminal: 't8x' }), stderr: '' }
    }
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  return { handler, calls }
}

const flush = () => new Promise((r) => setTimeout(r, 30))

test('herdr-sessions view renders live terminals in en and zh-CN', async () => {
  const proc = createMockProcessRun()
  const plugin = loadPlugin(PLUGIN_DIR, {
    sessions: [makeSession()],
    workspace: {
      projects: [{ projectKey: 'proj-alpha', projectName: 'alpha', projectPath: '/repo/alpha', missing: false, pinned: false, archived: false, lastActivityAt: 0 }],
      agents: [{ id: 'claude-code', name: 'Claude Code', harness: 'claude-code', state: 'ready', version: '2.0', default: true }],
    },
    processRun: proc.handler,
  })
  await flush()

  const enView = await plugin.hook('view.data', { view: 'herdr-sessions', params: {}, locale: 'en' })
  assert.equal(enView.refreshSeconds, 15)
  const tabsEn = enView.blocks.find((b) => b.type === 'tabs')
  assert.ok(tabsEn)
  const listEn = tabsEn.tabs[0].blocks[0]
  assert.equal(listEn.rows.length, 1)
  assert.equal(listEn.rows[0].id, 't1a')
  assert.equal(listEn.rows[0].actions[0].label, 'Import to Kettu')

  const zhView = await plugin.hook('view.data', { view: 'herdr-sessions', params: {}, locale: 'zh-CN' })
  const tabsZh = zhView.blocks.find((b) => b.type === 'tabs')
  assert.equal(tabsZh.tabs[0].label, 'Herdr 会话')
  assert.equal(tabsZh.tabs[0].blocks[0].rows[0].actions[0].label, '导入到 Kettu')
})

test('herdr-sessions view handles empty and error states gracefully', async () => {
  const emptyProc = createMockProcessRun({ terms: [] })
  const emptyPlugin = loadPlugin(PLUGIN_DIR, { processRun: emptyProc.handler })
  await flush()
  const emptyView = await emptyPlugin.hook('view.data', { view: 'herdr-sessions', params: {}, locale: 'en' })
  const emptyTabs = emptyView.blocks.find((b) => b.type === 'tabs')
  assert.equal(emptyTabs.tabs[0].blocks[0].rows.length, 0)

  const errProc = createMockProcessRun({ lsFail: true })
  const errPlugin = loadPlugin(PLUGIN_DIR, { processRun: errProc.handler })
  await flush()
  const errView = await errPlugin.hook('view.data', { view: 'herdr-sessions', params: {}, locale: 'en' })
  const notice = errView.blocks.find((b) => b.type === 'notice')
  assert.ok(notice)
  assert.match(notice.text, /daemon not running/)
})

test('herdr-detail view renders metadata, form, and ANSI-stripped preview', async () => {
  const proc = createMockProcessRun({ readText: '\x1b[32mGreen output\x1b[0m\nReady' })
  const plugin = loadPlugin(PLUGIN_DIR, {
    workspace: {
      agents: [{ id: 'claude-code', name: 'Claude Code', harness: 'claude-code', state: 'ready', version: '2.0', default: true }],
    },
    processRun: proc.handler,
  })
  await flush()
  const detail = await plugin.hook('view.data', { view: 'herdr-detail', params: { address: 't1a' }, locale: 'en' })
  const code = detail.blocks.find((b) => b.type === 'code')
  assert.ok(code)
  assert.equal(code.code, 'Green output\nReady')
  const form = detail.blocks.find((b) => b.type === 'form')
  assert.equal(form.id, 'import-options')
})

test('view.action imports Herdr session, reuses binding, and syncs delta', async () => {
  const proc = createMockProcessRun()
  const plugin = loadPlugin(PLUGIN_DIR, {
    sessions: [makeSession()],
    workspace: {
      projects: [{ projectKey: 'proj-alpha', projectName: 'alpha', projectPath: '/repo/alpha', missing: false, pinned: false, archived: false, lastActivityAt: 0 }],
      agents: [{ id: 'claude-code', name: 'Claude Code', harness: 'claude-code', state: 'ready', version: '2.0', default: true }],
    },
    sessionsStart: async (opts) => makeSession({ id: 'ks-new', title: opts.title, projectPath: opts.project, agent: opts.agent }),
    sessionsSend: async ({ id }) => ({ id, delivered: 'sent' }),
    processRun: proc.handler,
  })
  await flush()

  // First import creates a session and saves binding + label.
  const first = await plugin.hook('view.action', { view: 'herdr-sessions', action: 'import:t1a', locale: 'en' })
  assert.match(first.notice, /Imported t1a/)
  const started = plugin.sessionActions.find((a) => a.call === 'sessions.start')
  assert.ok(started)
  assert.equal(started.options.project, '/repo/alpha')
  assert.equal(started.options.agent, 'claude-code')
  assert.ok(proc.calls.some((c) => c.args?.[0] === 'label' && c.args?.[1] === 't1a'))

  // Wait: add ks-new to fake sessions list? Fake harness returns sessionsStart only when calling start;
  // check bindings directly in storage.
  const bindings = plugin.storage.get('bindings')
  assert.equal(bindings['ks-new'].herdrAddress, 't1a')

  // Delta sync sends latest output to the bound Kettu session.
  const delta = await plugin.hook('view.action', { view: 'herdr-sessions', action: 'delta:t1a', locale: 'en' })
  assert.match(delta.notice, /Synced latest output/)
  assert.ok(plugin.sessionActions.some((a) => a.call === 'sessions.send' && a.options.id === 'ks-new'))
})

test('import requests projects.add when cwd is unregistered and falls back if declined', async () => {
  const proc = createMockProcessRun({ terms: [makeHerdrTerm({ cwd: '/repo/newproj' })] })
  const plugin = loadPlugin(PLUGIN_DIR, {
    workspace: {
      projects: [],
      agents: [{ id: 'claude-code', name: 'Claude Code', harness: 'claude-code', state: 'ready', version: '2.0', default: true }],
    },
    projectsAdd: async () => ({ outcome: 'declined', added: false, project: null }),
    sessionsStart: async (opts) => makeSession({ id: 'ks-fallback', title: opts.title }),
    processRun: proc.handler,
  })
  await flush()

  await plugin.hook('view.action', { view: 'herdr-sessions', action: 'import:t1a', locale: 'en' })
  assert.equal(plugin.projectAdditions.length, 1)
  assert.equal(plugin.projectAdditions[0].path, '/repo/newproj')
  const started = plugin.sessionActions.find((a) => a.call === 'sessions.start')
  assert.ok(started)
  assert.equal(started.options.project, undefined)

  // Also verify accepted projectsAdd returns its canonical path.
  const procAccepted = createMockProcessRun({ terms: [makeHerdrTerm({ cwd: '/repo/accepted' })] })
  const pluginAccepted = loadPlugin(PLUGIN_DIR, {
    workspace: { projects: [], agents: [] },
    projectsAdd: async () => ({ outcome: 'added', added: true, project: { path: '/repo/accepted', name: 'accepted', projectKey: 'k', projectName: 'accepted' } }),
    sessionsStart: async (opts) => makeSession({ id: 'ks-acc', title: opts.title, projectPath: opts.project }),
    processRun: procAccepted.handler,
  })
  await flush()
  await pluginAccepted.hook('view.action', { view: 'herdr-sessions', action: 'import:t1a', locale: 'en' })
  const startedAccepted = pluginAccepted.sessionActions.find((a) => a.call === 'sessions.start')
  assert.equal(startedAccepted.options.project, '/repo/accepted')

  // Also verify declined throws gracefully when projectsAdd rejects.
  const proc2 = createMockProcessRun({ terms: [makeHerdrTerm({ cwd: '/repo/reject' })] })
  const plugin2 = loadPlugin(PLUGIN_DIR, {
    workspace: { projects: [], agents: [] },
    projectsAdd: async () => { throw new Error('User declined') },
    sessionsStart: async (opts) => makeSession({ id: 'ks-noproj', title: opts.title }),
    processRun: proc2.handler,
  })
  await flush()
  await plugin2.hook('view.action', { view: 'herdr-sessions', action: 'import:t1a', locale: 'en' })
  const started2 = plugin2.sessionActions.find((a) => a.call === 'sessions.start')
  assert.equal(started2.options.project, undefined)
})

test('slot.run send-to-herdr opens tab or falls back to hc run', async () => {
  const proc = createMockProcessRun()
  const plugin = loadPlugin(PLUGIN_DIR, {
    sessions: [makeSession()],
    turns: {
      'ks-1': [{ number: 1, agent: 'claude-code', user: 'hi', assistant: 'hello' }],
    },
    processRun: proc.handler,
  })
  await flush()

  const res = await plugin.hook('slot.run', {
    slot: 'menu.item',
    id: 'send-to-herdr',
    locale: 'en',
    session: makeSession(),
  })
  assert.match(res.notice, /Opened in Herdr App/)
  assert.ok(proc.calls.some((c) => c.command === 'herdr-app' && c.args?.[0] === 'do' && c.args?.[1] === 'tab.new'))
})

test('bridge listener serves health, sessions, transcript, herdr, bindings, changes, import, send, and 404', async () => {
  const proc = createMockProcessRun()
  const plugin = loadPlugin(PLUGIN_DIR, {
    sessions: [makeSession()],
    turns: {
      'ks-1': [{ number: 1, agent: 'claude-code', user: 'Plan?', assistant: 'Here is the plan.' }],
    },
    workspace: {
      projects: [{ projectKey: 'proj-alpha', projectName: 'alpha', projectPath: '/repo/alpha', missing: false, pinned: false, archived: false, lastActivityAt: 0 }],
      agents: [{ id: 'claude-code', name: 'Claude Code', harness: 'claude-code', state: 'ready', version: '2.0', default: true }],
    },
    sessionsStart: async (opts) => makeSession({ id: 'ks-from-http', title: opts.title }),
    sessionsSend: async ({ id }) => ({ id, delivered: 'queued' }),
    processRun: proc.handler,
  })
  await flush()

  assert.ok(plugin.listening.has('Herdr Sync Bridge'))
  // Bridge URL must never appear in plugin logs or status lines.
  const bridgeUrl = plugin.listening.get('Herdr Sync Bridge').url
  assert.ok(!plugin.logs.some((l) => l.text.includes(bridgeUrl)))
  assert.ok(!plugin.statuses.some((s) => s && s.includes(bridgeUrl)))

  const health = await plugin.request('Herdr Sync Bridge', { method: 'GET', path: '/health' })
  assert.equal(health.status, 200)
  assert.equal(JSON.parse(health.body).ok, true)

  const sessions = await plugin.request('Herdr Sync Bridge', { method: 'GET', path: '/sessions' })
  assert.equal(sessions.status, 200)
  assert.equal(JSON.parse(sessions.body).sessions[0].id, 'ks-1')

  const tr = await plugin.request('Herdr Sync Bridge', { method: 'GET', path: '/sessions/ks-1/transcript' })
  assert.equal(tr.status, 200)
  assert.match(JSON.parse(tr.body).handoffMarkdown, /Here is the plan/)

  const herdr = await plugin.request('Herdr Sync Bridge', { method: 'GET', path: '/herdr' })
  assert.equal(herdr.status, 200)
  assert.equal(JSON.parse(herdr.body).terminals[0].address, 't1a')

  const postBind = await plugin.request('Herdr Sync Bridge', {
    method: 'POST',
    path: '/bindings',
    body: { kettuSessionId: 'ks-1', herdrAddress: 't2b', title: 'Refactor', cwd: '/repo/alpha', agent: 'claude-code' },
  })
  assert.equal(postBind.status, 200)

  const binds = await plugin.request('Herdr Sync Bridge', { method: 'GET', path: '/bindings' })
  assert.equal(JSON.parse(binds.body).bindings['ks-1'].herdrAddress, 't2b')

  const changes = await plugin.request('Herdr Sync Bridge', { method: 'GET', path: '/changes?since=0&waitMs=50' })
  assert.equal(changes.status, 200)
  assert.ok(JSON.parse(changes.body).seq >= 1)

  const imp = await plugin.request('Herdr Sync Bridge', {
    method: 'POST',
    path: '/import-from-herdr',
    body: { address: 't1a' },
  })
  assert.equal(imp.status, 200)
  assert.equal(JSON.parse(imp.body).session.id, 'ks-from-http')

  const send = await plugin.request('Herdr Sync Bridge', {
    method: 'POST',
    path: '/sessions/ks-1/send',
    body: { text: 'Continue please' },
  })
  assert.equal(send.status, 200)
  assert.equal(JSON.parse(send.body).delivered, 'queued')

  const miss = await plugin.request('Herdr Sync Bridge', { method: 'GET', path: '/does-not-exist' })
  assert.equal(miss.status, 404)
})
