# Third-party: Metabox-Nexus-PlayerCap

This mod bundles the unmodified official Windows x64 release of
**Metabox-Nexus-PlayerCap v4.0.11**.

- Upstream: <https://github.com/VTB-LINK/Metabox-Nexus-PlayerCap>
- Release: <https://github.com/VTB-LINK/Metabox-Nexus-PlayerCap/releases/tag/v4.0.11>
- License: MIT (see `LICENSE` in this folder; Copyright (c) 2026 VTB-LINK)
- Bundled archive: `Metabox-Nexus-PlayerCap.exe.gz` (gzip-compressed for the
  marketplace's 16 MB unpacked-mod limit; SHA-256 of the `.gz` file is
  `5ED932667DB01C24940540DB1AF8E79374B6E48B2B5B226A79F94FF83B2FEA69`)
- Executable after inflation: `Metabox-Nexus-PlayerCap.exe`
- SHA-256 of the inflated executable: `DAA6BBA7C8670E88BF84F84D797B0BB3C9E7CF831D4A0B1DDAE86A28F147931E`
- Upstream documentation included: `README.md`, `CONFIG.README.md`; the
  upstream default `config.yml` is included as the bundled distribution ships it.

## How smtc-bridge uses it

When the mod starts on Windows, `lib/playerCapRunner.cjs` copies the support
files to `%TEMP%\smtc-bridge\PlayerCap`, inflates the gzip archive there after
checking the pinned SHA-256 of the inflated bytes, and launches the executable with
`-addr 127.0.0.1:8765`. The command-line address overrides the upstream
`config.yml` default of `0.0.0.0:8765`, so the managed service listens on
loopback only. An already listening PlayerCap service, or a still-starting
existing PlayerCap process, is reused instead of launching a second copy. Only
a process started by the runner is stopped when the mod stops.

The mod consumes PlayerCap's read-only `/service-status` and `/ws` endpoints
for the track, artwork, clock and timed lyrics. Playback controls use the
write-capable hooks that PlayerCap opens for a player: SodaMusic's Node
inspector (`127.0.0.1:9229`) and the local renderer/CEF debugging sessions for
NetEase Cloud Music (`:9222`), KuGou (`:12233`) and Spotify (`:9223`).
PlayerCap v4.0.11 itself has no playback-control endpoints.

When a PlayerCap player has no write-capable hook (QQ Music, Apple Music,
WeSing, Kuwo Music), the mod may use Windows System Media Transport Controls
as a **control-only best-effort fallback**. That fallback is never used to
read tracks, lyrics, artwork or position: all read data still comes only from
PlayerCap's hook. COOL Radio remains read-only.

Environment overrides:

- `FOLIA_PLAYERCAP_AUTOSTART=0` disables the bundled launcher.
- `FOLIA_PLAYERCAP_HOST=host:port` connects to another PlayerCap instance (the
  bundled launcher is skipped for non-loopback hosts).
- `FOLIA_PLAYERCAP_EXE=path\to\exe` uses an already staged/custom executable.

## Privacy and updates (important)

PlayerCap is an independent upstream project and its release build follows its
own defaults:

- On startup it checks for a newer version and may download, verify and restart
  itself into that release.
- It shows a privacy notice in its console (captured in the mod log); in the
  release build the notice's countdown continues automatically.
- It reports crash diagnostics (Sentry) and anonymous usage/device statistics
  (PostHog, via `gateway.vtb.link`) as described by its notice, including
  system information, IP address and aggregate playback/feature metrics.
- To attach supported players it may restart them with a debug/inspection port
  (for example SodaMusic, Spotify or KuGou). Reading some players' memory may
  require Folia/PlayerCap to run as administrator.

The bundled `config.yml` is the upstream default. If you do not want the
managed service, set `FOLIA_PLAYERCAP_AUTOSTART=0`, point
`FOLIA_PLAYERCAP_HOST` at an instance you control, or disable the mod. This
notice is not legal advice; see the upstream repository for current behavior
and data-handling details.

## Included files

- `Metabox-Nexus-PlayerCap.exe.gz` — gzip-compressed official v4.0.11 Windows x64 release
- `LICENSE` — upstream MIT license
- `README.md`, `CONFIG.README.md` — upstream Chinese documentation
- `config.yml` — upstream default configuration (overridden by `-addr` at launch)
- `THIRD_PARTY_NOTICES.md` — this notice
