// @ts-check
/// <reference types="@kettuai/plugin-api" />

// Kettu plugin for bidirectional session sync with Herdr App.
// Runs inside Kettu's QuickJS sandbox: no require/import, no Node.js builtins, no URL global.

/** @typedef {Record<string, any>} AnyRec */
/** @typedef {{
 *   kettuSessionId: string,
 *   herdrAddress: string,
 *   title: string,
 *   cwd: string,
 *   agent: string,
 *   lastTurn: number,
 *   lastSyncedAt: number,
 *   source: 'kettu' | 'herdr'
 * }} Binding */

const PLUGIN_VERSION = '0.1.0'
const BINDINGS_STORAGE_KEY = 'bindings'
const BRIDGE_LISTENER_NAME = 'Herdr Sync Bridge'
const WATCH_DEBOUNCE_MS = 300
const LONG_POLL_MAX_MS = 15000
const MAX_PROMPT_CHARS = 90000
const MAX_PREVIEW_CHARS = 24000
const MAX_TRANSCRIPT_TURNS = 30
const BACKOFF_MS = [2000, 5000, 15000, 30000]
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g

const AGENT_HARNESS_MAP = {
  'claude-code': 'claude-code',
  claude: 'claude-code',
  codex: 'codex',
  'codex-cli': 'codex',
  antigravity: 'antigravity',
  agy: 'antigravity',
  opencode: 'opencode',
  pi: 'pi',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  droid: 'droid',
}

const AGENT_CLI_FALLBACK = {
  'claude-code': ['claude'],
  codex: ['codex'],
  antigravity: ['agy'],
  opencode: ['opencode'],
  pi: ['pi'],
  gemini: ['gemini'],
  droid: ['droid'],
}

// Runtime state (reset on script reload).
/** @type {AnyRec[]} */
let herdrTerminals = []
/** @type {AnyRec[]} */
let herdrAppSpaces = []
/** @type {number} */
let herdrLastUpdatedAt = 0
/** @type {string | null} */
let herdrError = null
/** @type {string | null} */
let activeHcBin = null
/** @type {boolean} */
let herdrAvailable = false

/** @type {number} */
let currentSeq = 1
/** @type {{ handle: string, url: string, port: number } | null} */
let bridge = null
/** @type {string | null} */
let bridgeError = null
/** @type {string | null} */
let pairingFilePath = null
/** @type {string | null} */
let pairingWarning = null

/** @type {string | null} */
let watcherId = null
/** @type {string} */
let watcherLineBuf = ''
/** @type {number} */
let watcherRetry = 0
/** @type {ReturnType<typeof setTimeout> | null} */
let watcherReconnectTimer = null
/** @type {ReturnType<typeof setTimeout> | null} */
let refreshDebounceTimer = null
/** @type {Promise<void> | null} */
let refreshInFlight = null
/** @type {boolean} */
let initialized = false

/** @type {Set<() => void>} */
const changeWaiters = new Set()
/** @type {Set<string>} */
const sseClients = new Set()

/** @param {string} str */
function stripAnsi(str) {
  return String(str || '').replace(ANSI_RE, '')
}

/** @param {string} id */
function safeSlug(id) {
  return (
    String(id || 'session')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'session'
  )
}

/** @param {string} s @param {number} max */
function clampText(s, max) {
  const str = String(s || '')
  if (str.length <= max) return str
  return str.slice(0, Math.max(0, max - 1)) + '…'
}

/** @param {string} p */
function normalizePath(p) {
  if (!p) return ''
  let out = String(p).trim().replace(/\\/g, '/')
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1)
  return out
}

/** @param {string} p */
function basename(p) {
  const n = normalizePath(p)
  if (!n) return ''
  const idx = n.lastIndexOf('/')
  return idx >= 0 ? n.slice(idx + 1) : n
}

/** @param {string} raw @returns {AnyRec | null} */
function tryParseJson(raw) {
  try {
    const val = JSON.parse(raw)
    return val && typeof val === 'object' ? /** @type {AnyRec} */ (val) : null
  } catch {
    return null
  }
}

/** @param {Record<string, any> | undefined} query @param {string} key */
function queryFlag(query, key) {
  const v = query ? query[key] : undefined
  if (Array.isArray(v)) return v[0]
  return v
}

/** @param {number} ms */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms, undefined))
}

/** @param {string} locale */
function isZh(locale) {
  return String(locale || '').toLowerCase().startsWith('zh')
}

/** @param {string} locale @param {string} en @param {string} zh */
function L(locale, en, zh) {
  return isZh(locale) ? zh : en
}

/**
 * Safely reads a declared plugin setting with fallback.
 * @template T
 * @param {string} key
 * @param {T} fallback
 * @returns {Promise<T>}
 */
async function getSetting(key, fallback) {
  try {
    const val = await kettu.call('settings.get', key)
    if (val === null || val === undefined || val === '') return fallback
    return /** @type {T} */ (val)
  } catch {
    return fallback
  }
}

/** @returns {Promise<Record<string, Binding>>} */
async function readBindings() {
  try {
    const raw = await kettu.call('storage.get', BINDINGS_STORAGE_KEY)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return /** @type {Record<string, Binding>} */ ({ ...raw })
    }
  } catch {
    // ignore storage errors
  }
  return {}
}

/** @param {Record<string, Binding>} map */
async function writeBindings(map) {
  await kettu.call('storage.set', BINDINGS_STORAGE_KEY, map)
}

/**
 * Saves or updates a binding keyed by Kettu session ID and removes any stale binding on the same Herdr address.
 * @param {Binding} binding
 */
async function saveBinding(binding) {
  const map = await readBindings()
  for (const key of Object.keys(map)) {
    if (key !== binding.kettuSessionId && map[key]?.herdrAddress === binding.herdrAddress) {
      delete map[key]
    }
  }
  map[binding.kettuSessionId] = binding
  await writeBindings(map)
  bumpSeq('binding')
  return binding
}

/** @param {string} kettuSessionId */
async function removeBinding(kettuSessionId) {
  const map = await readBindings()
  if (map[kettuSessionId]) {
    delete map[kettuSessionId]
    await writeBindings(map)
    bumpSeq('binding')
  }
}

/** @param {Record<string, Binding>} map @param {string} address */
function findBindingByHerdr(map, address) {
  for (const key of Object.keys(map)) {
    const b = map[key]
    if (b && b.herdrAddress === address) return b
  }
  return null
}

/** @param {string} reason */
function bumpSeq(reason) {
  currentSeq += 1
  const waiters = Array.from(changeWaiters)
  changeWaiters.clear()
  for (const fn of waiters) {
    try {
      fn()
    } catch {
      // ignore waiter errors
    }
  }
  broadcastSse({ seq: currentSeq, reason, at: Date.now() })
}

/** @param {AnyRec} payload */
function broadcastSse(payload) {
  if (sseClients.size === 0) return
  const line = `data: ${JSON.stringify(payload)}\n\n`
  for (const id of Array.from(sseClients)) {
    kettu.call('network.write', id, line).catch(() => {
      sseClients.delete(id)
    })
  }
}

/**
 * Runs herdr-core (configured binary, falling back to `hc`).
 * @param {string[]} args
 * @param {{ timeoutMs?: number, input?: string }} [opts]
 */
async function runHc(args, opts) {
  const configured = await getSetting('herdrCoreBin', 'herdr-core')
  const candidates = activeHcBin
    ? [activeHcBin]
    : configured === 'hc'
      ? ['hc']
      : [configured, 'hc']
  let lastErr = null
  for (const bin of candidates) {
    try {
      const res = await kettu.call('process.run', {
        command: bin,
        args,
        timeoutMs: opts?.timeoutMs ?? 15000,
        ...(opts?.input !== undefined ? { input: opts.input } : {}),
      })
      activeHcBin = bin
      return res
    } catch (err) {
      lastErr = err
      if (activeHcBin === bin) activeHcBin = null
    }
  }
  throw lastErr || new Error('herdr-core (hc) is not available')
}

/** @param {string} appName */
function normalizeHarnessName(appName) {
  const raw = String(appName || '').trim().toLowerCase()
  if (!raw) return ''
  const base = raw.includes('~') ? raw.slice(0, raw.indexOf('~')) : raw
  return AGENT_HARNESS_MAP[/** @type {keyof typeof AGENT_HARNESS_MAP} */ (base)] || base
}

/** @param {AnyRec} term */
function isAgentTerminal(term) {
  if (term?.status && typeof term.status === 'object' && term.status.state) return true
  const app = term?.status?.app || term?.report?.app || term?.foreground?.name || term?.agent || ''
  const normalized = normalizeHarnessName(app)
  return Boolean(
    normalized &&
      normalized !== 'bash' &&
      normalized !== 'zsh' &&
      normalized !== 'sh' &&
      normalized !== 'fish' &&
      normalized !== 'nu' &&
      normalized !== 'shell',
  )
}

/** @param {AnyRec} term */
function terminalStatusState(term) {
  if (term?.state && term.state !== 'live') return 'exited'
  const raw =
    (term?.status && typeof term.status === 'object' ? term.status.state : term?.status) || ''
  if (raw === 'working' || raw === 'blocked' || raw === 'error' || raw === 'done' || raw === 'idle') {
    return raw
  }
  return isAgentTerminal(term) ? 'idle' : 'shell'
}

/** @param {AnyRec} term */
function terminalDisplayTitle(term) {
  const candidates = [
    term?.status?.title,
    term?.title,
    term?.name,
    term?.labels?.where,
    term?.foreground?.name,
    term?.address,
  ]
  for (const c of candidates) {
    const cleaned = String(c || '').replace(/\s+/g, ' ').trim()
    if (cleaned) return clampText(cleaned, 120)
  }
  return String(term?.address || 'terminal')
}

/** Refreshes the cached Herdr terminals & optional herdr-app spaces snapshot. */
async function refreshHerdrSnapshot() {
  if (refreshInFlight) return refreshInFlight
  const task = (async () => {
    try {
      const lsRes = await runHc(['ls', '--all', '--json'], { timeoutMs: 12000 })
      if (lsRes.exitCode !== 0) {
        herdrAvailable = false
        herdrError = (lsRes.stderr || lsRes.stdout || `exit ${lsRes.exitCode}`).trim()
        return
      }
      const parsed = tryParseJson(lsRes.stdout)
      const list = Array.isArray(parsed?.terminals) ? parsed.terminals : []
      const enriched = []
      for (const item of list) {
        const addr = String(item?.address || '')
        if (!addr) continue
        let detail = item
        if (item.state === 'live') {
          try {
            const getRes = await runHc(['get', addr, '--json'], { timeoutMs: 5000 })
            if (getRes.exitCode === 0) {
              const d = tryParseJson(getRes.stdout)
              if (d) detail = { ...item, ...d }
            }
          } catch {
            // keep summary item
          }
        }
        enriched.push({
          address: addr,
          state: detail.state || 'live',
          cwd: detail.cwd || '',
          where: detail.labels?.where || item.where || '',
          title: terminalDisplayTitle(detail),
          rawTitle: detail.title || '',
          app: detail.status?.app || detail.agent || detail.foreground?.name || '',
          harness: normalizeHarnessName(
            detail.status?.app || detail.agent || detail.foreground?.name || '',
          ),
          status: terminalStatusState(detail),
          statusMessage: detail.status?.msg || '',
          statusMs: detail.status_ms || detail.created_ms || 0,
          createdMs: detail.created_ms || 0,
          turn: typeof detail.turn === 'number' ? detail.turn : 0,
          parent: detail.parent || null,
          isAgent: isAgentTerminal(detail),
          labels: detail.labels && typeof detail.labels === 'object' ? detail.labels : {},
          foreground: detail.foreground || null,
        })
      }
      herdrTerminals = enriched
      herdrAvailable = true
      herdrError = null
      herdrLastUpdatedAt = Date.now()

      // Best-effort probe of running herdr-app window (silently ignored when closed).
      try {
        const appBin = await getSetting('herdrAppBin', 'herdr-app')
        const appRes = await kettu.call('process.run', {
          command: appBin,
          args: ['ls'],
          timeoutMs: 3000,
        })
        if (appRes.exitCode === 0 && appRes.stdout.trim()) {
          const parsedApp = tryParseJson(appRes.stdout)
          if (Array.isArray(parsedApp?.spaces)) herdrAppSpaces = parsedApp.spaces
          else herdrAppSpaces = []
        } else {
          herdrAppSpaces = []
        }
      } catch {
        herdrAppSpaces = []
      }

      const liveCount = herdrTerminals.filter((t) => t.state === 'live').length
      kettu.call('ui.setBadge', 'herdr-sync', liveCount > 0 ? liveCount : null).catch(() => {})
      bumpSeq('herdr')
      kettu.call('views.refresh', { view: 'herdr-sessions' }).catch(() => {})
    } catch (err) {
      herdrAvailable = false
      herdrError = err instanceof Error ? err.message : String(err)
      kettu.call('ui.setBadge', 'herdr-sync', null).catch(() => {})
      bumpSeq('herdr-error')
    } finally {
      refreshInFlight = null
    }
  })()
  refreshInFlight = task
  return task
}

function scheduleHerdrRefresh() {
  if (refreshDebounceTimer) clearTimeout(refreshDebounceTimer)
  refreshDebounceTimer = setTimeout(() => {
    refreshDebounceTimer = null
    refreshHerdrSnapshot().catch(() => {})
  }, WATCH_DEBOUNCE_MS)
}

function scheduleWatcherReconnect() {
  if (watcherReconnectTimer) return
  const wait = BACKOFF_MS[Math.min(watcherRetry, BACKOFF_MS.length - 1)]
  watcherRetry += 1
  watcherReconnectTimer = setTimeout(() => {
    watcherReconnectTimer = null
    startHerdrWatcher().catch(() => {})
  }, wait)
}

async function startHerdrWatcher() {
  if (watcherId) return
  const configured = await getSetting('herdrCoreBin', 'herdr-core')
  const bin = activeHcBin || configured
  try {
    const started = await kettu.call('process.start', {
      command: bin,
      args: ['events', '--json'],
    })
    watcherId = started.id
    watcherLineBuf = ''
    watcherRetry = 0
    activeHcBin = bin
  } catch {
    if (!activeHcBin && bin !== 'hc') {
      try {
        const started = await kettu.call('process.start', {
          command: 'hc',
          args: ['events', '--json'],
        })
        watcherId = started.id
        watcherLineBuf = ''
        watcherRetry = 0
        activeHcBin = 'hc'
        return
      } catch {
        // fall through to reconnect timer
      }
    }
    scheduleWatcherReconnect()
  }
}

/**
 * Writes the private loopback bridge pairing file atomically with mode 0600.
 * Never passes the URL in CLI args and never logs the URL.
 * @param {{ url: string, port: number } | null} info
 */
async function syncPairingFile(info) {
  const autoPair = await getSetting('autoPairHerdr', true)
  if (!autoPair || !info) {
    pairingWarning = null
    return
  }
  const payload = JSON.stringify({
    url: info.url,
    port: info.port,
    version: PLUGIN_VERSION,
    updatedAt: Date.now(),
  })
  const script = [
    'const fs = require("fs");',
    'const os = require("os");',
    'const path = require("path");',
    'const home = process.env.HERDR_APP_HOME || path.join(os.homedir(), ".config", "herdr-app");',
    'fs.mkdirSync(home, { recursive: true });',
    'const target = path.join(home, "kettu-sync-bridge.json");',
    'const tmp = target + ".tmp-" + process.pid;',
    'let data = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", (c) => { data += c; });',
    'process.stdin.on("end", () => {',
    '  const parsed = JSON.parse(data);',
    '  fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2) + "\\n", { mode: 0o600 });',
    '  fs.chmodSync(tmp, 0o600);',
    '  fs.renameSync(tmp, target);',
    '  process.stdout.write(target);',
    '});',
  ].join('\n')
  try {
    const res = await kettu.call('process.run', {
      command: 'node',
      args: ['-e', script],
      input: payload,
      timeoutMs: 8000,
    })
    if (res.exitCode === 0) {
      pairingFilePath = res.stdout.trim() || '~/.config/herdr-app/kettu-sync-bridge.json'
      pairingWarning = null
    } else {
      pairingWarning = (res.stderr || `exit ${res.exitCode}`).trim()
    }
  } catch (err) {
    pairingWarning = err instanceof Error ? err.message : String(err)
  }
}

async function startBridge() {
  try {
    const portSetting = await getSetting('bridgePort', null)
    const opts =
      typeof portSetting === 'number' && portSetting >= 1024 && portSetting <= 65535
        ? { name: BRIDGE_LISTENER_NAME, port: Math.floor(portSetting) }
        : { name: BRIDGE_LISTENER_NAME }
    const listener = await kettu.call('network.listen', opts)
    bridge = {
      handle: listener.handle,
      url: listener.url,
      port: listener.port,
    }
    bridgeError = null
    await syncPairingFile(bridge)
  } catch (err) {
    bridge = null
    bridgeError = err instanceof Error ? err.message : String(err)
  }
}

/**
 * Best-effort read-only lookup of a running Claude Code session's native transcript metadata.
 * @param {AnyRec} term
 * @returns {Promise<{ sessionId: string, name?: string, excerpt?: string } | null>}
 */
async function readClaudeSessionMeta(term) {
  const pid = term?.foreground?.pid
  if (!pid || normalizeHarnessName(term?.app || term?.foreground?.name || '') !== 'claude-code') {
    return null
  }
  const script = [
    'const fs = require("fs");',
    'const os = require("os");',
    'const path = require("path");',
    'const pid = process.argv[1];',
    'const cwd = process.argv[2] || "";',
    'if (!/^\\d+$/.test(pid)) process.exit(0);',
    'const metaPath = path.join(os.homedir(), ".claude", "sessions", pid + ".json");',
    'if (!fs.existsSync(metaPath)) process.exit(0);',
    'const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));',
    'const out = { sessionId: meta.sessionId || "", name: meta.name || "" };',
    'const enc = cwd.replace(/[^a-zA-Z0-9]/g, "-");',
    'const dir = path.join(os.homedir(), ".claude", "projects", enc);',
    'const file = path.join(dir, out.sessionId + ".jsonl");',
    'if (out.sessionId && fs.existsSync(file)) {',
    '  const raw = fs.readFileSync(file, "utf8");',
    '  const lines = raw.trim().split("\\n").slice(-60);',
    '  const msgs = [];',
    '  for (const line of lines) {',
    '    try {',
    '      const obj = JSON.parse(line);',
    '      if (obj.isSidechain) continue;',
    '      const role = obj.type === "user" ? "User" : obj.type === "assistant" ? "Assistant" : null;',
    '      if (!role || !obj.message) continue;',
    '      const c = obj.message.content;',
    '      let text = "";',
    '      if (typeof c === "string") text = c;',
    '      else if (Array.isArray(c)) text = c.filter((p) => p && p.type === "text").map((p) => p.text).join("\\n");',
    '      text = text.trim();',
    '      if (text) msgs.push("## " + role + "\\n" + text.slice(0, 2000));',
    '    } catch {}',
    '  }',
    '  if (msgs.length > 0) out.excerpt = msgs.slice(-12).join("\\n\\n");',
    '}',
    'process.stdout.write(JSON.stringify(out));',
  ].join('\n')
  try {
    const res = await kettu.call('process.run', {
      command: 'node',
      args: ['-e', script, String(pid), String(term.cwd || '')],
      timeoutMs: 5000,
    })
    if (res.exitCode !== 0 || !res.stdout.trim()) return null
    const parsed = tryParseJson(res.stdout)
    if (!parsed || !parsed.sessionId) return null
    return {
      sessionId: String(parsed.sessionId),
      ...(parsed.name ? { name: String(parsed.name) } : {}),
      ...(parsed.excerpt ? { excerpt: String(parsed.excerpt) } : {}),
    }
  } catch {
    return null
  }
}

/**
 * Reads clean terminal text + history from herdr-core.
 * @param {string} address
 * @param {number} lines
 */
async function readTerminalText(address, lines) {
  const safeLines = Math.max(50, Math.min(1000, Math.floor(lines || 300)))
  const res = await runHc(['read', address, '--lines', String(safeLines), '--json'], {
    timeoutMs: 12000,
  })
  if (res.exitCode !== 0) {
    throw new Error((res.stderr || res.stdout || `hc read exited ${res.exitCode}`).trim())
  }
  const parsed = tryParseJson(res.stdout)
  const rawText = parsed && typeof parsed.text === 'string' ? parsed.text : res.stdout
  return stripAnsi(rawText).replace(/\r\n/g, '\n').trim()
}

/**
 * Matches a Herdr terminal's cwd to an existing Kettu project or asks the user to add one.
 * @param {string} cwd
 * @param {boolean} allowAddPrompt
 * @returns {Promise<string | null>}
 */
async function resolveProjectForCwd(cwd, allowAddPrompt) {
  const target = normalizePath(cwd)
  if (!target) return null
  try {
    const { projects } = await kettu.call('workspace.projects', { includeArchived: false })
    let best = null
    for (const p of projects || []) {
      if (!p.projectPath || p.archived || p.missing) continue
      const pp = normalizePath(p.projectPath)
      if (!pp) continue
      if (target === pp || target.startsWith(pp + '/')) {
        if (!best || pp.length > normalizePath(best).length) {
          best = p.projectPath
        }
      }
    }
    if (best) return best
  } catch {
    // continue to optional projects.add
  }

  if (!allowAddPrompt) return null
  try {
    const added = await kettu.call('projects.add', {
      path: target,
      name: basename(target) || 'Herdr Project',
      reason: 'Imported from Herdr App terminal session',
    })
    if (added?.project?.path) return added.project.path
    return null
  } catch {
    // User declined or no interactive client; import without project folder.
    return null
  }
}

/**
 * Maps a Herdr agent name to an installed Kettu agent ID.
 * @param {string} harness
 * @param {string | undefined} requestedAgent
 * @returns {Promise<string | undefined>}
 */
async function resolveKettuAgent(harness, requestedAgent) {
  const override = requestedAgent || (await getSetting('defaultAgent', ''))
  try {
    const { agents } = await kettu.call('workspace.agents')
    const ready = (agents || []).filter((a) => a.state === 'ready')
    if (override) {
      const exact = ready.find((a) => a.id === override)
      if (exact) return exact.id
    }
    if (harness) {
      const byHarness = ready.find((a) => normalizeHarnessName(a.harness) === harness)
      if (byHarness) return byHarness.id
      const byId = ready.find((a) => normalizeHarnessName(a.id) === harness)
      if (byId) return byId.id
    }
    const def = ready.find((a) => a.default)
    return def ? def.id : undefined
  } catch {
    return override || undefined
  }
}

/**
 * Checks whether a bound Kettu session still exists and is not archived.
 * @param {string} sessionId
 */
async function getValidKettuSession(sessionId) {
  try {
    const session = await kettu.call('sessions.get', sessionId)
    if (session && !session.archived) return session
  } catch {
    // gone or inaccessible
  }
  return null
}

/**
 * Builds the handoff prompt for importing a Herdr session into Kettu.
 * @param {AnyRec} term
 * @param {string} screenText
 * @param {{ sessionId: string, name?: string, excerpt?: string } | null} claudeMeta
 */
function buildImportPrompt(term, screenText, claudeMeta) {
  const lines = [
    `Imported session from Herdr App terminal \`${term.address}\`.`,
    `- Working directory: \`${term.cwd || '(unknown)'}\``,
    `- Space / Tab: ${term.where || '(unassigned)'}`,
    `- Detected agent: ${term.app || term.harness || 'shell'}`,
    `- Turn count: ${term.turn ?? 0}`,
  ]
  if (claudeMeta?.sessionId) {
    lines.push(`- Native Claude session ID: \`${claudeMeta.sessionId}\``)
  }
  if (term.statusMessage) {
    lines.push(`- Last status: ${clampText(term.statusMessage, 400)}`)
  }
  if (claudeMeta?.excerpt) {
    lines.push('', '## Recent Native Conversation Excerpt', '', clampText(claudeMeta.excerpt, 28000))
  }
  if (screenText) {
    lines.push('', '## Terminal Context', '', '```text', clampText(screenText, 45000), '```')
  }
  lines.push(
    '',
    'Please acknowledge the imported context briefly and continue from where this Herdr session left off. Do not re-run destructive commands that already completed.',
  )
  return clampText(lines.join('\n'), MAX_PROMPT_CHARS)
}

/**
 * Syncs incremental terminal output from a bound Herdr terminal into its Kettu session.
 * @param {Binding} binding
 * @param {number} [historyLines]
 */
async function syncHerdrDelta(binding, historyLines) {
  const lines = historyLines || (await getSetting('readHistoryLines', 300))
  const getRes = await runHc(['get', binding.herdrAddress, '--json'], { timeoutMs: 8000 })
  if (getRes.exitCode !== 0) {
    throw new Error(`Herdr terminal ${binding.herdrAddress} is unavailable`)
  }
  const term = tryParseJson(getRes.stdout) || { address: binding.herdrAddress }
  const screenText = await readTerminalText(binding.herdrAddress, lines)
  const msg = clampText(
    [
      `[Herdr Sync] Latest snapshot from terminal \`${binding.herdrAddress}\` (turn ${term.turn ?? 0}):`,
      '',
      '```text',
      clampText(screenText, 40000),
      '```',
    ].join('\n'),
    MAX_PROMPT_CHARS,
  )
  const sent = await kettu.call('sessions.send', {
    id: binding.kettuSessionId,
    text: msg,
  })
  const updated = await saveBinding({
    ...binding,
    lastTurn: typeof term.turn === 'number' ? term.turn : binding.lastTurn,
    lastSyncedAt: Date.now(),
  })
  return { delivered: sent.delivered, binding: updated }
}

/**
 * Imports a Herdr terminal session into Kettu (or reuses/syncs an existing binding).
 * @param {{ address: string, agent?: string, title?: string, lines?: number, forceNew?: boolean, allowProjectPrompt?: boolean }} opts
 */
async function importHerdrSession(opts) {
  const address = String(opts.address || '').trim()
  if (!address) throw new Error('Missing Herdr terminal address')

  const bindings = await readBindings()
  const existing = findBindingByHerdr(bindings, address)
  if (existing && !opts.forceNew) {
    const valid = await getValidKettuSession(existing.kettuSessionId)
    if (valid) {
      return {
        session: valid,
        binding: existing,
        reused: true,
      }
    }
    await removeBinding(existing.kettuSessionId)
  }

  const getRes = await runHc(['get', address, '--json'], { timeoutMs: 8000 })
  if (getRes.exitCode !== 0) {
    throw new Error(`Could not inspect Herdr terminal ${address}: ${(getRes.stderr || '').trim()}`)
  }
  const raw = tryParseJson(getRes.stdout)
  if (!raw) throw new Error(`Invalid JSON from hc get ${address}`)

  const term = {
    address,
    cwd: raw.cwd || '',
    where: raw.labels?.where || '',
    app: raw.status?.app || raw.agent || raw.foreground?.name || '',
    harness: normalizeHarnessName(raw.status?.app || raw.agent || raw.foreground?.name || ''),
    statusMessage: raw.status?.msg || '',
    turn: typeof raw.turn === 'number' ? raw.turn : 0,
    foreground: raw.foreground || null,
    title: terminalDisplayTitle(raw),
  }

  const lines = opts.lines || (await getSetting('readHistoryLines', 300))
  const [screenText, claudeMeta] = await Promise.all([
    readTerminalText(address, lines).catch(() => ''),
    readClaudeSessionMeta(term),
  ])

  const projectPath = await resolveProjectForCwd(term.cwd, opts.allowProjectPrompt !== false)
  const agentId = await resolveKettuAgent(term.harness, opts.agent)
  const title = clampText(opts.title || claudeMeta?.name || term.title || `Herdr ${address}`, 120)
  const prompt = buildImportPrompt(term, screenText, claudeMeta)

  const session = await kettu.call('sessions.start', {
    title,
    prompt,
    ...(projectPath ? { project: projectPath } : {}),
    ...(agentId ? { agent: agentId } : {}),
  })

  const binding = await saveBinding({
    kettuSessionId: session.id,
    herdrAddress: address,
    title: session.title || title,
    cwd: term.cwd || projectPath || '',
    agent: session.agent || agentId || '',
    lastTurn: term.turn,
    lastSyncedAt: Date.now(),
    source: 'herdr',
  })

  // Label the Herdr terminal for cross-client tracking (best effort).
  runHc(['label', address, `kettu.session=${session.id}`], { timeoutMs: 5000 }).catch(() => {})
  scheduleHerdrRefresh()

  return { session, binding, reused: false }
}

/**
 * Formats a Kettu session and its turns into Markdown for Herdr handoff.
 * @param {AnyRec} session
 * @param {AnyRec[]} turns
 */
function buildHandoffMarkdown(session, turns) {
  const header = [
    `# ${session.title || 'Untitled Kettu Session'}`,
    '',
    `- Kettu Session ID: \`${session.id}\``,
    `- Agent: ${session.agent || 'unknown'}`,
    `- Project: ${session.projectPath || session.projectName || '(none)'}`,
    ...(session.branch ? [`- Branch: \`${session.branch}\``] : []),
    `- Updated: ${new Date(session.updatedAt || Date.now()).toISOString()}`,
    '',
    '## Conversation History',
    '',
  ]
  const body = []
  for (const t of turns) {
    body.push(`### Turn ${t.number}`, '', '**User:**', '', t.user || '(empty)', '', '**Assistant:**', '', t.assistant || '(no reply)', '')
  }
  return header.concat(body).join('\n')
}

/**
 * Reads up to `maxTurns` most recent turns from a Kettu session.
 * @param {string} sessionId
 * @param {number} maxTurns
 * @param {boolean} includeTools
 */
async function readRecentTurns(sessionId, maxTurns, includeTools) {
  /** @type {AnyRec[]} */
  const collected = []
  let before = undefined
  let total = 0
  while (collected.length < maxTurns) {
    const limit = Math.min(20, maxTurns - collected.length)
    /** @type {AnyRec} */
    const readOpts = {
      id: sessionId,
      limit,
      ...(includeTools ? { tools: true, toolOutput: 2000 } : {}),
      ...(before ? { before } : {}),
    }
    /** @type {AnyRec} */
    const page = await kettu.call('sessions.read', /** @type {any} */ (readOpts))
    total = page.total
    collected.unshift(...(page.turns || []))
    if (!page.moreBefore) break
    before = page.moreBefore
  }
  return { turns: collected, total }
}

/**
 * Writes a handoff markdown file inside ~/.config/herdr-app/data/kettu-sync/.
 * @param {string} sessionId
 * @param {string} content
 */
async function writeHandoffFile(sessionId, content) {
  const slug = safeSlug(sessionId)
  const script = [
    'const fs = require("fs");',
    'const os = require("os");',
    'const path = require("path");',
    'const slug = process.argv[1];',
    'const home = process.env.HERDR_APP_HOME || path.join(os.homedir(), ".config", "herdr-app");',
    'const dir = path.join(home, "data", "kettu-sync");',
    'fs.mkdirSync(dir, { recursive: true });',
    'const target = path.join(dir, "handoff-" + slug + ".md");',
    'let data = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", (c) => { data += c; });',
    'process.stdin.on("end", () => {',
    '  fs.writeFileSync(target, data, "utf8");',
    '  process.stdout.write(target);',
    '});',
  ].join('\n')
  const res = await kettu.call('process.run', {
    command: 'node',
    args: ['-e', script, slug],
    input: content,
    timeoutMs: 8000,
  })
  if (res.exitCode !== 0) {
    throw new Error(`Failed to write handoff file: ${(res.stderr || '').trim()}`)
  }
  return res.stdout.trim()
}

/**
 * Pushes a Kettu session to Herdr App (focusing if already live, else opening tab / hc terminal).
 * @param {string} sessionId
 */
async function pushKettuSessionToHerdr(sessionId) {
  const session = await kettu.call('sessions.get', sessionId)
  if (!session) throw new Error(`No session ${sessionId}`)

  const bindings = await readBindings()
  const existing = bindings[sessionId]
  const liveByLabel = herdrTerminals.find(
    (t) => t.state === 'live' && (t.labels?.['kettu.session'] === sessionId || t.address === existing?.herdrAddress),
  )
  const appBin = await getSetting('herdrAppBin', 'herdr-app')

  if (liveByLabel) {
    try {
      await kettu.call('process.run', {
        command: appBin,
        args: ['do', 'pane.focus', '--terminal', liveByLabel.address],
        timeoutMs: 5000,
      })
    } catch {
      // Herdr window may be closed; terminal is still live in hc.
    }
    return { reused: true, address: liveByLabel.address }
  }

  const { turns } = await readRecentTurns(sessionId, MAX_TRANSCRIPT_TURNS, false)
  const md = buildHandoffMarkdown(session, turns)
  const handoffPath = await writeHandoffFile(sessionId, md)
  const harness = normalizeHarnessName(session.agent || '')
  const cli = AGENT_CLI_FALLBACK[/** @type {keyof typeof AGENT_CLI_FALLBACK} */ (harness)] || []
  const cwd = session.projectPath || ''
  const title = clampText(session.title || `Kettu ${safeSlug(sessionId).slice(0, 8)}`, 60)
  const task = `Continue synced Kettu session "${title}". Read the full conversation handoff at ${handoffPath} first, then wait for further instructions or resume cleanly.`

  // Snapshot addresses before opening so we can label the newly created terminal.
  const beforeRes = await runHc(['ls', '--json'], { timeoutMs: 6000 }).catch(() => null)
  const beforeList =
    beforeRes && beforeRes.exitCode === 0 ? tryParseJson(beforeRes.stdout)?.terminals : null
  const beforeSet = new Set(
    (Array.isArray(beforeList) ? beforeList : []).map((/** @type {AnyRec} */ t) => t.address),
  )

  let createdAddress = ''
  let openedViaApp = false
  try {
    const args = ['do', 'tab.new', '--name', title]
    if (cwd) args.push('--folder', cwd)
    if (cli.length > 0) args.push('--argv', JSON.stringify(cli))
    args.push('--task', task)
    const appRes = await kettu.call('process.run', {
      command: appBin,
      args,
      timeoutMs: 8000,
    })
    if (appRes.exitCode === 0) {
      openedViaApp = true
      const out = tryParseJson(appRes.stdout)
      if (out?.terminal) createdAddress = String(out.terminal)
    }
  } catch {
    openedViaApp = false
  }

  if (!openedViaApp) {
    const hcArgs = ['run', '--bg', '--keep', '--json', '--label', `kettu.session=${sessionId}`]
    if (cwd) hcArgs.push('--cwd', cwd)
    hcArgs.push('--')
    if (cli.length > 0) {
      hcArgs.push(...cli)
      hcArgs.push(task)
    } else {
      hcArgs.push('/bin/sh')
    }
    const hcRes = await runHc(hcArgs, { timeoutMs: 10000 })
    if (hcRes.exitCode !== 0) {
      throw new Error((hcRes.stderr || hcRes.stdout || 'Failed to launch Herdr terminal').trim())
    }
    const out = tryParseJson(hcRes.stdout)
    if (out?.address) createdAddress = String(out.address)
  }

  if (!createdAddress) {
    const afterRes = await runHc(['ls', '--json'], { timeoutMs: 6000 }).catch(() => null)
    const afterList =
      (afterRes && afterRes.exitCode === 0 ? tryParseJson(afterRes.stdout)?.terminals : []) || []
    const added = afterList.find((/** @type {AnyRec} */ t) => !beforeSet.has(t.address))
    if (added?.address) createdAddress = String(added.address)
  }

  if (createdAddress) {
    await runHc(['label', createdAddress, `kettu.session=${sessionId}`], { timeoutMs: 5000 }).catch(
      () => {},
    )
    await saveBinding({
      kettuSessionId: sessionId,
      herdrAddress: createdAddress,
      title,
      cwd,
      agent: session.agent || '',
      lastTurn: turns.length,
      lastSyncedAt: Date.now(),
      source: 'kettu',
    })
  }
  scheduleHerdrRefresh()
  return { reused: false, address: createdAddress || null, handoffPath, openedViaApp }
}

/** @param {AnyRec} s @param {Record<string, Binding>} bindings */
function enrichKettuSession(s, bindings) {
  const b = bindings[s.id] || null
  return {
    id: s.id,
    title: s.title,
    projectKey: s.projectKey ?? null,
    projectName: s.projectName ?? null,
    ...(s.projectPath ? { projectPath: s.projectPath } : {}),
    agent: s.agent,
    state: s.state,
    doing: s.doing ?? null,
    attention: s.attention ?? 'none',
    waiting: s.waiting ?? 0,
    branch: s.branch ?? null,
    model: s.model ?? null,
    updatedAt: s.updatedAt ?? 0,
    createdAt: s.createdAt ?? 0,
    archived: Boolean(s.archived),
    herdrAddress: b ? b.herdrAddress : null,
    lastSyncedAt: b ? b.lastSyncedAt : null,
    bindingSource: b ? b.source : null,
  }
}

/** @param {boolean} [includeArchived] */
async function listEnrichedKettuSessions(includeArchived) {
  const bindings = await readBindings()
  const { sessions } = await kettu.call('sessions.list', {
    limit: 100,
    ...(includeArchived ? { includeArchived: true } : {}),
  })
  return {
    sessions: (sessions || []).map((s) => enrichKettuSession(s, bindings)),
    bindings,
  }
}

/** @param {number} status @param {AnyRec} body */
function jsonResponse(status, body) {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
  }
}

/** @param {number} since @param {number} waitMs */
async function waitForChange(since, waitMs) {
  if (currentSeq > since || waitMs <= 0) return
  const clamped = Math.max(0, Math.min(LONG_POLL_MAX_MS, waitMs))
  await new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      changeWaiters.delete(finish)
      resolve(undefined)
    }
    const timer = setTimeout(finish, clamped)
    changeWaiters.add(finish)
  })
}

/**
 * Handles requests arriving on the loopback Bridge listener.
 * @param {AnyRec} req
 */
async function handleBridgeRequest(req) {
  const method = String(req.method || 'GET').toUpperCase()
  const path = String(req.path || '/')
  const query = req.query || {}

  if (method === 'GET' && path === '/health') {
    const { sessions, bindings } = await listEnrichedKettuSessions(false).catch(() => ({
      sessions: [],
      bindings: {},
    }))
    return jsonResponse(200, {
      ok: true,
      version: PLUGIN_VERSION,
      seq: currentSeq,
      herdrAvailable,
      ...(herdrError ? { herdrError } : {}),
      counts: {
        kettuSessions: sessions.length,
        herdrTerminals: herdrTerminals.filter((t) => t.state === 'live').length,
        bindings: Object.keys(bindings).length,
      },
    })
  }

  if (method === 'GET' && path === '/sessions') {
    const inc = queryFlag(query, 'includeArchived') === '1' || queryFlag(query, 'includeArchived') === 'true'
    const { sessions, bindings } = await listEnrichedKettuSessions(inc)
    return jsonResponse(200, { seq: currentSeq, sessions, bindings, updatedAt: Date.now() })
  }

  const transcriptMatch = path.match(/^\/sessions\/([^/]+)\/transcript$/)
  if (method === 'GET' && transcriptMatch) {
    const id = decodeURIComponent(transcriptMatch[1])
    const tools = queryFlag(query, 'tools') === '1'
    const session = await kettu.call('sessions.get', id)
    if (!session) return jsonResponse(404, { error: `No session ${id}` })
    const { turns, total } = await readRecentTurns(id, MAX_TRANSCRIPT_TURNS, tools)
    return jsonResponse(200, {
      session,
      turns,
      total,
      handoffMarkdown: buildHandoffMarkdown(session, turns),
    })
  }

  if (method === 'GET' && path === '/herdr') {
    const bindings = await readBindings()
    return jsonResponse(200, {
      seq: currentSeq,
      available: herdrAvailable,
      error: herdrError,
      updatedAt: herdrLastUpdatedAt,
      spaces: herdrAppSpaces,
      terminals: herdrTerminals.map((t) => ({
        ...t,
        binding: findBindingByHerdr(bindings, t.address),
      })),
      bindings,
    })
  }

  if (method === 'GET' && path === '/bindings') {
    const bindings = await readBindings()
    return jsonResponse(200, { seq: currentSeq, bindings })
  }

  if (method === 'GET' && path === '/changes') {
    const since = Number(queryFlag(query, 'since') || 0) || 0
    const waitMs = Number(queryFlag(query, 'waitMs') || 0) || 0
    await waitForChange(since, waitMs)
    const { sessions, bindings } = await listEnrichedKettuSessions(false)
    return jsonResponse(200, {
      seq: currentSeq,
      sessions,
      herdr: {
        available: herdrAvailable,
        error: herdrError,
        updatedAt: herdrLastUpdatedAt,
        terminals: herdrTerminals,
      },
      bindings,
      updatedAt: Date.now(),
    })
  }

  if (method === 'GET' && path === '/events') {
    sseClients.add(req.id)
    return {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      },
      body: `data: ${JSON.stringify({ seq: currentSeq, reason: 'connected', at: Date.now() })}\n\n`,
      more: true,
    }
  }

  if (method === 'POST' && path === '/bindings') {
    const body = tryParseJson(req.body || '')
    if (!body?.kettuSessionId || !body?.herdrAddress) {
      return jsonResponse(400, { error: 'kettuSessionId and herdrAddress are required' })
    }
    const saved = await saveBinding({
      kettuSessionId: String(body.kettuSessionId),
      herdrAddress: String(body.herdrAddress),
      title: String(body.title || ''),
      cwd: String(body.cwd || ''),
      agent: String(body.agent || ''),
      lastTurn: typeof body.lastTurn === 'number' ? body.lastTurn : 0,
      lastSyncedAt: typeof body.syncedAt === 'number' ? body.syncedAt : Date.now(),
      source: body.source === 'herdr' ? 'herdr' : 'kettu',
    })
    kettu.call('views.refresh', { view: 'herdr-sessions' }).catch(() => {})
    return jsonResponse(200, { ok: true, binding: saved, seq: currentSeq })
  }

  if (method === 'POST' && path === '/import-from-herdr') {
    const body = tryParseJson(req.body || '')
    if (!body?.address) return jsonResponse(400, { error: 'address is required' })
    const result = await importHerdrSession({
      address: String(body.address),
      agent: typeof body.agent === 'string' && body.agent ? body.agent : undefined,
      title: typeof body.title === 'string' && body.title ? body.title : undefined,
      lines: typeof body.lines === 'number' ? body.lines : undefined,
      forceNew: body.forceNew === true,
      allowProjectPrompt: true,
    })
    return jsonResponse(200, result)
  }

  const sendMatch = path.match(/^\/sessions\/([^/]+)\/send$/)
  if (method === 'POST' && sendMatch) {
    const id = decodeURIComponent(sendMatch[1])
    const body = tryParseJson(req.body || '')
    if (!body?.text) return jsonResponse(400, { error: 'text is required' })
    const delivered = await kettu.call('sessions.send', {
      id,
      text: String(body.text),
      ...(body.now === true ? { now: true } : {}),
    })
    return jsonResponse(200, delivered)
  }

  return jsonResponse(404, { error: `Unknown endpoint ${method} ${path}` })
}

/** @param {string} status @param {string} locale */
function statusBadge(status, locale) {
  switch (status) {
    case 'blocked':
    case 'error':
      return { text: L(locale, status === 'error' ? 'Error' : 'Blocked', status === 'error' ? '出错' : '阻塞'), tone: 'danger' }
    case 'working':
      return { text: L(locale, 'Working', '运行中'), tone: 'info' }
    case 'done':
      return { text: L(locale, 'Done', '已完成'), tone: 'success' }
    case 'idle':
      return { text: L(locale, 'Idle', '空闲'), tone: 'neutral' }
    case 'exited':
      return { text: L(locale, 'Exited', '已退出'), tone: 'neutral' }
    default:
      return { text: L(locale, 'Shell', '终端'), tone: 'neutral' }
  }
}

/** @param {AnyRec} t */
function groupForTerminal(t) {
  const st = t.status
  if (st === 'blocked' || st === 'error') return 'attention'
  if (st === 'working') return 'working'
  if (t.isAgent) return 'agents'
  return 'shells'
}

/** @param {string} locale */
async function buildSessionsView(locale) {
  if (!herdrLastUpdatedAt && !herdrError) {
    await refreshHerdrSnapshot()
  }
  const showShells = await getSetting('includeShellTerminals', true)
  const bindings = await readBindings()
  const visible = herdrTerminals.filter((t) => t.state === 'live' && (showShells || t.isAgent))
  const liveAgents = herdrTerminals.filter((t) => t.state === 'live' && t.isAgent)
  const bindingList = Object.values(bindings)

  const blocks = []
  if (herdrError) {
    blocks.push({
      type: 'notice',
      tone: 'warning',
      title: L(locale, 'Herdr CLI unavailable', '无法连接 Herdr CLI'),
      text: clampText(herdrError, 600),
      actions: [{ id: 'refresh', label: L(locale, 'Retry', '重试'), icon: 'reload' }],
    })
  } else if (bridgeError) {
    blocks.push({
      type: 'notice',
      tone: 'warning',
      title: L(locale, 'Local bridge failed to start', '本地桥接服务启动失败'),
      text: clampText(bridgeError, 600),
    })
  }

  blocks.push({
    type: 'stats',
    items: [
      { label: L(locale, 'Live terminals', '在线终端'), value: visible.length, icon: 'tool' },
      { label: L(locale, 'Active agents', '活跃智能体'), value: liveAgents.length, icon: 'sparkles' },
      { label: L(locale, 'Synced bindings', '双向绑定'), value: bindingList.length, icon: 'link' },
      {
        label: L(locale, 'Bridge', '本地桥接'),
        value: bridge ? `:${bridge.port}` : L(locale, 'Offline', '离线'),
        icon: 'globe',
      },
    ],
  })

  blocks.push({
    type: 'buttons',
    actions: [
      { id: 'refresh', label: L(locale, 'Refresh', '刷新'), icon: 'reload', primary: true },
      {
        id: 'sync-all-agents',
        label: L(locale, 'Import Unbound Agents', '导入全部未绑定智能体'),
        icon: 'play',
        disabled: liveAgents.filter((t) => !findBindingByHerdr(bindings, t.address)).length === 0,
      },
      {
        id: 'repair-pairing',
        label: L(locale, 'Update Herdr Pairing File', '更新 Herdr 配对文件'),
        icon: 'settings',
        disabled: !bridge,
      },
    ],
  })

  const groups = [
    { id: 'attention', title: L(locale, 'Needs Attention', '需要关注') },
    { id: 'working', title: L(locale, 'Working', '运行中') },
    { id: 'agents', title: L(locale, 'Ready Agents', '就绪智能体') },
    { id: 'shells', title: L(locale, 'Shell Terminals', '普通终端') },
  ]

  const rows = visible.map((t) => {
    const bound = findBindingByHerdr(bindings, t.address)
    const badges = [statusBadge(t.status, locale)]
    if (t.harness) badges.push({ text: t.harness, tone: 'neutral' })
    if (bound) badges.push({ text: L(locale, 'Synced', '已同步'), tone: 'success' })
    const subParts = []
    if (t.where) subParts.push(t.where)
    if (t.cwd) subParts.push(t.cwd)
    if (t.turn > 0) subParts.push(L(locale, `Turn ${t.turn}`, `第 ${t.turn} 轮`))
    const actions = bound
      ? [
          {
            id: `open:${t.address}`,
            label: L(locale, 'Open in Kettu', '在 Kettu 打开'),
            icon: 'link',
          },
          {
            id: `delta:${t.address}`,
            label: L(locale, 'Sync Latest', '增量同步'),
            icon: 'reload',
          },
          {
            id: `detail:${t.address}`,
            label: L(locale, 'Details', '详情'),
            open: { view: 'herdr-detail', params: { address: t.address } },
          },
        ]
      : [
          {
            id: `import:${t.address}`,
            label: L(locale, 'Import to Kettu', '导入到 Kettu'),
            icon: 'plus',
          },
          {
            id: `detail:${t.address}`,
            label: L(locale, 'Details', '详情'),
            open: { view: 'herdr-detail', params: { address: t.address } },
          },
        ]
    return {
      id: t.address,
      group: groupForTerminal(t),
      title: t.title,
      subtitle: clampText(subParts.join(' · '), 300),
      icon: t.isAgent ? 'sparkles' : 'code',
      badges: badges.slice(0, 4),
      end: t.address,
      actions,
    }
  })

  const bindingRows = bindingList.map((b) => ({
    id: b.kettuSessionId,
    title: b.title || b.kettuSessionId.slice(0, 8),
    subtitle: clampText(`${b.herdrAddress} · ${b.cwd || '(no folder)'}`, 300),
    icon: 'link',
    badges: [
      { text: b.source === 'herdr' ? 'Herdr → Kettu' : 'Kettu → Herdr', tone: 'info' },
      ...(b.agent ? [{ text: b.agent, tone: 'neutral' }] : []),
    ],
    actions: [
      { id: `open-session:${b.kettuSessionId}`, label: L(locale, 'Open in Kettu', '在 Kettu 打开'), icon: 'play' },
      { id: `delta:${b.herdrAddress}`, label: L(locale, 'Sync Latest', '增量同步'), icon: 'reload' },
      {
        id: `unlink:${b.kettuSessionId}`,
        label: L(locale, 'Unlink', '解除绑定'),
        icon: 'trash',
        destructive: true,
      },
    ],
  }))

  blocks.push({
    type: 'tabs',
    id: 'herdr-sync-tabs',
    tabs: [
      {
        id: 'herdr',
        label: L(locale, 'Herdr Sessions', 'Herdr 会话'),
        icon: 'list',
        blocks: [
          {
            type: 'list',
            id: 'herdr-list',
            groups,
            rows,
            empty: {
              title: L(locale, 'No live Herdr terminals', '暂无在线 Herdr 终端'),
              description: L(
                locale,
                'Start a session in Herdr App or herdr-core (hc), then click Refresh.',
                '请先在 Herdr App 或 herdr-core (hc) 中启动会话，然后点击刷新。',
              ),
            },
          },
        ],
      },
      {
        id: 'bindings',
        label: L(locale, 'Bindings', '已绑定'),
        icon: 'link',
        blocks: [
          {
            type: 'list',
            id: 'binding-list',
            rows: bindingRows,
            empty: {
              title: L(locale, 'No synced bindings yet', '暂无同步绑定'),
              description: L(
                locale,
                'Import a Herdr session or send a Kettu session to Herdr App to create a binding.',
                '从 Herdr 导入会话或将 Kettu 会话发送到 Herdr App 后会在这里记录绑定。',
              ),
            },
          },
        ],
      },
      {
        id: 'bridge',
        label: L(locale, 'Bridge', '桥接状态'),
        icon: 'globe',
        blocks: [
          {
            type: 'fields',
            title: L(locale, 'Local Loopback Bridge', '本地回环桥接'),
            items: [
              {
                label: L(locale, 'Status', '状态'),
                value: bridge ? L(locale, 'Listening', '监听中') : L(locale, 'Stopped', '未启动'),
                tone: bridge ? 'success' : 'danger',
              },
              {
                label: L(locale, 'Port', '端口'),
                value: bridge ? bridge.port : '-',
              },
              {
                label: L(locale, 'Pairing file', '配对文件'),
                value: pairingFilePath || '~/.config/herdr-app/kettu-sync-bridge.json',
                mono: true,
              },
              {
                label: L(locale, 'Herdr watcher', 'Herdr 事件监听'),
                value: watcherId ? L(locale, 'Connected', '已连接') : L(locale, 'Reconnecting', '重连中'),
                tone: watcherId ? 'success' : 'warning',
              },
              ...(pairingWarning
                ? [{ label: L(locale, 'Pairing warning', '配对警告'), value: pairingWarning, tone: 'warning' }]
                : []),
            ],
          },
          {
            type: 'text',
            muted: true,
            text: L(
              locale,
              'The secret loopback listener URL is stored only in the private mode `0600` pairing file for the Herdr App mod and is never written to logs.',
              '私密回环监听地址仅保存在权限为 `0600` 的配对文件中供 Herdr App Mod 自动读取，绝不会写入日志。',
            ),
          },
        ],
      },
    ],
  })

  return /** @type {import('@kettuai/plugin-api').PageViewData} */ (
    /** @type {unknown} */ ({ refreshSeconds: 15, blocks })
  )
}

/** @param {string} address @param {string} locale */
async function buildDetailView(address, locale) {
  const bindings = await readBindings()
  const existing = findBindingByHerdr(bindings, address)
  const cached = herdrTerminals.find((t) => t.address === address)
  let preview = ''
  try {
    preview = await readTerminalText(address, 120)
  } catch (err) {
    preview = err instanceof Error ? err.message : String(err)
  }
  const title = cached?.title || `Herdr ${address}`
  const defaultLines = await getSetting('readHistoryLines', 300)
  /** @type {AnyRec[]} */
  const agentOptions = [{ value: '', label: L(locale, 'Auto-detect', '自动匹配') }]
  try {
    const { agents } = await kettu.call('workspace.agents')
    for (const a of agents || []) {
      if (a.state === 'ready') agentOptions.push({ value: a.id, label: `${a.name} (${a.id})` })
    }
  } catch {
    // ignore
  }

  return /** @type {import('@kettuai/plugin-api').PageViewData} */ (
    /** @type {unknown} */ ({
      blocks: [
      {
        type: 'heading',
        level: 1,
        text: title,
        badges: [statusBadge(cached?.status || 'idle', locale)],
        description: cached?.where || cached?.cwd || address,
      },
      {
        type: 'fields',
        items: [
          { label: L(locale, 'Address', '终端地址'), value: address, mono: true },
          { label: L(locale, 'Folder', '工作目录'), value: cached?.cwd || '-', mono: true },
          { label: L(locale, 'Agent', '智能体'), value: cached?.app || cached?.harness || 'shell' },
          { label: L(locale, 'Turns', '轮次'), value: cached?.turn ?? 0 },
          {
            label: L(locale, 'Binding', '绑定会话'),
            value: existing ? existing.kettuSessionId : L(locale, 'Not imported', '未导入'),
            mono: Boolean(existing),
          },
        ],
      },
      {
        type: 'form',
        id: 'import-options',
        title: L(locale, 'Import / Sync Options', '导入与同步选项'),
        fields: [
          {
            type: 'text',
            key: 'title',
            label: L(locale, 'Session title', '会话标题'),
            value: title,
            maxLength: 120,
          },
          {
            type: 'choice',
            key: 'agent',
            label: L(locale, 'Target Kettu agent', '目标 Kettu 智能体'),
            options: agentOptions,
            value: '',
          },
          {
            type: 'number',
            key: 'lines',
            label: L(locale, 'History lines', '抓取历史行数'),
            value: defaultLines,
            min: 50,
            max: 1000,
            step: 50,
          },
          {
            type: 'switch',
            key: 'forceNew',
            label: L(locale, 'Always create a new session', '强制新建会话（忽略已有绑定）'),
            value: false,
          },
        ],
        submit: {
          id: `detail-import:${address}`,
          label: existing
            ? L(locale, 'Import / Re-sync', '导入 / 重新同步')
            : L(locale, 'Import to Kettu', '导入到 Kettu'),
        },
        ...(existing
          ? {
              actions: [
                {
                  id: `delta:${address}`,
                  label: L(locale, 'Sync Latest Delta', '增量同步最新输出'),
                  icon: 'reload',
                },
                {
                  id: `open:${address}`,
                  label: L(locale, 'Open Bound Session', '打开已绑定会话'),
                  icon: 'link',
                },
              ],
            }
          : {}),
      },
      {
        type: 'code',
        title: L(locale, 'Terminal Preview', '终端预览'),
        language: 'text',
        code: clampText(preview || '(empty)', MAX_PREVIEW_CHARS),
      },
    ],
    })
  )
}

function ensureStarted() {
  if (initialized) return
  initialized = true
  startBridge().catch(() => {})
  refreshHerdrSnapshot()
    .then(() => startHerdrWatcher())
    .catch(() => startHerdrWatcher())
}

// --- Plugin Event Listeners (registered at top level) ---

kettu.on('process.output', ({ id, stream, text }) => {
  if (id !== watcherId || stream !== 'stdout') return
  watcherLineBuf += text
  const parts = watcherLineBuf.split('\n')
  watcherLineBuf = parts.pop() || ''
  if (parts.some((line) => line.trim().length > 0)) {
    scheduleHerdrRefresh()
  }
})

kettu.on('process.exit', ({ id }) => {
  if (id !== watcherId) return
  watcherId = null
  watcherLineBuf = ''
  scheduleWatcherReconnect()
})

kettu.on('network.request', async (req) => {
  try {
    return await handleBridgeRequest(req)
  } catch (err) {
    return jsonResponse(500, { error: err instanceof Error ? err.message : String(err) })
  }
})

kettu.on('settings.changed', async ({ key }) => {
  if (key === 'bridgePort' || key === 'autoPairHerdr') {
    await startBridge()
  } else if (key === 'herdrCoreBin') {
    activeHcBin = null
    if (watcherId) {
      const old = watcherId
      watcherId = null
      kettu.call('process.kill', { id: old }).catch(() => {})
    }
    await refreshHerdrSnapshot()
    await startHerdrWatcher()
  }
  kettu.call('views.refresh', { view: 'herdr-sessions' }).catch(() => {})
})

kettu.on('session.created', () => bumpSeq('session.created'))
kettu.on('session.renamed', () => bumpSeq('session.renamed'))
kettu.on('session.activityChanged', () => bumpSeq('session.activityChanged'))
kettu.on('session.archived', () => bumpSeq('session.archived'))
kettu.on('session.unarchived', () => bumpSeq('session.unarchived'))
kettu.on('session.turnEnded', async ({ session }) => {
  bumpSeq('session.turnEnded')
  if (!session?.id) return
  const auto = await getSetting('autoSyncBoundTurns', false)
  if (!auto) return
  const bindings = await readBindings()
  const existing = bindings[session.id]
  if (existing) {
    await saveBinding({
      ...existing,
      title: session.title || existing.title,
      lastSyncedAt: Date.now(),
    })
  }
})

kettu.on('view.data', async ({ view, params, locale }) => {
  ensureStarted()
  if (view === 'herdr-detail') {
    return buildDetailView(String(params?.address || ''), locale)
  }
  return buildSessionsView(locale)
})

kettu.on('view.action', async ({ action, values, locale }) => {
  ensureStarted()
  try {
    if (action === 'refresh') {
      await refreshHerdrSnapshot()
      return { notice: L(locale, 'Herdr sessions refreshed', '已刷新 Herdr 会话列表') }
    }
    if (action === 'repair-pairing') {
      if (!bridge) await startBridge()
      else await syncPairingFile(bridge)
      return bridge && !pairingWarning
        ? { notice: L(locale, 'Pairing file updated', '配对文件已更新') }
        : { error: pairingWarning || bridgeError || L(locale, 'Failed to update pairing file', '更新配对文件失败') }
    }
    if (action === 'sync-all-agents') {
      const bindings = await readBindings()
      const targets = herdrTerminals
        .filter((t) => t.state === 'live' && t.isAgent && !findBindingByHerdr(bindings, t.address))
        .slice(0, 10)
      let imported = 0
      for (const t of targets) {
        await importHerdrSession({ address: t.address, allowProjectPrompt: false })
        imported += 1
      }
      return {
        notice: L(
          locale,
          `Imported ${imported} Herdr agent session(s)`,
          `已导入 ${imported} 个 Herdr 智能体会话`,
        ),
      }
    }
    if (action.startsWith('import:')) {
      const address = action.slice('import:'.length)
      const res = await importHerdrSession({ address, allowProjectPrompt: true })
      await kettu.call('ui.focusSession', res.session.id).catch(() => {})
      return {
        notice: res.reused
          ? L(locale, `Opened existing session for ${address}`, `已打开 ${address} 绑定的会话`)
          : L(locale, `Imported ${address} into Kettu`, `已将 ${address} 导入到 Kettu`),
      }
    }
    if (action.startsWith('detail-import:')) {
      const address = action.slice('detail-import:'.length)
      const v = values || {}
      const res = await importHerdrSession({
        address,
        title: typeof v.title === 'string' && v.title.trim() ? v.title.trim() : undefined,
        agent: typeof v.agent === 'string' && v.agent ? v.agent : undefined,
        lines: typeof v.lines === 'number' ? v.lines : undefined,
        forceNew: v.forceNew === true,
        allowProjectPrompt: true,
      })
      await kettu.call('ui.focusSession', res.session.id).catch(() => {})
      return {
        notice: res.reused
          ? L(locale, `Focused bound session for ${address}`, `已跳转到 ${address} 的绑定会话`)
          : L(locale, `Imported ${address} into Kettu`, `已将 ${address} 导入到 Kettu`),
      }
    }
    if (action.startsWith('open:')) {
      const address = action.slice('open:'.length)
      const bindings = await readBindings()
      const b = findBindingByHerdr(bindings, address)
      if (!b) return { error: L(locale, `No binding for ${address}`, `未找到 ${address} 的绑定`) }
      const valid = await getValidKettuSession(b.kettuSessionId)
      if (!valid) {
        await removeBinding(b.kettuSessionId)
        return { error: L(locale, 'Bound Kettu session is no longer available', '绑定的 Kettu 会话已不存在或已归档') }
      }
      await kettu.call('ui.focusSession', valid.id)
      return { notice: L(locale, `Opened ${valid.title || valid.id}`, `已打开 ${valid.title || valid.id}`) }
    }
    if (action.startsWith('open-session:')) {
      const id = action.slice('open-session:'.length)
      await kettu.call('ui.focusSession', id)
      return { notice: L(locale, 'Opened session', '已打开会话') }
    }
    if (action.startsWith('delta:')) {
      const address = action.slice('delta:'.length)
      const bindings = await readBindings()
      const b = findBindingByHerdr(bindings, address)
      if (!b) return { error: L(locale, `No binding for ${address}`, `未找到 ${address} 的绑定`) }
      const res = await syncHerdrDelta(b)
      return {
        notice: L(
          locale,
          `Synced latest output (${res.delivered})`,
          `已同步最新输出（${res.delivered}）`,
        ),
      }
    }
    if (action.startsWith('unlink:')) {
      const id = action.slice('unlink:'.length)
      await removeBinding(id)
      return { notice: L(locale, 'Binding removed', '已解除绑定') }
    }
    return { error: `Unknown action ${action}` }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
})

kettu.on('slot.run', async ({ id, session, locale }) => {
  ensureStarted()
  if (id === 'send-to-herdr') {
    if (!session?.id) {
      return { error: L(locale, 'No session selected', '未选中会话') }
    }
    try {
      const res = await pushKettuSessionToHerdr(session.id)
      if (res.reused) {
        return {
          notice: L(
            locale,
            `Focused live Herdr terminal ${res.address}`,
            `已聚焦在线 Herdr 终端 ${res.address}`,
          ),
        }
      }
      return {
        notice: L(
          locale,
          res.openedViaApp
            ? `Opened in Herdr App (${res.address || 'new tab'})`
            : `Started in herdr-core (${res.address || 'background'})`,
          res.openedViaApp
            ? `已在 Herdr App 打开（${res.address || '新标签页'}）`
            : `已在 herdr-core 启动（${res.address || '后台'}）`,
        ),
      }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  }
  return { error: `Unknown slot action ${id}` }
})

kettu.on('action.run', async ({ action, locale }) => {
  ensureStarted()
  if (action === 'open-herdr-sync') {
    await refreshHerdrSnapshot().catch(() => {})
    return { open: { view: 'herdr-sessions' } }
  }
  if (action === 'refresh-herdr') {
    await refreshHerdrSnapshot()
    const liveCount = herdrTerminals.filter((t) => t.state === 'live').length
    return {
      notice: herdrError
        ? L(locale, `Herdr unavailable: ${herdrError}`, `Herdr 不可用：${herdrError}`)
        : L(locale, `Refreshed: ${liveCount} live Herdr terminal(s)`, `已刷新：${liveCount} 个在线 Herdr 终端`),
    }
  }
  return { error: `Unknown action ${action}` }
})

// Boot on plugin load (background: { start: true }).
ensureStarted()

// Export pure helpers and handlers for node --test via @kettuai/plugin-api/testing.
exports.helpers = {
  stripAnsi,
  safeSlug,
  clampText,
  normalizePath,
  normalizeHarnessName,
  terminalStatusState,
  terminalDisplayTitle,
  buildImportPrompt,
  buildHandoffMarkdown,
  isAgentTerminal,
}
exports.refreshHerdrSnapshot = refreshHerdrSnapshot
exports.importHerdrSession = importHerdrSession
exports.pushKettuSessionToHerdr = pushKettuSessionToHerdr
exports.handleBridgeRequest = handleBridgeRequest
