// Native gpui-kit mod for Herdr App: live Kettu session browser and one-click bidirectional sync.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  appHome,
  closeOverlay,
  exec,
  hc,
  knownAgents,
  nextCommand,
  notify,
  props,
  readTextFile,
  run,
  spaces,
  terminals,
  theme,
  writeTextFile,
} from "herdr";
import {
  discoverBridgeUrl,
  fetchBridgeChanges,
  fetchBridgeSessions,
  pushHerdrTerminalToKettu,
  syncAllKettuSessions,
  syncKettuSessionToHerdr,
} from "./bridge.js";
import {
  filterKettuSessions,
  formatAgo,
  normalizeBridgeUrl,
  statusColorKey,
  statusLabel,
} from "./format.js";

const STORAGE_URL_KEY = "kettu-sync.bridgeUrl";

function waitWithTimer(cx, ms) {
  return new Promise((resolve) => {
    cx.timer.after(ms, () => resolve());
  });
}

function makeDeps(cx) {
  return {
    fetch,
    exec,
    hc,
    knownAgents,
    appHome,
    readTextFile,
    writeTextFile,
    spaces,
    terminals,
    run,
    notify,
    getSavedUrl: () => localStorage.getItem(STORAGE_URL_KEY),
    wait: cx ? (ms) => waitWithTimer(cx, ms) : null,
  };
}

export default class KettuSync extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.tab = "kettu";
    this.query = "";
    this.bridgeUrl = null;
    this.seq = 0;
    this.sessions = [];
    this.loading = true;
    this.busyId = null;
    this.syncingAll = false;
    this.error = null;
    this.connected = false;
    this.pollRunning = false;
    this.closed = false;

    const saved = localStorage.getItem(STORAGE_URL_KEY) ?? "";
    this.searchInput = InputState.new({ placeholder: "Filter Kettu sessions..." });
    this.searchInput.on("change", (_e, cx) => {
      this.query = this.searchInput.value();
      cx.notify();
    });
    this.urlInput = InputState.new({
      value: saved,
      placeholder: "http://127.0.0.1:PORT/<secret>",
    });

    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (this.closed) break;
        if (cmd === "focus") {
          this.handle.focus();
        } else if (cmd === "refresh") {
          await this.loadNow(cx);
        } else if (cmd === "sync-all") {
          await this.runSyncAll(cx);
        }
        cx.notify();
      }
    });

    cx.spawn(async (cx) => {
      await this.bootstrap(cx);
    });
  }

  async close() {
    this.closed = true;
  }

  async bootstrap(cx) {
    this.loading = true;
    this.error = null;
    cx.notify();
    const url = await discoverBridgeUrl(makeDeps(cx));
    if (!url) {
      this.bridgeUrl = null;
      this.connected = false;
      this.loading = false;
      cx.notify();
      return;
    }
    this.bridgeUrl = url;
    await this.loadNow(cx);
    this.startPollLoop(cx);
  }

  async loadNow(cx) {
    if (!this.bridgeUrl) {
      const discovered = await discoverBridgeUrl(makeDeps(cx));
      if (!discovered) {
        this.connected = false;
        this.loading = false;
        cx.notify();
        return;
      }
      this.bridgeUrl = discovered;
    }
    try {
      const data = await fetchBridgeSessions(this.bridgeUrl, makeDeps(cx), false);
      this.sessions = Array.isArray(data?.sessions) ? data.sessions : [];
      this.seq = Number(data?.seq ?? this.seq);
      this.connected = true;
      this.error = null;
    } catch (err) {
      this.connected = false;
      this.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.loading = false;
      cx.notify();
    }
  }

  startPollLoop(cx) {
    if (this.pollRunning || this.closed) return;
    this.pollRunning = true;
    cx.spawn(async (cx) => {
      try {
        while (!this.closed && this.bridgeUrl) {
          try {
            const data = await fetchBridgeChanges(this.bridgeUrl, this.seq, 12000, makeDeps(cx));
            if (this.closed) break;
            if (Array.isArray(data?.sessions)) this.sessions = data.sessions;
            this.seq = Number(data?.seq ?? this.seq);
            this.connected = true;
            this.error = null;
            cx.notify();
          } catch (err) {
            if (this.closed) break;
            this.connected = false;
            this.error = err instanceof Error ? err.message : String(err);
            cx.notify();
            await waitWithTimer(cx, 5000);
          }
        }
      } finally {
        this.pollRunning = false;
      }
    });
  }

  connectManualUrl(cx) {
    const raw = this.urlInput.value();
    const norm = normalizeBridgeUrl(raw);
    if (!norm) {
      this.error = "Enter a loopback URL like http://127.0.0.1:PORT/<secret>";
      cx.notify();
      return;
    }
    localStorage.setItem(STORAGE_URL_KEY, norm);
    this.bridgeUrl = norm;
    this.error = null;
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      await this.loadNow(cx);
      this.startPollLoop(cx);
    });
  }

  autoDetect(cx) {
    localStorage.removeItem(STORAGE_URL_KEY);
    this.error = null;
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      await this.bootstrap(cx);
    });
  }

  syncOne(session, cx) {
    if (!this.bridgeUrl || this.busyId) return;
    this.busyId = session.id;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await syncKettuSessionToHerdr(session, this.bridgeUrl, makeDeps(cx));
        await this.loadNow(cx);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.error = msg;
        notify({ title: "Sync failed", body: msg, level: "error" });
      } finally {
        this.busyId = null;
        cx.notify();
      }
    });
  }

  runSyncAll(cx) {
    if (!this.bridgeUrl || this.syncingAll) return Promise.resolve();
    this.syncingAll = true;
    this.error = null;
    cx.notify();
    return new Promise((resolve) => {
      cx.spawn(async (cx) => {
        try {
          const list = filterKettuSessions(this.sessions, this.query);
          const done = await syncAllKettuSessions(list, this.bridgeUrl, makeDeps(cx), 10);
          notify({
            title: "Kettu Sync complete",
            body: done.length > 0 ? `Synced ${done.length} session(s)` : "All visible sessions are already live",
            level: "success",
          });
          await this.loadNow(cx);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.error = msg;
          notify({ title: "Sync all failed", body: msg, level: "error" });
        } finally {
          this.syncingAll = false;
          cx.notify();
          resolve();
        }
      });
    });
  }

  pushOne(terminal, cx) {
    if (!this.bridgeUrl || this.busyId) return;
    this.busyId = terminal.address;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await pushHerdrTerminalToKettu(terminal, this.bridgeUrl, makeDeps(cx));
        await this.loadNow(cx);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.error = msg;
        notify({ title: "Push to Kettu failed", body: msg, level: "error" });
      } finally {
        this.busyId = null;
        cx.notify();
      }
    });
  }

  renderHeader(t) {
    const ov = props()?.overlay;
    return h_flex()
      .h(40)
      .px(12)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome)
      .child(
        this.loading || this.syncingAll
          ? svg("mods/kettu-sync/sync.svg").size(15).flex_none().text_color(t.accent).spin(900)
          : svg("mods/kettu-sync/sync.svg").size(15).flex_none().text_color(this.connected ? t.done : t.muted),
      )
      .child(div().flex_1().font_semibold().text_size(13).text_color(t.foreground).child("Kettu Sync"))
      .child(
        div()
          .size(7)
          .rounded_full()
          .bg(this.connected ? t.done : t.blocked),
      )
      .child(
        div()
          .id("ks-refresh")
          .px(7)
          .py(3)
          .rounded(6)
          .text_size(11.5)
          .text_color(t.muted)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => {
            this.loading = true;
            cx.notify();
            cx.spawn(async (cx) => this.loadNow(cx));
          })
          .child("Refresh"),
      )
      .when(Boolean(ov), (el) =>
        el.child(
          div()
            .id("ks-close")
            .px(7)
            .py(3)
            .rounded(6)
            .text_size(11.5)
            .text_color(t.muted)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click(() => closeOverlay(ov))
            .child("Esc"),
        ),
      );
  }

  renderTabs(t, sessionCount, termCount) {
    const tabBtn = (id, label, count) => {
      const active = this.tab === id;
      return h_flex()
        .id(`ks-tab-${id}`)
        .flex_1()
        .h(28)
        .gap(6)
        .items_center()
        .justify_center()
        .rounded(7)
        .text_size(12)
        .font_medium()
        .cursor_pointer()
        .bg(active ? t.raised : t.surface)
        .text_color(active ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          this.tab = id;
          cx.notify();
        })
        .child(label)
        .child(div().text_size(11).text_color(t.dim).child(String(count)));
    };
    return h_flex()
      .p(8)
      .gap(6)
      .border_b(1)
      .border_color(t.border)
      .child(tabBtn("kettu", "Kettu", sessionCount))
      .child(tabBtn("herdr", "Herdr", termCount));
  }

  renderDisconnected(t) {
    return v_flex()
      .flex_1()
      .p(16)
      .gap(10)
      .child(div().text_size(13.5).font_semibold().text_color(t.foreground).child("Connect to Kettu"))
      .child(
        div()
          .text_size(12)
          .text_color(t.muted)
          .child("Enable the kettu-herdr-sync plugin in Kettu. It auto-pairs via ~/.config/herdr-app/kettu-sync-bridge.json, or paste its loopback URL below."),
      )
      .when(Boolean(this.error), (el) =>
        el.child(
          div()
            .p(8)
            .rounded(7)
            .bg(t.raised)
            .border_1()
            .border_color(t.blocked)
            .text_size(11.5)
            .text_color(t.blocked)
            .child(this.error),
        ),
      )
      .child(
        Input.new(this.urlInput)
          .h(34)
          .px(10)
          .rounded(7)
          .border_1()
          .border_color(t.input)
          .bg(t.background)
          .text_size(12)
          .text_color(t.foreground),
      )
      .child(
        h_flex()
          .gap(8)
          .child(
            div()
              .id("ks-connect")
              .px(12)
              .h(30)
              .flex()
              .items_center()
              .rounded(7)
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(12)
              .font_medium()
              .cursor_pointer()
              .on_click((_e, cx) => this.connectManualUrl(cx))
              .child("Connect"),
          )
          .child(
            div()
              .id("ks-autodetect")
              .px(12)
              .h(30)
              .flex()
              .items_center()
              .rounded(7)
              .border_1()
              .border_color(t.input)
              .bg(t.raised)
              .text_color(t.foreground)
              .text_size(12)
              .cursor_pointer()
              .on_click((_e, cx) => this.autoDetect(cx))
              .child("Auto-detect"),
          ),
      );
  }

  renderKettuList(t, filtered, liveSet, liveLabelSet) {
    return v_flex()
      .flex_1()
      .min_h(0)
      .child(
        h_flex()
          .px(8)
          .py(8)
          .gap(6)
          .border_b(1)
          .border_color(t.border)
          .child(
            Input.new(this.searchInput)
              .flex_1()
              .h(28)
              .px(8)
              .rounded(6)
              .border_1()
              .border_color(t.input)
              .bg(t.background)
              .text_size(12)
              .text_color(t.foreground),
          )
          .child(
            div()
              .id("ks-sync-all")
              .h(28)
              .px(10)
              .flex()
              .items_center()
              .rounded(6)
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(11.5)
              .font_medium()
              .cursor_pointer()
              .hover((s) => s.opacity(0.9))
              .on_click((_e, cx) => this.runSyncAll(cx))
              .child(this.syncingAll ? "Syncing..." : "Sync All"),
          ),
      )
      .when(Boolean(this.error), (el) =>
        el.child(
          div()
            .mx(8)
            .mt(8)
            .p(8)
            .rounded(6)
            .bg(t.raised)
            .border_1()
            .border_color(t.blocked)
            .text_size(11.5)
            .text_color(t.blocked)
            .child(this.error),
        ),
      )
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .p(8)
          .gap(6)
          .overflow_y_scrollbar()
          .when(filtered.length === 0, (el) =>
            el.child(
              div()
                .p(16)
                .text_size(12)
                .text_color(t.muted)
                .child(this.loading ? "Loading Kettu sessions..." : "No matching Kettu sessions."),
            ),
          )
          .children(
            filtered.map((s) => {
              const colorKey = statusColorKey(s.state, s.attention);
              const badgeColor = t[colorKey] ?? t.muted;
              const isLive = liveLabelSet.has(s.id) || (s.herdrAddress && liveSet.has(s.herdrAddress));
              const busy = this.busyId === s.id;
              const meta = [s.projectName || "No project", s.agent, s.branch, formatAgo(s.updatedAt)]
                .filter(Boolean)
                .join(" · ");
              return h_flex()
                .id(`ks-row-${s.id}`)
                .p(9)
                .gap(8)
                .rounded(8)
                .border_1()
                .border_color(t.border)
                .bg(t.background)
                .items_center()
                .hover((el) => el.bg(t.hover))
                .child(div().size(7).flex_none().rounded_full().bg(badgeColor))
                .child(
                  v_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(2)
                    .child(
                      div()
                        .text_size(12.5)
                        .font_medium()
                        .text_color(t.foreground)
                        .truncate()
                        .child(s.title || "Untitled session"),
                    )
                    .child(div().text_size(11).text_color(t.dim).truncate().child(meta))
                    .child(
                      h_flex()
                        .gap(6)
                        .items_center()
                        .child(div().text_size(10.5).text_color(badgeColor).child(statusLabel(s.state, s.attention)))
                        .when(isLive, (el) =>
                          el.child(div().text_size(10.5).text_color(t.done).child(`Live · ${s.herdrAddress || "bound"}`)),
                        ),
                    ),
                )
                .child(
                  div()
                    .id(`ks-sync-${s.id}`)
                    .px(9)
                    .h(26)
                    .flex_none()
                    .flex()
                    .items_center()
                    .rounded(6)
                    .bg(isLive ? t.raised : t.solid)
                    .text_color(isLive ? t.foreground : t.solid_foreground)
                    .text_size(11.5)
                    .font_medium()
                    .cursor_pointer()
                    .on_click((_e, cx) => this.syncOne(s, cx))
                    .child(busy ? "..." : isLive ? "Focus" : "Sync"),
                );
            }),
          ),
      );
  }

  renderHerdrList(t, liveTerms) {
    return v_flex()
      .flex_1()
      .min_h(0)
      .p(8)
      .gap(6)
      .overflow_y_scrollbar()
      .when(liveTerms.length === 0, (el) =>
        el.child(div().p(16).text_size(12).text_color(t.muted).child("No live Herdr terminals.")),
      )
      .children(
        liveTerms.map((term) => {
          const boundId = term.labels?.["kettu.session"] || null;
          const busy = this.busyId === term.address;
          const label = term.title || term.labels?.where || term.address;
          const meta = [term.address, term.program?.name || term.agent, term.cwd].filter(Boolean).join(" · ");
          return h_flex()
            .id(`ks-ht-${term.address}`)
            .p(9)
            .gap(8)
            .rounded(8)
            .border_1()
            .border_color(t.border)
            .bg(t.background)
            .items_center()
            .hover((el) => el.bg(t.hover))
            .child(
              v_flex()
                .flex_1()
                .min_w(0)
                .gap(2)
                .child(div().text_size(12.5).font_medium().text_color(t.foreground).truncate().child(label))
                .child(div().text_size(11).text_color(t.dim).truncate().child(meta))
                .when(Boolean(boundId), (el) =>
                  el.child(div().text_size(10.5).text_color(t.done).child(`Bound · ${boundId.slice(0, 8)}`)),
                ),
            )
            .child(
              div()
                .id(`ks-push-${term.address}`)
                .px(9)
                .h(26)
                .flex_none()
                .flex()
                .items_center()
                .rounded(6)
                .bg(boundId ? t.raised : t.solid)
                .text_color(boundId ? t.foreground : t.solid_foreground)
                .text_size(11.5)
                .font_medium()
                .cursor_pointer()
                .on_click((_e, cx) => this.pushOne(term, cx))
                .child(busy ? "..." : boundId ? "Open" : "To Kettu"),
            );
        }),
      );
  }

  render() {
    const t = theme();
    const liveTerms = terminals().filter((term) => term?.state === "live");
    const liveSet = new Set(liveTerms.map((term) => term.address));
    const liveLabelSet = new Set(liveTerms.map((term) => term.labels?.["kettu.session"]).filter(Boolean));
    const filtered = filterKettuSessions(this.sessions, this.query);

    return v_flex()
      .id("kettu-sync-root")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && props()?.overlay) {
          closeOverlay(props().overlay);
          cx.stop_propagation();
        }
      })
      .size_full()
      .min_h(0)
      .bg(t.surface)
      .text_color(t.foreground)
      .child(this.renderHeader(t))
      .when(!this.connected && !this.loading, (el) => el.child(this.renderDisconnected(t)))
      .when(this.connected || this.loading, (el) =>
        el
          .child(this.renderTabs(t, this.sessions.length, liveTerms.length))
          .when(this.tab === "kettu", (inner) =>
            inner.child(this.renderKettuList(t, filtered, liveSet, liveLabelSet)),
          )
          .when(this.tab === "herdr", (inner) => inner.child(this.renderHerdrList(t, liveTerms))),
      );
  }
}
