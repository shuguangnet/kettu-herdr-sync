// Dependency-injected bridge client and bidirectional sync orchestrator for Herdr App.
// Kept free of top-level "herdr" imports so Node tests can run against mock deps.

import {
  buildHandoffMarkdown,
  buildHandoffTask,
  findMatchingSpace,
  mapKettuAgentToCli,
  normalizeBridgeUrl,
  projectFolderName,
  safeFileSlug,
} from "./format.js";

export async function discoverBridgeUrl(deps) {
  try {
    const saved = deps.getSavedUrl?.();
    const normSaved = normalizeBridgeUrl(saved);
    if (normSaved) return normSaved;
  } catch {
    // ignore storage failures
  }
  try {
    const appHome = deps.appHome();
    const raw = await deps.readTextFile(`${appHome}/kettu-sync-bridge.json`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return normalizeBridgeUrl(parsed?.url);
  } catch {
    return null;
  }
}

export async function fetchJson(fetchFn, url, options = {}) {
  const res = await fetchFn(url, options);
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const text = await res.text();
      if (text) {
        try {
          const obj = JSON.parse(text);
          detail = obj?.error || detail;
        } catch {
          detail = text.slice(0, 180);
        }
      }
    } catch {
      // ignore body read error
    }
    throw new Error(detail);
  }
  return res.json();
}

export async function fetchBridgeHealth(bridgeUrl, deps) {
  return fetchJson(deps.fetch, `${bridgeUrl}/health`);
}

export async function fetchBridgeSessions(bridgeUrl, deps, includeArchived = false) {
  const qs = includeArchived ? "?includeArchived=1" : "";
  return fetchJson(deps.fetch, `${bridgeUrl}/sessions${qs}`);
}

export async function fetchBridgeChanges(bridgeUrl, since, waitMs, deps) {
  const qs = `?since=${encodeURIComponent(String(since || 0))}&waitMs=${encodeURIComponent(String(waitMs || 0))}`;
  return fetchJson(deps.fetch, `${bridgeUrl}/changes${qs}`);
}

export async function recordBinding(bridgeUrl, payload, deps) {
  return fetchJson(deps.fetch, `${bridgeUrl}/bindings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export async function pushHerdrTerminalToKettu(terminal, bridgeUrl, deps) {
  if (!terminal?.address) throw new Error("Missing Herdr terminal address");
  const result = await fetchJson(deps.fetch, `${bridgeUrl}/import-from-herdr`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: terminal.address }),
  });
  const title = result?.session?.title || terminal.title || terminal.address;
  deps.notify?.({
    title: result?.reused ? "Opened Kettu binding" : "Synced to Kettu",
    body: `${terminal.address} → ${title}`,
    level: "success",
  });
  return result;
}

async function listLiveAddresses(deps) {
  try {
    const res = await deps.hc(["ls", "--json"]);
    if (res && res.code === 0 && res.stdout) {
      const parsed = JSON.parse(res.stdout);
      const list = Array.isArray(parsed?.terminals) ? parsed.terminals : [];
      return new Set(list.filter((t) => t?.state === "live").map((t) => t.address));
    }
  } catch {
    // ignore hc failure
  }
  return new Set((deps.terminals?.() ?? []).filter((t) => t?.state === "live").map((t) => t.address));
}

async function ensureHandoffFile(session, turns, deps) {
  const appHome = deps.appHome();
  const dir = `${appHome}/data/kettu-sync`;
  const path = `${dir}/handoff-${safeFileSlug(session.id)}.md`;
  const md = buildHandoffMarkdown(session, turns);
  try {
    await deps.exec("mkdir", ["-p", dir]);
  } catch {
    // directory may already exist
  }
  const existing = await deps.readTextFile(path).catch(() => null);
  await deps.writeTextFile(path, md, existing ?? null);
  return path;
}

export async function syncKettuSessionToHerdr(session, bridgeUrl, deps) {
  if (!session?.id) throw new Error("Missing Kettu session ID");

  // 1. Focus an already-live bound terminal instead of spawning a duplicate.
  const liveTerms = (deps.terminals?.() ?? []).filter((t) => t?.state === "live");
  const boundLive = liveTerms.find(
    (t) => t.labels?.["kettu.session"] === session.id || (session.herdrAddress && t.address === session.herdrAddress),
  );
  if (boundLive) {
    deps.run("pane.focus", { terminal: boundLive.address });
    deps.notify?.({
      title: "Focused synced terminal",
      body: `${session.title || session.id.slice(0, 8)} (${boundLive.address})`,
      level: "info",
    });
    return { reused: true, address: boundLive.address };
  }

  // 2. Fetch transcript and persist handoff markdown locally.
  const transcript = await fetchJson(
    deps.fetch,
    `${bridgeUrl}/sessions/${encodeURIComponent(session.id)}/transcript`,
  );
  const fullSession = transcript?.session || session;
  const turns = Array.isArray(transcript?.turns) ? transcript.turns : [];
  let handoffPath = null;
  try {
    handoffPath = await ensureHandoffFile(fullSession, turns, deps);
  } catch {
    handoffPath = null;
  }

  // 3. Pick matching CLI agent and local space.
  const installed = deps.knownAgents ? await deps.knownAgents().catch(() => []) : [];
  const argv = mapKettuAgentToCli(fullSession.agent, installed);
  const task = buildHandoffTask(fullSession, handoffPath);
  const tabName = (fullSession.title || projectFolderName(fullSession.projectPath, "Kettu")).slice(0, 48);
  const matchedSpace = findMatchingSpace(deps.spaces?.() ?? [], fullSession.projectPath);

  const before = await listLiveAddresses(deps);

  // 4. Open a tab in the matching space, or create a new space for the project.
  if (matchedSpace) {
    const args = { space: matchedSpace.id, name: tabName };
    if (fullSession.projectPath) args.folder = fullSession.projectPath;
    if (argv) {
      args.argv = argv;
      args.task = task;
    }
    deps.run("tab.new", args);
  } else {
    const args = {
      name: projectFolderName(fullSession.projectPath, tabName),
      tab: tabName,
    };
    if (fullSession.projectPath) args.folder = fullSession.projectPath;
    if (argv) {
      args.argv = argv;
      args.task = task;
    }
    deps.run("space.new", args);
  }

  // 5. Discover the newly created terminal address (best effort) and record binding.
  let createdAddr = null;
  for (let i = 0; i < 6; i += 1) {
    const after = await listLiveAddresses(deps);
    for (const addr of after) {
      if (!before.has(addr)) {
        createdAddr = addr;
        break;
      }
    }
    if (createdAddr) break;
    if (deps.wait) await deps.wait(250);
  }

  if (createdAddr) {
    await deps.hc(["label", createdAddr, `kettu.session=${fullSession.id}`]).catch(() => {});
    await recordBinding(
      bridgeUrl,
      {
        kettuSessionId: fullSession.id,
        herdrAddress: createdAddr,
        title: fullSession.title || tabName,
        cwd: fullSession.projectPath || "",
        agent: fullSession.agent || "",
        lastTurn: turns.length,
        syncedAt: Date.now(),
        source: "kettu",
      },
      deps,
    ).catch(() => {});
  }

  deps.notify?.({
    title: "Synced Kettu session",
    body: createdAddr ? `${tabName} (${createdAddr})` : tabName,
    level: "success",
  });
  return { reused: false, address: createdAddr, handoffPath };
}

export async function syncAllKettuSessions(sessions, bridgeUrl, deps, maxCount = 10) {
  const liveTerms = (deps.terminals?.() ?? []).filter((t) => t?.state === "live");
  const liveSet = new Set(liveTerms.map((t) => t.address));
  const liveLabelSet = new Set(
    liveTerms.map((t) => t.labels?.["kettu.session"]).filter(Boolean),
  );
  const candidates = (Array.isArray(sessions) ? sessions : [])
    .filter((s) => s && !s.archived && !liveLabelSet.has(s.id) && !(s.herdrAddress && liveSet.has(s.herdrAddress)))
    .slice(0, maxCount);

  const results = [];
  for (const s of candidates) {
    results.push(await syncKettuSessionToHerdr(s, bridgeUrl, deps));
  }
  return results;
}
