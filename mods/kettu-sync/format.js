// Pure formatting, validation, and mapping helpers for the Herdr App kettu-sync mod.
// Zero runtime dependencies so Node unit tests can import it directly.

const AGENT_CLI_MAP = {
  "claude-code": ["claude"],
  claude: ["claude"],
  codex: ["codex"],
  "codex-cli": ["codex"],
  antigravity: ["agy"],
  agy: ["agy"],
  opencode: ["opencode"],
  pi: ["pi"],
  gemini: ["gemini"],
  "gemini-cli": ["gemini"],
  droid: ["droid"],
};

export function normalizePath(p) {
  if (!p) return "";
  let out = String(p).trim().replace(/\\/g, "/");
  while (out.length > 1 && out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

export function safeFileSlug(id) {
  const cleaned = String(id ?? "session")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "session";
}

export function normalizeBridgeUrl(raw) {
  if (typeof raw !== "string") return null;
  let trimmed = raw.trim();
  while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  const match = trimmed.match(/^http:\/\/(127\.0\.0\.1|localhost):(\d{2,5})(\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]*)?$/i);
  if (!match) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return trimmed;
}

export function stripAgentAccount(agentId) {
  const raw = String(agentId ?? "").trim().toLowerCase();
  if (!raw) return "";
  const idx = raw.indexOf("~");
  return idx >= 0 ? raw.slice(0, idx) : raw;
}

export function mapKettuAgentToCli(agentId, installedAgents = []) {
  const base = stripAgentAccount(agentId);
  if (base && Array.isArray(installedAgents) && installedAgents.length > 0) {
    const match = installedAgents.find((a) => {
      if (!a || !a.installed || !Array.isArray(a.run) || a.run.length === 0) return false;
      const key = String(a.key ?? "").toLowerCase();
      if (key === base) return true;
      if (base === "claude-code" && key === "claude") return true;
      if (base === "antigravity" && (key === "agy" || key === "antigravity")) return true;
      if (base === "codex" && key.startsWith("codex")) return true;
      return false;
    });
    if (match) return [...match.run];
  }
  if (AGENT_CLI_MAP[base]) return [...AGENT_CLI_MAP[base]];
  return null;
}

export function buildHandoffMarkdown(session, turns = []) {
  const s = session ?? {};
  const lines = [
    `# ${s.title || "Untitled Kettu Session"}`,
    "",
    `- Kettu Session ID: \`${s.id || "unknown"}\``,
    `- Agent: ${s.agent || "unknown"}`,
    `- Project: ${s.projectPath || s.projectName || "(none)"}`,
  ];
  if (s.branch) lines.push(`- Branch: \`${s.branch}\``);
  lines.push(`- Updated: ${new Date(s.updatedAt || Date.now()).toISOString()}`);
  lines.push("", "## Conversation History", "");
  for (const t of turns) {
    lines.push(
      `### Turn ${t.number}`,
      "",
      "**User:**",
      "",
      t.user || "(empty)",
      "",
      "**Assistant:**",
      "",
      t.assistant || "(no reply)",
      "",
    );
  }
  return lines.join("\n");
}

export function buildHandoffTask(session, handoffPath) {
  const title = (session?.title || "Kettu session").replace(/\s+/g, " ").trim().slice(0, 80);
  if (handoffPath) {
    return `Continue synced Kettu session "${title}". Read the full conversation handoff at ${handoffPath} first, then wait for further instructions or resume cleanly.`;
  }
  return `Continue synced Kettu session "${title}".`;
}

export function statusColorKey(state, attention) {
  if (attention === "error" || state === "failed") return "blocked";
  if (attention === "permission") return "blocked";
  if (state === "running") return "working";
  if (attention === "unread") return "done";
  return "idle";
}

export function statusLabel(state, attention) {
  if (attention === "error" || state === "failed") return "Error";
  if (attention === "permission") return "Needs you";
  if (state === "running") return "Working";
  if (attention === "unread") return "Done";
  return "Idle";
}

export function formatAgo(ms, now = Date.now()) {
  const ts = Number(ms || 0);
  if (!ts || !Number.isFinite(ts)) return "";
  const diff = Math.max(0, now - ts);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function filterKettuSessions(sessions, query) {
  const q = String(query ?? "").trim().toLowerCase();
  const list = Array.isArray(sessions) ? sessions : [];
  if (!q) return list;
  return list.filter((s) => {
    const hay = [s.title, s.projectName, s.projectPath, s.agent, s.branch, s.id]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });
}

export function findMatchingSpace(spaces, projectPath) {
  const target = normalizePath(projectPath);
  if (!target || !Array.isArray(spaces)) return null;
  let best = null;
  for (const sp of spaces) {
    if (!sp || sp.machine) continue;
    const folder = normalizePath(sp.folder);
    if (!folder) continue;
    if (target === folder || target.startsWith(`${folder}/`)) {
      if (!best || folder.length > normalizePath(best.folder).length) {
        best = sp;
      }
    }
  }
  return best;
}

export function projectFolderName(projectPath, fallback = "kettu") {
  const norm = normalizePath(projectPath);
  if (!norm) return fallback;
  const idx = norm.lastIndexOf("/");
  return (idx >= 0 ? norm.slice(idx + 1) : norm) || fallback;
}
