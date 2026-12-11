# Third-Party Notices & Attributions

**Lumine Play Studio** is licensed under the **Apache License, Version 2.0** (see [LICENSE](LICENSE)).
This project builds upon, integrates, references, or interoperates with the following third-party projects, SDKs, assets, and runtimes. All copyrights, patents, trademarks, and licenses remain with their respective owners.

---

## 1. Upstream Code, Protocol & Asset Attributions

| Component / Asset | Upstream Source & Pinned Revision | License | Usage in This Repository |
|---|---|---|---|
| **Lumine 2** (client action protocol, SASH server, prompts, cursor marker, sample screenshot) | [LumineResearch/Lumine2](https://github.com/LumineResearch/Lumine2) (`commit 149cc3e`) | Apache-2.0 | `services/control/action-protocol.mjs` and `services/control/sash.mjs` adapt the Lumine action and SASH `/health` and `/v1/chat/completions` protocols and the client's transient-error backoff. `services/control/lumine-prompt.mjs`, `default_prompt*.txt`, `prompts/`, and the Petit Planet profile adapt the upstream prompt structure and controls. `lumine-obs` adapts the client cursor marker for captured client rectangles. Setup and packaging scripts stage the optional pinned server. `preview/game-view.jpg` is sourced from upstream `Lumine2/game-view.jpg`. |
| **Lumine 2 Model Weights** | [LumineResearch/Lumine2 on Hugging Face](https://huggingface.co/LumineResearch/Lumine2) (`rev 64536d015fde3c5b519b05b314ada4c64beb646f`) | See upstream model card | Weight shard SHA-256 manifest in [models/lumine2-checksums.sha256.json](models/lumine2-checksums.sha256.json); downloaded locally at setup/runtime and never committed to git. |
| **Pi SDK** (`@earendil-works/pi-coding-agent`) | [earendil-works/pi](https://github.com/earendil-works/pi) (`v0.74.0`) | MIT | `services/planner/brain/` uses `createAgentSession()`, `AuthStorage`, and `ModelRegistry` for game observation and planning. |
| **Undici** | [nodejs/undici](https://github.com/nodejs/undici) (`v7.30.5`) | MIT | `services/planner/brain/web-tools.mjs` uses a dispatcher to validate the address used for public HTTP fetches. |
| **assistant-ui** (`@assistant-ui/react`, `@assistant-ui/react-ag-ui`) | [assistant-ui](https://www.assistant-ui.com/) (`0.15.38` / `0.1.13`) | MIT | Used in `app/src/` for streaming agent thread UI, tool traces, and approval gate interactions. |
| **AG-UI Protocol** (`@ag-ui/core`, `@ag-ui/client`) | [ag-ui-protocol/ag-ui](https://github.com/ag-ui-protocol/ag-ui) (`1.0.5`) | MIT | Used in `services/control/ag-ui.mjs` and `app/src/lib/agui-agent.ts` for agent event streaming and `requires-action` interrupts. |
| **Model Context Protocol TypeScript SDK** (`@modelcontextprotocol/sdk`) | [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk) (`1.32.2`) | MIT | Used in `services/mcp/` to expose `lumine-mcp` over stdio and local Streamable HTTP. |
| **Tauri v2** (`tauri`, `@tauri-apps/api`, `@tauri-apps/cli`) | [Tauri](https://v2.tauri.app/) (`2.12.5` / `2.13.0`) | Apache-2.0 OR MIT | Desktop shell, IPC, Win32 overlay window management, and Windows installer packaging in `app/src-tauri/`. |
| **MemeRig** | [blackplume233/MemeRig](https://github.com/blackplume233/MemeRig) | See upstream repository | Workflow scaffolding under `.memerig/`, `.agents/`, `.codex/`, `.omp/`, and `.pi/`. |

---

## 2. UI Design & Architecture References (Non-Vendored)

The frontend layout, interaction primitives, and visual language in `preview/index.html` and `app/src/` draw inspiration from and cite the following references (no external source files were copied verbatim):

- **AffectUI** ([https://affectui.com/](https://affectui.com/)) — Autonomy Dial, Approval Gate, Handoff Relay, and Mission Timeline interaction patterns.
- **uiarc** — Mission Stepper, Thinking Disclosure, and Tool Call Trace UI patterns.
- **apple-design-skill** ([https://github.com/dickwu/apple-design-skill](https://github.com/dickwu/apple-design-skill)) — Apple HIG × Liquid Glass token, geometry, and surface hierarchy conventions.

- **OBS Studio** ([obsproject/obs-studio](https://github.com/obsproject/obs-studio), GPL-2.0-or-later). Architecture reference for the separation of Windows window/display capture, GPU processing and preview/recording. The capture path in this repository is independently implemented in Rust with Windows APIs and contains no OBS Studio source, assets, or linked binaries.

---

## 3. Core Runtime, Library & Packaging Dependencies

- **Frontend / Node.js**: React (`19.2.0`), Vite (`7.3.8`), Tailwind CSS (`4.3.5`), RxJS (`7.8.1`), TypeScript (`5.9.3`), `ws` (`8.23.1`), `typebox` (`1.4.7`), `yaml` (`2.9.1`), `zod` (`4.6.7`).
- **Rust (`app/src-tauri/Cargo.toml`)**: `serde`, `serde_json`, `ureq`, `uuid`, `windows` (`windows-rs`, Apache-2.0 / MIT).
- **Legacy Python regression tests (`services/session/requirements.txt`)**: `Pillow`, `psutil`, `pywin32`.
- **Bundled / External Runtimes (Packaging)**:
  - **Node.js** (`22.17.1`, MIT and third-party notices: [LICENSE](https://github.com/nodejs/node/blob/v22.17.1/LICENSE))
  - **FFmpeg** (Gyan 9.0.1 full build, GPL-enabled; [FFmpeg Legal](https://ffmpeg.org/legal.html) · [Gyan Builds](https://www.gyan.dev/ffmpeg/builds/)) — This source repository does not check in FFmpeg binaries. Any packaged distribution that bundles a GPL-enabled FFmpeg build must comply with the GNU General Public License for the bundled FFmpeg component (or substitute an LGPL build).
  - **NSIS / Inno Setup** — Windows installer packaging tooling.

---

## 4. Third-Party Game Names & Trademarks

Built-in declarative presets in `extensions/` and documentation reference third-party games and launchers solely for local window matching, user-configured key hints, and interoperability:

- **《蓝色星原：旅谣》 / Azur Promilia** (`extensions/azur-promilia.json`)
- **《星布谷地》 / Petit Planet** (`extensions/petit-planet.json`)
- **《Samsara Room》** (`extensions/samsara-room.json`)
- **Playnite**, **WeGame**, **HoYoPlay**, **Steam** (referenced launchers/platforms)

All game titles, logos, executables, and trademarks are the property of their respective owners. Lumine Play Studio is an independent tool and is not affiliated with, endorsed by, or sponsored by any game publisher or platform. No proprietary game assets or binaries are distributed in this repository.
