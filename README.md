# PlayerCap 歌词桥（smtc-bridge）0.7.8

仓库：<https://github.com/furry-maimai-fork/smtc-bridge>

让 Folia 跟随**外部播放器**显示歌词、封面、实时进度；控制面板和一条覆盖在宿主原播放条位置上的 Folia 同款悬浮控制条可以直接控制外部播放器。Folia 自己不播放声音。

> 模组 id 与安装目录继续保留为 `smtc-bridge`，可以从旧版直接更新。**读取路径（曲目、封面、进度、歌词、时钟）仍然 100% 只走 PlayerCap hook**，不读取 SMTC / MPRIS / AppleScript，也不会在线匹配歌词。0.7.0 为没有可写 hook 的播放器增加了一个**只用于控制**的 Windows 系统媒体兜底；它不会用于读取。

> **0.7.8**：模组市场体积上限已放宽到 **24 MB**，不再需要压缩——取消 0.7.1 起的 `.exe.gz`，随包直接附带官方未修改的 **`playerCap/Metabox-Nexus-PlayerCap.exe`**（19,024,896 字节，SHA-256 `DAA6BBA7C8670E88BF84F84D797B0BB3C9E7CF831D4A0B1DDAE86A28F147931E`）。启动时直接复制到临时目录运行，不再解压；当前整个模组解包约 **19.25 MiB**，低于 24 MB 上限。功能与 0.7.7 相同。
>
> **0.7.7**：加快切歌响应。手动点上一首/下一首成功后立即进入快速轮询窗口；播放剩余 ≤ 8 秒时提前预轮询；任何新歌只要还在等待歌词，就每 120ms 持续向 PlayerCap 的 `/song_info`、`/all_lyrics` 重试，直到拿到匹配新歌的歌词（含纯音乐空歌词）或 15 秒重试窗口结束。并阻止旧歌缓存歌词在新歌等待期间把曲目覆盖回去。
>
> 0.7.6：自动恢复卡在 `waiting_process` / `player_running: []` 的旧 PlayerCap 服务；0.7.5：自动配置宿主舞台设置并连接。
>
> 0.7.5：启动后自动把 Folia 舞台来源设为 **Stage API**、打开**舞台模式**并自动连接；`FOLIA_STAGE_AUTOCONFIG=0` 可关闭。
>
> 0.7.4：预览图宣传「拖动进度 · 即时反馈」（已跳转到 1:12）；0.7.2 修复为经宿主真正 Stage 入口进入舞台；0.7.1 用 `.exe.gz` 满足市场体积上限。

## 0.7.x 新增

- **切歌快速轮询（0.7.7）**：新增 `lib/playerCapFastWatch.cjs`。正常仍由 `/ws` 实时事件驱动；在以下窗口额外以约 120ms 间隔读取本机 PlayerCap 的 `/song_info` 与 `/all_lyrics`，作为同样原始事件送入 session：
  - 悬浮条/控制面板的 `next`/`previous` 成功返回后立即开始，直到检测到不同曲目且新歌词已就绪；
  - 每秒时钟检查发现正在播放且剩余 ≤ 8 秒时提前开始，覆盖自然播到末尾/自动下一首；
  - `song_info_update` 已切到新歌但歌词仍 `awaitingLyrics` 时持续重试（前2.5秒 UI 的 pending 宽限到期后也不放弃），最长 15 秒重试窗口；纯音乐 `count=0` 空歌词也算已取得。
  - session 保护：新歌正在等歌词时，迟到的上一首 `all_lyrics` 会被丢弃，不会把新曲目覆盖回旧曲；汽水 `all_lyrics` 早于 `song_info` 的合法顺序仍保留。
- **恢复卡死的旧 PlayerCap 服务（0.7.6）**：`PlayerCapRunner` 在复用 `127.0.0.1:8765` 前会读取 `/service-status`。若它是真正的 PlayerCap（有版本号）且 `player_running: []`，说明它卡在 `waiting_process` 空闲态；此时用 `netstat` 找到监听 PID、用 `tasklist` 确认映像名是 `Metabox-Nexus-PlayerCap.exe`，`taskkill` 后等待端口释放，再启动随包 v4.0.11 新实例。正在运行播放器的已有服务仍照常复用；不是 PlayerCap 或无法结束的进程不会动。
- **自动配置宿主并连接（0.7.5）**：`lib/hostAutoSetup.cjs` 在 Folia 主窗口就绪后通过宿主自己的 preload API（`window.electron.getStageStatus()`、`saveSettings('STAGE_MODE_SOURCE','stage-api')`、`setStageEnabled(true)`）执行与设置页相同的 IPC：把舞台数据来源设为 **Stage API**、打开**舞台模式**。宿主随即启动本地 Stage API、写出 `stage/connection.json` 并推送更新后的状态；`bridge.cjs` 收到成功结果后立即 `refreshStage(true)` 自动连接，并把当前 PlayerCap hook 曲目推给舞台。不需要编辑宿主 `config.json`，不会覆盖其它设置；已配置好时是幂等的（仍会 await `setStageEnabled(true)` 让服务同步）。设置 `FOLIA_STAGE_AUTOCONFIG=0`（或 `false/off`）可关闭自动配置；状态命令的 `autoSetup` 显示 pending/ready/failed/disabled。

- **悬浮控制条（播放页 `app.overlay` 图层）**：注册为 Folium `stageLayers` 的 `app.overlay` 条目，不是另一个系统进程。PlayerCap 有外部曲目时，自动把宿主原来的底部胶囊 `[data-ponder="player-bar"]` 占住/隐藏，在它的**同一底边、同一水平中心、同一展开宽度**上显示一条 Folia 风格的控制条：
  - 左侧 48px 圆形播放/暂停按钮，右侧两个 34px 圆形槽位按钮（上一首 / 下一首）；
  - 中间 14px 粗体曲名 + 与 Folia 相同的 `当前时间 / 进度条 / 总时长` 排布；
  - 同样的圆角玻璃胶囊、`backdrop-filter` 毛玻璃、阴影、暗/亮主题、轨道/填充/悬停滑块颜色与图标比例；
  - 进度拖动/点击、键盘方向键、松手跳转；操作结果用胶囊上方的小提示条反馈；
  - 点击胶囊本体（曲名/空白处，不包含按钮、进度条等控件）会走 `stageNavigation.mjs`：先 `folium.ui.navigate('home')`，等首页渲染后点击宿主真正的 Stage 入口 `[data-stage-active]`，由宿主的 `openStagePlayer` 切换到 **Stage 播放上下文**再进入播放页。这样进入的是跟随外部播放器进度移动的舞台歌词，而不是普通 Folia 本地歌词可视化。找不到 Stage 入口时会退回 `navigate('player')` 并提示检查「舞台模式」是否开启、来源是否选了 Stage API；
  - 无外部曲目、PlayerCap 断开、宿主播放条本身隐藏或不在播放页时自动撤下，**恢复宿主原来的播放条**，不会留下一个挡住 Folia 本地播放器的空壳；
  - 整个图层 `interactive: false`、容器 `pointer-events: none`，只有胶囊本身接收指针，不会挡住页面其它区域。
- **多种播放器 hook 控制**：不再只有汽水音乐。
- 控制面板的提示会显示当前实际使用的 backend，例如「网易云音乐 renderer hook」「酷狗 SuperCall hook」或「Windows 系统媒体控制（仅控制）」。

### 进度 / 上一首 / 下一首现在怎么工作

PlayerCap v4.0.11 自己的 `/ws`、`/control` 等接口是只读的；README 能力表里的「进度/跳转」主要是它能**读到**播放器里的位置/跳转，并不表示已经向外部开放了写控制。我们逐个接上了各播放器**实际已经打开的可写 hook**：

| 播放器 | 进度 / 播放暂停 / 上一首 / 下一首 | 使用通道 |
| --- | --- | --- |
| 汽水音乐 `sodamusic` | ✅ 全部 | PlayerCap 打开的 Node inspector `127.0.0.1:9229` → 汽水 `transportPort`：`seekSeconds` / `resume` / `suspend` / `playNext` / `playPrevious` |
| 网易云音乐 `cloudmusicv3` | ✅ 全部 | PlayerCap 打开的 renderer CDP `127.0.0.1:9222`：点击底部播放条自身的播放/暂停/上一首/下一首按钮，进度用可信 CDP 鼠标事件点它自己的进度滑杆（实测 3.x 官网版） |
| 酷狗音乐 `kugou` | ✅ 全部（取决于该版本是否实现 841） | PlayerCap 已接入的 CEF 调试页 `127.0.0.1:12233` → 酷狗官方页面 `external.SuperCall(841,{status:'play'/'pause'/'next'/'prev'/'seek',position:ms})` |
| Spotify `spotify` | ✅ 全部 | PlayerCap 打开的 CEF CDP `127.0.0.1:9223`：`xpui` 页面的官方播放控制按钮与进度条，通过 renderer click + 可信指针事件 |
| QQ 音乐 `qqmusic` | ⚠️ 仅系统兜底 | PlayerCap 用内存读是只读的，没有 CDP hook。按钮走 Windows 系统媒体控制（仅写控制）：播放/暂停/上下曲；seek 取决于 QQ 音乐是否实现了 `TryChangePlaybackPositionAsync` |
| Apple Music `applemusic` | ⚠️ 仅系统兜底 | 同上；Apple Music 一般有系统媒体会话，seek 是否接受取决于版本/状态 |
| 全民 K 歌 `wesing` | ⚠️ 仅系统兜底 | 同上；若没有注册 Windows 媒体会话则无法控制 |
| 酷我音乐 `kuwo` | ⚠️ 仅系统兜底 | PlayerCap 的酷我 CDP 只提供读取。按钮走系统媒体控制，是否能 seek 取决于酷我版本 |
| COOL Radio `coolradio` | ❌ 只读 | 只有电台元数据/状态，没有可用写控制，面板与悬浮条按钮禁用 |
| 其它播放器 / 本地文件 | ❌ 不读取、不匹配 | — |

**关于系统兜底（必须知道）**：

- 这四个（QQ / Apple Music / 全民K歌 / 酷我）没有找到可用的 write hook，所以用的是 Windows `GlobalSystemMediaTransportControlsSessionManager` 的 `TryPlayAsync / TryPauseAsync / TryTogglePlayPauseAsync / TrySkipNextAsync / TrySkipPreviousAsync / TryChangePlaybackPositionAsync`。
- 它由 `lib/systemControl.ps1`（Windows PowerShell 5.1 WinRT 投影）执行，**只在点击控制按钮时调用，不参与曲目/歌词/时钟读取**。这是为了尽量覆盖所有「PlayerCap 能显示且系统愿意接受控制」的播放器，不是保证每个版本/每首歌都能控制。失败会明确提示 `no-session` / `seek-not-supported` / `not-supported`，不会假装成功，也不会把失败转成读取回退。
- 需要播放器自己注册了 Windows 媒体会话并在当前会话中可匹配到；如果同时开着多个播放器，兜底会按 PlayerCap 当前播放器 id 匹配对应 AUMID，匹配不到就不操作，避免错控别的播放器。
- 歌词/曲目/进度/封面/时钟依然只来自 PlayerCap hook；即使系统兜底不可用，歌词跟随仍正常。

## 内置 PlayerCap（直接内置，无需另装）

- 随包 **`playerCap/Metabox-Nexus-PlayerCap.exe`**：官方 v4.0.11 Windows x64 release 的未修改原文件（19,024,896 字节，SHA-256 `DAA6BBA7C8670E88BF84F84D797B0BB3C9E7CF831D4A0B1DDAE86A28F147931E`）。市场解包上限已为 24 MB，因此 0.7.8 起直接内置普通 exe，**不再使用 `.exe.gz` 压缩/解压**。MIT，许可见 `playerCap/LICENSE`，说明见 `playerCap/README.md`、`playerCap/CONFIG.README.md`、`playerCap/THIRD_PARTY_NOTICES.md`。
- Windows 上模组启动时自动暂存到 `%TEMP%\smtc-bridge\PlayerCap`，以 `-addr 127.0.0.1:8765` 启动，只监听回环。已有且正在使用播放器的服务复用；默认端口若只有空闲卡死的旧服务则按 0.7.6 自愈重启为随包实例；已有同名进程在启动中则等待它，不抢跑第二个；非默认端口/外部地址不会误判。只有由本模组启动的子进程会在停止时用 `taskkill /T /F` 结束。
- 非 Windows 不启动内置程序。环境变量：
  - `FOLIA_PLAYERCAP_AUTOSTART=0`：不自动启动内置服务（仍可连接已有实例）。
  - `FOLIA_PLAYERCAP_HOST=host:port`：改用外部实例（非回环地址不启动内置程序），默认 `127.0.0.1:8765`。
  - `FOLIA_PLAYERCAP_EXE=path`：用已放行/自定义的 exe，不再暂存。
- **隐私/更新**：PlayerCap 是独立第三方，官方 release 按默认设置可能自动检查更新并重启到新版本、上报匿名设备/功能统计（PostHog，经 `gateway.vtb.link`）和崩溃诊断（Sentry），可能重启汽水/Spotify/酷狗等播放器或请求管理员权限，部分播放器需要管理员权限读内存。详见 `playerCap/THIRD_PARTY_NOTICES.md` 与上游 README。不要用时设 `FOLIA_PLAYERCAP_AUTOSTART=0` 或停用模组。

## 歌词（仍然 hook-only）

- 逐字时间、翻译、行级音译（`roma_text`）直接来自 PlayerCap 的 `all_lyrics`；采用 `play_time` 基准（已包含 PlayerCap 每种播放器的延迟），不重复叠加 PlayerCap 的全局偏移。
- 新曲先到 `song_info_update` 时清空旧歌词并等待 hook；`count=0` 的 `all_lyrics` 或 `lyric_idle` 会清空/标记纯音乐。**没有在线歌词、歌词 API 或系统媒体读取兜底**。
- 处理了汽水直播切歌时 `all_lyrics` 早于 `song_info_update` 的情况：先按 `all_lyrics.title` 建临时曲目，随后用真正的歌名/歌手重键并保留新歌词、时长与进度；封面两阶段更新（URL → base64）也不会丢图或串到下一首。
- 当前曲目没有 hook 歌词时 `lyrics.transform` 显式返回空数组，不会把 Folia 在线音源的匹配结果留在舞台上。
- 旧版的在线歌词搜索/rematch 命令、汽水匿名歌词源、SMTC/MPRIS/AppleScript 读取器与 PowerShell 系统媒体轮询脚本已全部删除。

## 控制面板（播放器面板 →「播放控制」）

- 曲名/歌手、hook 歌词状态（行数、逐字、加载中/未找到）、当前播放器/backend。
- 可拖动进度条、当前时间/总时长、上一首、播放/暂停、下一首。
- 本曲歌词延迟 `-3.00s ~ +3.00s`（0.05 步进，按钮 0.1s，正数更晚，按歌曲保存，仅影响舞台 hook 歌词）。
- 命令面板入口「PlayerCap 歌词桥：播放控制」；命令 `toggle / next / previous` 仍可绑定全局快捷键。
- 控制不可用（如 COOL Radio）时按钮禁用并显示原因。

## 悬浮控制条（播放页）

- 由 `client.mjs` 注册到 `folium.registries.stageLayers`：`{ id:'hook-player-bar', slot:'app.overlay', interactive:false }`，因此需要清单中的 `stageLayers` 权限。`app.overlay` 仅在真实播放页/主窗口挂载，不进入设置预览、OBS 来源或导出窗口。
- `overlay.mjs` 每 180ms 量宿主原 `[data-ponder="player-bar"]` 的 `getBoundingClientRect()`，读取它的底边、中心、祖先可见状态；映射为我们的固定定位锚点（同底边、同中心、宽度 `min(512px,100vw)`，内边距和胶囊宽度沿用 Folia 的 32rem/16px 约束）。同时读取 `ctx.getTheme().isDaylight` 切亮/暗玻璃。
- 激活时在 document root 加 `smtc-hook-bar-overlay-active`，用单条 CSS 把宿主原胶囊透明并禁用指针，避免两条重叠；隐藏/断开/宿主原条被用户设置隐藏时移除 class 恢复原条。
- 悬浮条和面板读同一份 `status.control`，支持时启用；按钮通过 `control` / `seek` RPC 走与面板相同的 backend/兜底。它不会直接调用 Folia 本地播放控制。
- 顶部提示条会显示操作结果和错误原因（没有控制入口、调试通道未就绪、系统无媒体会话、seek 不被播放器等）。

## 工作方式

```
┌──────────────────────────────┐
│ 内置 Metabox-Nexus-PlayerCap │  (子进程，仅 127.0.0.1:8765)
└──────────────┬───────────────┘
               │ /service-status, /ws（只读 hook）
               ▼
lib/playerCapClient ─▶ lib/playerCapSession ─▶ lib/bridge ──▶ Folia Stage API
                                                   │
                                                   ├─ rpc send 'track' / 'lyrics'
                                                   ▼
client.mjs → lyrics.transform → 舞台歌词
     │
     ├─ registries.stageLayers (app.overlay) ─▶ overlay.mjs：悬浮控制条盖住 [data-ponder="player-bar"]
     └─ registries.playerPanelTabs ───────────▶ panel.mjs：播放控制页

面板/悬浮条 ─▶ folium.rpc 'control' | 'seek' ─▶ lib/bridge.control()
                                                   │
              ┌────────────────────────────────────┼─────────────────────────────┐
              ▼                                    ▼                             ▼
  sodamusic: lib/sodaTransport        cloudmusicv3 / kugou / spotify     QQ/Apple/WeSing/Kuwo
  inspector 9229 → transportPort      lib/cdpPageTransport（各自调试端口） lib/systemTransport（仅控制）
  seekSeconds/resume/suspend/         网易云 DOM 点击+可信指针 seek       Windows SMTC Try*Async
  playNext/playPrevious               酷狗 SuperCall(841)                 仅在点击按钮时，不参与读取
                                      Spotify 官方按钮+进度条点击
```

- **Stage 时钟**：`PlayerCapSession` 维护播放位置锚点（播放中按墙钟外推，暂停冻结，`playback_resume` 兼作 seek 通知），`bridge.cjs` 播放中每 4s 或状态变化/seek 时强制 `/stage/lyrics/clock`。持续推送封面、时长、暂停状态；断开时把 Stage 时钟冻结并清空 hook 状态。
- **Stage 连接文件只读**：Windows `%APPDATA%\Folia\stage\connection.json`，Linux `$XDG_RUNTIME_DIR/folia/stage.json` / `~/.config/Folia/stage/connection.json`，macOS `~/Library/Application Support/Folia/stage/connection.json`；可用 `FOLIA_STAGE_CONNECTION_FILE` 覆盖。
- **权限**：`filesystem.data` 用于 client 通过 `folia.storage` 保存歌词延迟；`stageLayers` 用于注册 `app.overlay` 悬浮条。main 入口本身有完整 Node 权限（启动内置程序、读 Stage 连接、调用本机调试端口与系统控制辅助脚本）。

## 安装

1. Folia 桌面版 0.8.0+；在「设置 → 模组」打开模组系统和社区模组。
2. 在 [GitHub Releases](https://github.com/furry-maimai-fork/smtc-bridge/releases) 下载 `smtc-bridge-0.7.8.zip`，拖进模组页安装；或解压整个目录到 `%APPDATA%\Folia\mods\smtc-bridge`。
3. 启用并确认安全提示（0.7.0 新增 `stageLayers` 权限：在播放页叠加控制条）。PlayerCap 首次启动有约 10 秒隐私提示倒计时。
4. **无需手动设置**：0.7.5 会在主窗口就绪后自动把「设置 → 连接与集成 → 舞台模式」的来源设为 **Stage API** 并打开舞台模式，然后自动连接 Stage API（宿主写出连接文件）和内置 PlayerCap。若使用旧宿主/自动配置失败，可手动选择 Stage API 并打开舞台模式；设置 `FOLIA_STAGE_AUTOCONFIG=0` 可禁用自动配置。
5. 在 PlayerCap 支持的播放器里播放音乐，播放页底部原播放条位置会出现 Folia 风格的悬浮控制条。播放器面板「播放控制」页也可操作。

## 已知限制

- **「进度/跳转」能力表≠写接口**：PlayerCap 能读到不代表能设置。可写 hook 的可靠实测为汽水音乐、网易云音乐（本机实测 3.1.x）、酷狗（社区验证 841，取决于版本）、Spotify（基于其稳定 `data-testid` 页面按钮；本机未安装无法实机点验）。其余四家只有系统兜底，是否成功取决于播放器的 Windows 媒体会话实现与当前版本。
- 页面级 hook（网易云/Spotify/酷狗）依赖播放器自身 DOM/页面桥与版本；播放器大改 UI 后需更新选择器或等待上游。失败时会显示原因，不会回退到 SMTC 读取或在线歌词。
- 系统兜底是 best-effort 控制；它只在 Windows PowerShell 5.1 可用环境生效，可能有 0.5–2 秒启动开销，不支持时只影响控制，不影响 hook 歌词。
- 仍只支持 PlayerCap 收录并能成功接入的播放器。本地文件、其它播放器不再读取。
- 外部播放模式下 Folia 没有本地音频频谱；旧频谱占位设置已删除。
- 悬浮条覆盖在 Folia 播放页内，不是置顶于整个桌面的独立 OS 窗口；它只在主窗口且宿主原播放条可见时出现。若用户关闭 Folia 的底部控制条或控件自动隐藏，它会让位。
- Folia 自己的舞台播放按钮仍只动舞台时钟；外部控制请用悬浮条、控制面板、命令或全局快捷键。

## 开发

```powershell
npm install --ignore-scripts --no-audit --no-fund
npm test
```

测试（`node:test`，`.dev/*.test.cjs`）覆盖：

- hook 歌词映射/状态机：逐字时间、翻译、行级音译、`play_time`、长间奏、纯音乐、汽水 `all_lyrics` 先到重键、两阶段封面、暂停/恢复/seek 时钟、断开清空；
- PlayerCap 客户端：真实本地 HTTP + ws 模拟 `/service-status`、`/ws`、断线自愈；
- 汽水 inspector：在 `vm` 中模拟主进程 → `executeJavaScript` → 汽水 `transportPort`，验证每个动作 service/method/arguments 与失败透传；
- 多播放器 CDP：模拟网易云（DOM 按钮与进度条可信指针）、酷狗（在 `vm` 中执行页面表达式验证 `SuperCall(841)` 全动作）、Spotify（按钮/进度条）以及离线/失败原因；
- 系统兜底：模拟 `powershell.exe` 输出，验证参数转发、超时/无会话/seek 不支持原因，以及只对四个兜底播放器生效；
- 主进程端到端：假 PlayerCap WS + 假 Stage API，验证 Stage 曲目/封面/时钟、hook 歌词 RPC、汽水先歌词后曲目、只读 COOL Radio 拒绝、断开清空；
- client：假 Folium API 验证 hook-only `lyrics.transform`、无 hook 清空、每曲延迟不累积、命令映射、stageLayers 注册；
- 舞台进入：假首页与 Stage 入口元素验证先导航首页、再点击 `[data-stage-active]` 让宿主切换 Stage 上下文，隐藏/缺失入口时安全回退并提示；
- 悬浮条：独立 Playwright Chromium 夹具，验证覆盖同底边/同中心/同宽、隐藏宿主原条、按钮/进度/暂停后图标、只读禁用、断开恢复原条，控制台零错误；
- 还实机验证了内置 PlayerCap exe 暂存启动（127.0.0.1 回环）与真实网易云音乐 3.1.x 的暂停/继续/进度跳转。

### 文件

| 文件 | 说明 |
| --- | --- |
| `index.cjs` | main 入口，注册 status/lyrics/control/seek/resync/set-enabled RPC |
| `client.mjs` | client 入口：hook 歌词缓存、`lyrics.transform`、设置、命令、面板/悬浮条注册 |
| `overlay.mjs` | `stageLayers` `app.overlay` 悬浮控制条 |
| `panel.mjs` | 播放器面板「播放控制」页 |
| `lib/playerCapClient.cjs` | PlayerCap HTTP/WS 只读客户端与自动重连 |
| `lib/playerCapSession.cjs` | 曲目/时钟/歌词状态机 |
| `lib/playerCapMapping.cjs` | `all_lyrics` → Folia 行映射 |
| `lib/playerCapRunner.cjs` | 内置 PlayerCap 暂存、启动、复用、停止 |
| `lib/sodaTransport.cjs` | 汽水 inspector hook 控制 |
| `lib/cdpPageTransport.cjs` | 网易云 / 酷狗 / Spotify 页面级 hook 控制 |
| `lib/hookTransport.cjs` | 可写 hook 注册表与多播放器路由/能力表 |
| `lib/systemTransport.cjs` / `lib/systemControl.ps1` | 仅控制的 Windows 系统媒体兜底 |
| `stageNavigation.mjs` | 点击悬浮条时通过宿主真实 Stage 入口进入舞台 |
| `lib/stage.cjs` | Stage API 连接文件与 HTTP 客户端 |
| `playerCap/` | 内置官方 PlayerCap v4.0.11 的普通 `.exe`、许可、上游说明 |

## 许可

模组本体为 AGPL-3.0（见 `LICENSE`）。随包 Metabox-Nexus-PlayerCap v4.0.11 为 MIT（Copyright (c) 2026 VTB-LINK），其许可见 `playerCap/LICENSE`。
