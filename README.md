# PlayerCap 歌词桥（smtc-bridge）

仓库：<https://github.com/furry-maimai-fork/smtc-bridge>

让 Folia 跟随**外部播放器**显示歌词、封面、实时进度，并在控制面板里控制外部播放器——Folia 自己不播放声音，也不重复出声。

> `smtc-bridge` 这个模组 id 和安装目录继续保留，方便从旧版直接更新；但 **0.6.0 已完全删除 SMTC、MPRIS、AppleScript**。现在只认 [Metabox-Nexus-PlayerCap](https://github.com/VTB-LINK/Metabox-Nexus-PlayerCap) 的 hook 数据，歌词也只来自 hook，不再搜索在线歌词。

## 功能

- **内置 PlayerCap v4.0.11**：官方 Windows x64 release 原样随模组分发（`playerCap/`，MIT）。启用模组后在后台自动启动，不需要另装或手动开服务。
- **hook-only 歌词**：逐字时间、翻译和行级音译（`roma_text`）直接来自 PlayerCap 的 `all_lyrics`；采用 `play_time` 基准，与 PlayerCap 自己显示的歌词时钟一致。新曲尚未收到 `all_lyrics` 时只等待 hook，**不回退到在线歌词、歌词 API 或系统媒体**。
- **曲目 / 封面 / 进度 / 时钟**：全部来自 PlayerCap。`all_lyrics` 比 `song_info_update` 先到的汽水音乐切歌顺序也已处理，不会把新歌歌词或时长清空。
- **播放器控制面板**（播放器面板里的「播放控制」，或命令面板的「PlayerCap 歌词桥：播放控制」）：
  - 可拖动的**进度条**（松手跳转，显示当前位置 / 总时长）
  - **上一首 / 下一首**
  - **播放 / 暂停**
  - 本曲**歌词延迟** −3.00s ~ +3.00s（步进 0.05s，按钮步进 0.1s，正数更晚；按歌曲单独保存）
- 播放/暂停、上一首、下一首命令仍可作为全局快捷键绑定。
- 实时显示 PlayerCap 服务状态、当前播放器、hook 歌词行数/逐字标记、只读或可控制状态。

### 哪些播放器能控制？

PlayerCap v4.0.11 自己的 HTTP / WebSocket 接口是**只读**的。唯一开放的写控制通道是它为**汽水音乐**打开的 Node inspector：通过汽水自己的 `player.seekSeconds / resume / suspend` 和 `queue.playNext / playPrevious` 控制，所以：

| 播放器 | hook 歌词 / 曲目 / 进度 | 面板的进度、播放暂停、切歌 |
| --- | --- | --- |
| 汽水音乐 `sodamusic` | ✅ | ✅（经 PlayerCap 已打开的 inspector，`127.0.0.1:9229`） |
| 网易云音乐 `cloudmusicv3` | ✅ 3.x 官网版 | ❌ 只读，面板按钮禁用 |
| QQ 音乐 `qqmusic` | ✅ 收录版本 | ❌ 只读 |
| 酷狗音乐 `kugou` | ✅ 收录版本 | ❌ 只读 |
| 酷我音乐 `kuwo` | ✅ 官网版 | ❌ 只读 |
| Apple Music `applemusic` | ✅/⚠️ 需歌词面板打开 | ❌ 只读 |
| Spotify `spotify` | ✅ 官网版 | ❌ 只读 |
| 全民 K 歌 `wesing` | ✅ | ❌ 只读 |
| COOL Radio | 仅歌曲信息 | ❌ 只读 |
| 其他播放器 / 本地文件 | ❌ 不读取、不匹配 | ❌ |

控制的可用性仍取决于 PlayerCap 是否已成功接上汽水音乐（其 inspector 是否打开）。未接上时按钮会保持可用但点击会提示「未找到汽水音乐控制通道」；这是 hook 控制失败，不会回退到 SMTC 或模拟系统媒体键。

## 安装

1. 使用 Folia 桌面版 0.8.0 或更新版本，在「设置 → 模组」打开模组系统和社区模组。
2. 把 [GitHub Releases](https://github.com/furry-maimai-fork/smtc-bridge/releases) 里的 `smtc-bridge-0.6.0.zip` 拖进模组页安装，或把整个 `smtc-bridge` 目录放到：
   - Windows：`%APPDATA%\Folia\mods\smtc-bridge`
3. 启用模组并确认安全提示。模组带内置后台程序，首次启动 PlayerCap 时它会显示约 10 秒的隐私提示（写入 Folia 模组日志），之后才监听端口。
4. 在「设置 → 连接与集成 → 舞台模式」打开舞台模式，数据来源选 **Stage API**。
5. 回到首页打开「舞台」，在 PlayerCap 支持的播放器里播放歌曲。
6. 在播放器里打开播放面板 →「播放控制」，即可看到 hook 歌词状态、进度条与控制按钮。

仅需要 `filesystem.data` 权限：client 用 `folia.storage` 保存按歌曲区分的歌词延迟；main 入口本身是完整 Node 权限，负责启动内置程序、连接本机回环地址和写 Stage 的模组缓存。

## 内置 PlayerCap（直接内置，不用另装）

- 运行时来自随包的 **`playerCap/Metabox-Nexus-PlayerCap.exe`**，官方 v4.0.11 Windows x64 release，SHA-256 `DAA6BBA7C8670E88BF84F84D797B0BB3C9E7CF831D4A0B1DDAE86A28F147931E`；许可与说明见 `playerCap/THIRD_PARTY_NOTICES.md`、`playerCap/LICENSE`。
- Windows 上模组启动时由 `lib/playerCapRunner.cjs` 把运行文件复制到 `%TEMP%\smtc-bridge\PlayerCap`（避免受限 ACL/只读安装目录影响），以 `-addr 127.0.0.1:8765` 启动，**只监听本机回环**。上游 `config.yml` 里默认的 `0.0.0.0:8765` 会被命令行覆盖；临时目录已存在 `config.yml` 时会保留用户的配置。
- 启动前先探测 `127.0.0.1:8765`：已有可连接服务就直接复用，不重复拉起；默认端口还没开但已有同名 PlayerCap 进程在启动（例如上次保留的服务），则等待它，不抢跑第二个实例。只有由本模组启动的子进程会在模组停止/关闭时用 `taskkill /T /F` 结束；外部启动或复用的服务不动。
- 可用环境变量：
  - `FOLIA_PLAYERCAP_AUTOSTART=0`：不自动启动内置服务（仍可连接已有/外部实例）。
  - `FOLIA_PLAYERCAP_HOST=host:port`：改用另一个 PlayerCap 地址；非回环地址不会启动内置程序。默认 `127.0.0.1:8765`。
  - `FOLIA_PLAYERCAP_EXE=path`：使用已经放行/自定义的执行文件，不再从随包 exe 暂存。
- 非 Windows 平台不启动内置程序；显示 PlayerCap 未连接，不回退到任何其它媒体源。

### 隐私、更新与权限（请先读）

PlayerCap 是独立上游项目，随包官方 release 按其默认设置运行：

- 启动时及运行期间每天检查更新，可能自行下载、校验并重启到新版本；
- 默认启用匿名设备/功能统计（PostHog，经 `gateway.vtb.link`）与崩溃诊断（Sentry），可能包含系统版本、设备名、路径、本机公网 IP、播放器连接状态和聚合使用指标；
- 为接入播放器可能重启汽水音乐、Spotify、酷狗等；酷狗可能请求 UAC；QQ 音乐/全民 K 歌等进程内存读取可能需要 Folia 以管理员身份运行；
- 上游 release 的这些行为不由本模组控制。完整说明见 `playerCap/README.md` 与 `playerCap/THIRD_PARTY_NOTICES.md`。如果不需要，设 `FOLIA_PLAYERCAP_AUTOSTART=0` 或停用模组。

## 工作方式

```
┌──────────────────────────────┐
│ 内置 Metabox-Nexus-PlayerCap │  (子进程，仅 127.0.0.1:8765)
└──────────────┬───────────────┘
               │ /service-status, /ws：song_info_update / all_lyrics /
               │ lyric_update / playback_pause / playback_resume / ...
               ▼
lib/playerCapClient.cjs ─▶ lib/playerCapSession.cjs（曲目、封面、时钟、歌词状态机）
                               │
                ┌──────────────┴───────────────┐
                ▼                              ▼
        lib/bridge.cjs ──▶ Folia Stage API    api.rpc.send('track' / 'lyrics')
        /stage/lyrics + /stage/lyrics/clock          │
                                                     ▼
                                          client.mjs → lyrics.transform → 舞台渲染

播放面板「播放控制」─▶ folium.rpc.call('control' / 'seek')
                    ─▶ lib/sodaTransport.cjs ─▶ 汽水音乐 Node inspector :9229
                       （player.seekSeconds / resume / suspend；
                         queue.playNext / playPrevious）
```

- **主进程**（`index.cjs` + `lib/bridge.cjs`）启动/复用 PlayerCap，订阅 `/ws`，维护 hook 时钟；有曲目时按 Stage API 推送曲目/封面/进度，播放中每 4 秒或用播放状态变化/seek 事件强制纠正时钟。模块里不存在 SMTC、MPRIS、AppleScript 代码或相应 PowerShell/DBus 文件。
- **歌词状态机**（`lib/playerCapSession.cjs`）只从 PlayerCap 事件生成歌词。`play_time` 已经是各播放器配置的偏移后时间；`lyricsRevision` 在歌词内容/所属曲目变化时递增。收到 `count=0` 的 `all_lyrics` 或 `lyric_idle` 会清空/标记纯音乐，不会保留上一首的歌词。
- **client 入口**（`client.mjs`）把主进程最新的 `lyrics` 存在内存中，在 `lyrics.transform` 里只处理 `source === 'stage'` 的歌；匹配当前 hook 曲目时返回 hook 行（按本曲延迟平移），否则显式返回空数组，**不保留 Folia 在线音源的匹配结果**。`folium.lyrics.refresh()` 在 hook 更新/延迟调整时重建舞台。
- **控制面板**（`panel.mjs`）每 500ms 读一次 `status`；进度拖动通过 `seek` RPC 发给 main，暂停/上一首/下一首通过 `control` RPC。仅当 `status.control.supported` 为真（汽水音乐）时启用；其它播放器显示只读提示。
- **控制通道**（`lib/sodaTransport.cjs`）与 PlayerCap 自己的汽水 inspector 使用同一个 `transportPort`，不打开新端口、不注入新进程，也不经过 SMTC。每次控制动作都是短连接 CDP `Runtime.evaluate`，完成后关闭。
- **Stage 连接文件**仍然只读取，不写入：Windows `%APPDATA%\Folia\stage\connection.json`，Linux `$XDG_RUNTIME_DIR/folia/stage.json` / `~/.config/Folia/stage/connection.json`，macOS `~/Library/Application Support/Folia/stage/connection.json`；可用 `FOLIA_STAGE_CONNECTION_FILE` 覆盖。

## 命令

| 命令 | 作用 |
| --- | --- |
| PlayerCap 歌词桥：播放控制 | 打开控制面板 |
| PlayerCap 歌词桥：状态 | 显示 PlayerCap 连接、当前 hook 曲目/歌词/舞台状态 |
| PlayerCap 歌词桥：重新推送 | 重新读取 Stage 连接，重新推当前曲目与歌词 |
| PlayerCap：播放 / 暂停外部播放器 | 走 hook 控制外部播放器（汽水音乐），可绑全局快捷键 |
| PlayerCap：上一首（外部播放器） | 走 hook 切到上一首（汽水音乐），可绑全局快捷键 |
| PlayerCap：下一首（外部播放器） | 走 hook 切到下一首（汽水音乐），可绑全局快捷键 |

## 已知限制

- **只支持 PlayerCap 收录的播放器**。本地文件、其它播放器、浏览器媒体会话不再读取；以前由 SMTC/MPRIS/AppleScript 覆盖的播放器如果没有 PlayerCap 接入，现在不会显示。
- **只有汽水音乐可以写控制**。其它播放器按钮禁用并标为只读；不是 bug，也不存在系统媒体回退。
- **歌词完全取决于 PlayerCap 播放器适配**：某些播放器可能只有逐行、翻译受限、需要打开歌词面板、需要管理员权限，或尚未适配版本。PlayerCap 自己配置的偏移与面板的「歌词延迟」是两回事：后者仅在 Folia 舞台侧叠加。
- **Folia 舞台自己的播放按钮不控制外部播放器**；它只动舞台时钟。外部控制请用控制面板/命令/全局快捷键。
- **没有音频频谱/音频反应**：外部播放器模式下 Folia 没有本地音频信号；旧的频谱占位设置已移除。
- **PlayerCap 启动有约 10 秒隐私提示倒计时**：刚启用模组时面板会先显示未连接/正在启动，属于正常现象。
- **不保证非官方/修改版引擎可用**：PlayerCap 依赖各播放器的内存/CDP/inspector 结构；播放器更新后可能暂时不支持，等待上游 PlayerCap 更新。内置 exe 可能自行更新，暂存目录由上游维护。

## 开发

```powershell
npm install --ignore-scripts --no-audit --no-fund
npm test
```

测试（`node:test`，见 `.dev/*.test.cjs`）覆盖：

- `playerCapMapping` / `playerCapSession`：逐字/翻译/行级音译保留、`play_time` 基准、长间奏、负索引过滤、汽水 `all_lyrics` 先到再 `song_info` 的真正重键、纯音乐、两阶段封面、暂停/恢复/seek 时钟、断开清空；
- `playerCapClient`：真实本地 HTTP + WebSocket 模拟，测试 `/service-status`、`/ws`、`/ws` 自己重连、不可用状态；
- `sodaTransport`：在 `vm` 里模拟汽水主进程 inspector → rendererMain transportPort 的完整 `Runtime.evaluate`，验证每个动作的 service/method/arguments 和失败透传；
- `bridge.e2e`：用假 PlayerCap WS 与假 Stage API 跑完整主进程，验证 Stage 曲目/封面/时钟推送、hook 歌词 RPC、汽水先歌词后曲目、只读 QQ 控制拒绝、断开清空并冻结舞台时钟；
- `client`：用假 Folium API 验证只有 hook 歌词能进 `lyrics.transform`、无 hook 时显式清空、按歌曲保存的延迟不累积、命令映射到外部 hook 控制而不是 Folia 本地播放；
- 面板 UI 用独立 Playwright harness 实际点击验证（不在 `npm test` 中）。

### 文件

| 文件 | 说明 |
| --- | --- |
| `index.cjs` | main 入口，注册 status/lyrics/control/seek/resync/set-enabled RPC |
| `client.mjs` | client 入口：hook 歌词缓存、`lyrics.transform`、设置、命令、面板注册 |
| `panel.mjs` | 播放器面板的「播放控制」页 |
| `lib/playerCapClient.cjs` | PlayerCap HTTP/WS 只读客户端与重连 |
| `lib/playerCapSession.cjs` | 曲目/时钟/歌词状态机（无网络、无副作用） |
| `lib/playerCapMapping.cjs` | PlayerCap all_lyrics → Folia 行映射 |
| `lib/playerCapRunner.cjs` | 内置 PlayerCap 暂存、启动、复用、停止 |
| `lib/sodaTransport.cjs` | 汽水音乐 inspector hook 控制（进度/暂停/切歌） |
| `lib/stage.cjs` | Stage API 连接文件与 HTTP 客户端 |
| `playerCap/` | 内置的官方 PlayerCap v4.0.11 exe、许可、上游说明 |

## 许可

模组本体为 AGPL-3.0（见 `LICENSE`）。随包的 Metabox-Nexus-PlayerCap v4.0.11 为 MIT（Copyright (c) 2026 VTB-LINK），其许可与说明在 `playerCap/`；两者分别授权。
