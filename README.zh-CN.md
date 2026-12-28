# kettu-herdr-sync

在 **Kettu** 与 **Herdr App** 之间实现双向会话同步的双端插件，集中在一个独立仓库中。

- **Kettu 侧插件（`plugin.json` + `sh.kettu/`）**：通过 `herdr-core events --json` 实时展示 Herdr App / `herdr-core` 终端列表，支持一键将 Herdr 会话导入 Kettu（自动匹配项目与智能体、抓取终端上下文及只读 Claude 会话摘录、建立双向绑定）、增量同步最新输出、会话菜单一键 **同步到 Herdr App**，并为 Herdr 提供本机回环桥接服务。
- **Herdr App 侧插件（`mods/kettu-sync/`）**：原生 `gpui-kit` 面板，实时展示 Kettu 会话列表并支持搜索过滤、一键同步到对应 Space/Tab（已在线则直接聚焦）、**Sync All** 批量同步，以及将任意在线 Herdr 终端一键推送回 Kettu。

## 架构概览

```mermaid
flowchart LR
  subgraph Kettu["Kettu 客户端 / Daemon"]
    KP["kettu-herdr-sync 插件\n(sh.kettu/main.js)"]
    KS["Kettu 会话\n与项目 API"]
    BL["本地回环桥接\n(network.listen + /changes)"]
    KP <--> KS
    KP <--> BL
  end

  PF["~/.config/herdr-app/\nkettu-sync-bridge.json\n(权限 0600)"]
  BL -. "自动配对 (stdin)" .-> PF

  subgraph Herdr["Herdr App 与 herdr-core"]
    HM["kettu-sync Mod\n(mods/kettu-sync/)"]
    HC["herdr-core (hc)\nls / get / read / events / label"]
    HM <--> HC
  end

  PF -. "自动发现" .-> HM
  HM <--> |"HTTP + /changes 长轮询"| BL
  KP <--> |"hc events --json / get / read"| HC
```

## 安装说明

### 1. 安装 Kettu 侧插件

在 Kettu 扩展/插件市场中直接通过本仓库地址安装：

```text
https://github.com/shuguangnet/kettu-herdr-sync
```

或从本地克隆目录安装：

```bash
git clone https://github.com/shuguangnet/kettu-herdr-sync.git
# 然后在 Kettu 中从该本地目录安装插件
```

### 2. 安装 Herdr App 侧 Mod

```bash
bash scripts/install-herdr-mod.sh
```

脚本会将 `mods/kettu-sync/` 复制到 `${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/kettu-sync/` 并自动执行 `herdr-app check` 校验。

可选快捷键（可自行合并到 `~/.config/herdr-app/keys.json`，详见 [`keys.json`](./keys.json)）：

```json
{
  "global": { "ctrl-shift-y": "mod.open:kettu-sync" },
  "mod:kettu-sync": { "ctrl-r": "kettu-sync.refresh" }
}
```

## 权限与安全说明

Kettu 侧插件仅申请双向同步所需的权限：

| 权限 | 用途说明 |
| --- | --- |
| `sessions.summary`、`sessions.content` | 读取 Kettu 会话摘要并导出对话交接上下文给 Herdr。 |
| `sessions.start`、`sessions.control` | 在 Kettu 中导入创建会话、发送增量输出或接收来自 Herdr 的消息。 |
| `workspace.read`、`projects.paths`、`projects.add` | 将 Herdr 工作目录匹配到 Kettu 项目（新增项目前始终弹出确认卡）。 |
| `process.run` | 调用 `herdr-core` / `herdr-app` CLI、维持 `events --json` 监听、原子写入 `0600` 配对文件和交接文档。 |
| `network.listen` | 在 `127.0.0.1` 开启仅供 Herdr Mod 调用的本地回环桥接服务。 |
| `background` | 随 Kettu 自动启动，保持桥接服务与 Herdr 事件监听持续在线。 |

安全约定：

- 本地回环监听地址包含 Kettu 生成的随机 secret 路径。
- 开启 `autoPairHerdr` 时，桥接地址仅通过 `stdin` 传入子进程，并以 `0600` 权限原子写入 `~/.config/herdr-app/kettu-sync-bridge.json`。
- 桥接地址绝不会写入日志、状态栏或命令行参数。
- 所有通信仅在本机回环与本地文件完成，不向任何外部服务发送数据。

## 本地桥接接口

- `GET /health`：健康状态、事件序号与统计数量
- `GET /sessions`：带 Herdr 绑定信息的 Kettu 活跃会话列表
- `GET /sessions/:id/transcript`：最近对话轮次与 Markdown 交接内容
- `GET /herdr`：缓存的 Herdr 终端快照与绑定表
- `GET /bindings`：双向 `kettuSessionId <-> herdrAddress` 绑定表
- `GET /changes?since=<seq>&waitMs=<0..15000>`：供 Herdr Mod 实时刷新的长轮询接口
- `GET /events`：事件序号推送的 SSE 流
- `POST /bindings`：记录 Herdr Mod 创建的绑定
- `POST /import-from-herdr`：将指定 Herdr 终端导入 Kettu
- `POST /sessions/:id/send`：向指定 Kettu 会话发送消息

## 使用流程

### Herdr → Kettu

1. 在 Kettu 侧边栏打开 **Herdr 同步**（或在搜索中执行 **打开 Herdr 同步**）。
2. 来自 `herdr-core` 的实时终端会按状态分组显示（`需要关注`、`运行中`、`就绪智能体`、`普通终端`）。
3. 点击任意终端的 **导入到 Kettu**，插件会抓取终端历史（若为 Claude Code 会话还会只读补充原生对话摘录）、匹配或确认添加项目目录、启动对应智能体会话、给终端写入 `kettu.session=<id>` 标签并跳转到新会话。
4. 已绑定的终端会显示 **在 Kettu 打开** 与 **增量同步**。

### Kettu → Herdr

- **在 Herdr App 中操作**：打开 **Kettu Sync** 面板（如已绑定快捷键可按 `ctrl-shift-y`），筛选 Kettu 会话后点击 **Sync**（或点击 **Sync All** 一次最多同步 10 个未绑定会话）。若对应终端已在线则直接聚焦；否则将交接文档写入 `~/.config/herdr-app/data/kettu-sync/`，在匹配的 Space 中新建 Tab（或新建 Space）并启动对应 CLI 智能体，随后回写绑定。
- **在 Kettu 中操作**：在会话菜单中点击 **同步到 Herdr App**，会优先在运行中的 Herdr 窗口打开标签页；若窗口未启动，则自动回退到 `herdr-core run --bg --keep` 保持后台运行。

## 开发与验证

```bash
npm test            # 运行 Kettu 假宿主测试与 Herdr Mod 单元测试
npm run check       # 运行 tsc -p jsconfig.json 类型检查
bash scripts/install-herdr-mod.sh
```

## 许可协议

MIT
