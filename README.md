# 系统媒体桥 SMTC Bridge

仓库：<https://github.com/furry-maimai-fork/smtc-bridge>

让 Folia 跟随系统里**正在播放的音乐 App**（Spotify、QQ 音乐、网易云音乐、酷狗、浏览器播放页等），显示曲目、封面、进度和歌词，而 Folia 自己不播放声音。

它是 Folia 的 [Stage API](https://github.com/chthollyphile/folia-major/blob/main/test/manual/stage-client/API_SCHEMA.md) 客户端：主进程从系统媒体会话读当前播放，把曲目、封面和时钟推给 Folia；界面进程用 Folia 已启用的在线音源（网易云 / QQ / 酷狗）按歌名、歌手匹配歌词，通过 `lyrics.transform` 交给舞台。

| 系统 | 读取方式 | 覆盖 |
| --- | --- | --- |
| Windows 10/11 | SMTC（`Windows.Media.Control`，Windows PowerShell 5.1） | 任何注册了 SMTC 的播放器：Spotify、QQ 音乐、网易云、Groove、浏览器里的 Media Session 等 |
| Linux | MPRIS 2（session D-Bus，内置纯 JS 客户端） | 任何导出 `org.mpris.MediaPlayer2` 的播放器：Spotify、Rhythmbox、VLC、Chromium/Firefox 等 |
| macOS | AppleScript（Spotify / Music） | **只覆盖 Spotify 和 Music（Apple Music）**；其他 App 没有公开的 now-playing API |

> Windows 需要 `powershell.exe` 5.1（PowerShell 7 投影不了 SMTC 的 WinRT 类型）。Linux 需要会话 D-Bus。macOS 首次读取会弹一次「自动化」权限，允许 Folia 控制 Spotify / Music 即可。

## 读哪些文件

只读、不写：

- Folia 的 Stage 连接文件：Windows `%APPDATA%\Folia\stage\connection.json`；Linux `$XDG_RUNTIME_DIR/folia/stage.json` 或 `~/.config/Folia/stage/connection.json`；macOS `~/Library/Application Support/Folia/stage/connection.json`。可以用环境变量 `FOLIA_STAGE_CONNECTION_FILE` 指到别处。
- 封面解码用的临时文件写在模组自己的缓存目录（`api.storage.paths.cache`），不再写系统临时目录，宿主清缓存时会一起清掉。

## 安装

1. 关闭 Folia。
2. 把整个 `smtc-bridge` 目录放进 Folia 的用户模组目录：
   - Windows：`%APPDATA%\Folia\mods\`
   - Linux：`~/.config/Folia/mods/`
   - macOS：`~/Library/Application Support/Folia/mods/`
3. 启动 Folia，在「设置 → 模组」里启用它（首次启用会有安全确认；会声明 `filesystem.data`，只用来存汽水的匿名设备号）。
4. 在「设置 → 连接与集成 → 舞台模式」打开开关，数据来源选 **Stage API**。
5. 回到首页，点「舞台」入口。

之后换歌、播放/暂停、拖动进度都会自动跟随系统播放器。Folia 的播放按钮只动舞台本地时钟，不会控制外部播放器；要控制外部播放器，用命令面板里的：

- `系统媒体桥：播放 / 暂停系统播放器`
- `系统媒体桥：下一首（系统播放器）`
- `系统媒体桥：上一首（系统播放器）`
- `系统媒体桥：状态`
- `系统媒体桥：重新推送`
- `系统媒体桥：重新匹配歌词`

这三个播放控制命令也出现在「设置 → 全局快捷键」里，可以自己绑键。

## 工作方式

```
Windows: SMTC ─┐
Linux:   MPRIS ├─▶ 主进程 lib/mediaSource.cjs ──▶ Stage API（曲目/封面/时钟）──▶ Folia Stage
macOS:   AppleScript ┘
                                   │
客户端 client.mjs：playback.songChanged → folium.omni 搜索/取词
                    → 缓存 → lyrics.transform + folium.lyrics.refresh()
```

- 各平台读取器每 450–750ms 轮询一次，并排除 Folia 自己的媒体会话：
  - Windows 排除 `Folia.exe` / `top.izuna.foliamajor`；
  - Linux 排除 `org.mpris.MediaPlayer2.folia*`；
  - macOS 只认 Spotify / Music，不会读 Folia 自己。
- 换歌时推一次 `POST /stage/lyrics`（含封面）；播放中每 4 秒推一次 `POST /stage/lyrics/clock` 纠正漂移。
- 时钟：
  - Linux MPRIS 的 `Position` 是实时读的，最准；
  - macOS AppleScript 的 `player position` 也是实时读；
  - Windows SMTC 的 position 不是可靠时钟，按 `LastUpdatedTime` 外推，播放器暂停/恢复/拖动时重锚。状态命令会显示 `精确` / `外推` / `暂停` / `未同步`。
- 封面：Windows 取 SMTC 缩略图；Linux 读 `mpris:artUrl`（`file://` 或 http）；macOS 取 Spotify 的 artwork URL。Music 没有可读的 artwork，封面会空着。
- 歌词按歌名、歌手、时长打分匹配；优先用网易云（匿名可用），QQ/酷狗搜索需要登录。**汽水音乐**走匿名车机协议（`/search/` + `/media/mget/`，不需要汽水账号），自动排在最后，也可以在「歌词来源」里单独选「汽水音乐」；返回 KRC 时带逐字时间轴。汽水搜索结果里翻唱很多，匹配会要求标题/歌手至少对得上，宁可没有歌词也不写错。汽水把「歌名 - 歌手」塞进 ARTIST、把当前歌词行塞进 TITLE 时，模组会先按 Lite 的规则拆回歌名/歌手再匹配。
- 汽水的代码在 `lib/qishui.cjs`，协议客户端是从 [`qishui-music-api`](https://github.com/GSQZ/qishui-music-api)（MIT）vendored 到 `lib/vendor/qishui/` 的；设备号存在模组数据里，只用于匿名 token。

## 歌词控制（播放器面板）

播放器面板新增「歌词控制」页签（命令面板里的「系统媒体桥：歌词控制」也能打开）：

- **本曲延迟**：`-3.00s` 到 `+3.00s`，步进 0.1s，滑块和 − / + 按钮；正数表示歌词更晚。每首歌独立保存，只作用于本模组显示的舞台歌词，和 Folia 全局歌词偏移互不影响（主窗口的偏移仍然照常生效）。
- **手动搜索歌词**：输入歌名/歌手回车，或点搜索；来源页签是网易云 / QQ 音乐 / 酷狗 / 汽水音乐。点一条结果就会把它的歌词应用到当前舞台歌曲，并覆盖本曲的自动匹配缓存；旁边的「自动匹配」会清掉本曲缓存重新走自动流程。
- 歌词匹配结果沿用 `lyrics.transform`，所以舞台上的逐字、翻译和延迟都按同一份数据走。

Folia 原生的 `LyricMatchWindow` 是宿主内部组件，而且会拒绝 stage 歌曲，模组不能直接打开；这里复刻了它的交互和外观，数据走 `folium.omni` 和汽水 RPC。等上游的 `folium.lyrics.match`（[#1390](https://github.com/chthollyphile/folia-major/issues/1390)）开放后，自动匹配会优先走宿主。

## 频谱（占位，等待上游 API）

系统音频采集和增益设置已经预留，但**当前还不能驱动 Folia 的内置样式**：

- 模组设置里有 `系统音频频谱（占位）` 和 `频谱增益`（0.25–3），开关与增益会同步到主进程的 `status().spectrum`，命令「系统媒体桥：状态」能看到占位状态；
- 内置样式读的是宿主的 `motionSignals.audioBands`，模组只有只读的 `ctx.audio`，没有写入接口；舞台模式也没有本地 `AnalyserNode`，所以内置样式不会收到模组采集的频谱。

上游 issue：[#1387 允许模组写入外部音频频谱](https://github.com/chthollyphile/folia-major/issues/1387)（相关 [#1326 宿主自己采集系统音频](https://github.com/chthollyphile/folia-major/issues/1326)）。接口开放后，模组会按平台的采集方式接上：

- Windows：WASAPI loopback（Electron desktop audio capture）；
- Linux：PulseAudio / PipeWire monitor source；
- macOS：ScreenCaptureKit / process tap。

增益会直接乘到推送的频段和频谱上；采集只在用户打开开关时运行，音频只在本机内存里分析，不保存、不上传。

## 已知限制

- **macOS 覆盖有限**：只支持 Spotify 和 Music。浏览器、VLC 等没有公开 now-playing API；要做只能带一个基于私有 MediaRemote 的原生 helper，本项目没有。
- **进度精度取决于播放器**：Windows 上 Chromium 系（网页播放器）只有在页面调用 `setPositionState` 时才更新 SMTC 位置；原生播放器通常会在暂停/拖动时更新。实在不准时可以用 Folia 自己的歌词偏移微调。
- **没有音频频谱**：外部播放时 Folia 没有音频信号，音频反应类样式会是平的。
- **Folia 的舞台按钮不控制外部播放器**：Stage API 模式下按钮只动本地舞台时钟；请用上面的命令/全局快捷键，或系统媒体键。
- **歌词匹配依赖 Folia 的在线音源**：没启用/没登录对应音源时可能匹配不到；关掉「自动匹配歌词」就只显示曲目和封面。
- 模组的 `main` 入口运行在主进程，有完整 Node 权限；本模组会启动 `powershell.exe` 子进程（Windows）或 `osascript`（macOS）来读系统播放，仅此而已。

## 开发

- `.dev/test-bridge.cjs`：起一个假的 Stage API，直接跑主进程逻辑（需要一个系统媒体会话，例如用浏览器播放 `.dev/probe` 里的页面）。
- `.dev/probe/index.html` / `index2.html`：测试用的 Media Session 页面（晴天 / 七里香），配 `track.mp3` 和 `cover.png`。
- Linux 的 MPRIS 客户端在 `lib/dbus/`，从 Folia 的 `electron/hifi/mpris` 取来（AGPL-3.0），只保留会话总线连接和 MPRIS 需要的方法/信号部分。
- 真机调试：把目录放进用户模组目录，启用后改文件会让信任失效，需要重新确认（或改完重新算 `mod-system.json` 里的 digest）。
