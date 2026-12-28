# Kettu Sync

A docked right-side panel (and optional overlay) for Herdr App that connects to the local `kettu-herdr-sync` Kettu plugin over its private loopback bridge, shows live Kettu sessions alongside live Herdr terminals, and syncs sessions in either direction in one click.

## What you see

- A 40 px header bar (`chrome` background, bottom `border`) with the monochrome sync icon (spins at 900 ms while loading or syncing), the title **Kettu Sync**, a 7 px connection dot (`done` when connected, `blocked` when disconnected), a **Refresh** button, and an **Esc** close button when opened as an overlay.
- When disconnected, a setup view with instructions, inline error box (if any), an `Input` field for a manual loopback URL (`http://127.0.0.1:PORT/<secret>`), and **Connect** / **Auto-detect** buttons.
- When connected or loading, a two-tab bar switching between **Kettu** (count of active sessions) and **Herdr** (count of live terminals).
- Under **Kettu**, a filter bar (`Input` + **Sync All** primary button) above a scrollable list of bordered session cards showing a 7 px status dot, truncated title, `project · agent · branch · age` metadata, status label, live binding badge (`Live · <addr>`), and a **Sync** (or **Focus**) action button.
- Under **Herdr**, a scrollable list of live `herdr-core` terminals showing title, `address · program · cwd` metadata, bound Kettu ID badge when linked, and a **To Kettu** (or **Open**) button.

## How it behaves

- Status colors map through `theme()`: `error` / `failed` / `permission` use `blocked`; `running` uses `working`; `unread` uses `done`; idle uses `idle`.
- On startup, the mod checks `localStorage["kettu-sync.bridgeUrl"]`, then reads `${appHome()}/kettu-sync-bridge.json`.
- After loading `/sessions`, it runs a long-poll loop against `GET /changes?since=<seq>&waitMs=12000` (with 5 s retry backoff on errors) so the session list updates live without timers.
- Clicking **Sync** focuses the live terminal if already bound (`kettu.session` label or `herdrAddress`); otherwise it fetches `GET /sessions/:id/transcript`, writes a handoff Markdown file under `${appHome()}/data/kettu-sync/`, opens a tab in the matching local Space (or creates a new Space) with the matching CLI agent from `knownAgents()`, discovers the new terminal address via `hc ls --json`, labels it with `kettu.session=<id>`, and posts the binding to `POST /bindings`.
- Clicking **Sync All** syncs up to 10 visible unbound Kettu sessions sequentially.
- Clicking **To Kettu** / **Open** posts `{ address }` to `POST /import-from-herdr` and shows a toast via `notify()`.
- Responds to `nextCommand()` commands `focus`, `refresh`, and `sync-all`, and closes overlays on `Escape`.

## Built from

- `mods/kettu-sync/mod.json`: `{ "place": "right", "size": 340, "focusable": true, "overlay": { "width": 520, "height": 620 } }`.
- `mods/kettu-sync/main.js`: `View` subclass using `gpui-kit` (`div`, `svg`) and `gpui-base` (`v_flex`, `h_flex`, `InputState`, `Input`).
- `mods/kettu-sync/bridge.js`: dependency-injected HTTP bridge client and bidirectional sync orchestrator (calls `fetch`, `exec`, `hc`, `knownAgents`, `appHome`, `readTextFile`, `writeTextFile`, `spaces`, `terminals`, `run`, `notify`).
- `mods/kettu-sync/format.js`: pure formatting, filtering, Space matching, agent mapping, and handoff Markdown helpers.
- `mods/kettu-sync/sync.svg`: 24×24 monochrome sync arrow icon (`stroke-width="1.9"`).
- `keys.json`: optional shortcuts (`ctrl-shift-y` → `mod.open:kettu-sync`, `ctrl-r` → `kettu-sync.refresh`).
- Programs invoked: `mkdir -p` (for the handoff directory) and `hc` (`ls --json`, `label`).

## Watch out

- `fetch()` in Herdr's `gpui-kit` runtime does not take `AbortController`/`signal` or expose streaming readers; live updates therefore use HTTP long-polling (`/changes`) rather than SSE.
- `InputState.new()` and `cx.focus_handle()` are created strictly inside `init()`, never inside `render()`.
- No `setTimeout` or `setInterval` is used; backoff and terminal discovery polling use `cx.timer.after`.
- **Sync All** caps each click at 10 sessions to avoid spawning too many terminals at once.
- Manual URL entry accepts only `http://127.0.0.1:<port>/...` or `http://localhost:<port>/...` loopback URLs.
- Auto-pairing requires the `kettu-herdr-sync` Kettu plugin running on the same computer with `autoPairHerdr` enabled.

## Done when

- `node --test` passes all unit tests in `test/herdr-mod.test.mjs` and `test/kettu-plugin.test.mjs`.
- `herdr-app check ~/.config/herdr-app/mods/kettu-sync` exits `0` with `check passed`.
- Opening the mod while Kettu runs connects automatically via `~/.config/herdr-app/kettu-sync-bridge.json` and displays live Kettu sessions and Herdr terminals.
- Syncing an unbound Kettu session writes a handoff file, opens a Herdr tab/space, labels the terminal with `kettu.session=<id>`, and posts the binding back to Kettu.
- Clicking **To Kettu** on a Herdr terminal creates or opens its bound Kettu session.
