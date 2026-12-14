# Video Intelligence MCP (VIM)

> **Help AI agents understand more about a video while consuming less unnecessary context.**

**Video Intelligence MCP (VIM)** is a standalone, local-first, security-hardened [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server built in TypeScript using the official `@modelcontextprotocol/sdk`. It enables AI coding and debugging agents (**Claude Code**, **Cursor**, **Gemini CLI**, **Windsurf**, **VS Code**) to analyze screen recordings and videos accurately while minimizing redundant frame extraction and vision token consumption.

---

## Why Video Intelligence MCP?

Traditional video-to-LLM tools extract fixed-interval screenshots and dump dozens of base64 images directly into the AI context window—wasting tokens on static frames while still missing brief error popups or fast UI transitions.

VIM takes a **progressive, event-preserving, computer-vision pipeline** approach:

1. **Metadata First (`inspect_video`):** Probes duration, resolution, FPS, codecs, and audio streams via `ffprobe` without decoding frames.
2. **Adaptive Analysis (`analyze_video`):** Detects visual scene cuts **and** localized UI updates (using hybrid 64-bit `dHash` + `16×12` spatial block pixel-diff metrics), preserves **before / during / after** interaction context, applies an explicit `EvidenceBudget`, and stores optimized frames locally under a stable `analysis_id`—returning a compact evidence index with **zero inline base64 images**.
3. **Chronological Timeline (`get_video_timeline`):** Returns timestamped events, scenes, deduplicated OCR excerpts, and transcript links while clearly separating measured observations from inferred context.
4. **Selective Frame Retrieval (`get_video_frames`):** Fetches only the specific `frame_ids` or time windows the agent asks to inspect, with bounded pagination and optional resizing/re-encoding.
5. **Pixel-Level Frame Comparison (`compare_video_frames`):** Computes MAE, RMSE, `dHash` Hamming distance, changed-pixel ratio, spatial bounding boxes, and an optional visual difference overlay PNG—without hallucinating semantic claims.
6. **Optional Local Audio & OCR:** Supports native **Tesseract** OCR (run on full-resolution pre-optimized frames with consecutive-text deduplication and error-keyword highlighting) and optional local **whisper.cpp** speech transcription (with `volumedetect` silence gating).

---

## Prerequisites

- **Node.js LTS** (`>=20.0.0`)
- **FFmpeg & ffprobe** (required)
- **Tesseract OCR** *(optional — for `include_ocr: true`)*
- **whisper.cpp** + local `ggml` model *(optional — for `include_audio: true`)*

See [Installation Guide](docs/INSTALLATION.md) for Ubuntu Linux, Windows, and macOS setup commands.

Verify host dependencies at any time:

```bash
npx -y video-intelligence-mcp --check-deps
```

---

## Quick Start (Claude Code & MCP Clients)

### Claude Code

```bash
claude mcp add video-intelligence \
  -e VIDEO_INTELLIGENCE_ALLOWED_DIRS="$HOME/videos,$HOME/Downloads" \
  -e VIDEO_INTELLIGENCE_DATA_DIR="$HOME/.local/share/video-intelligence" \
  -- npx -y video-intelligence-mcp
```

Or add to `.mcp.json` / `~/.claude.json` (see [`examples/claude-code/mcp-config.json`](examples/claude-code/mcp-config.json) and [`examples/clients/mcp-clients.md`](examples/clients/mcp-clients.md)):

```json
{
  "mcpServers": {
    "video-intelligence": {
      "command": "npx",
      "args": ["-y", "video-intelligence-mcp"],
      "env": {
        "VIDEO_INTELLIGENCE_ALLOWED_DIRS": "/home/user/videos,/home/user/Downloads",
        "VIDEO_INTELLIGENCE_DATA_DIR": "/home/user/.local/share/video-intelligence"
      }
    }
  }
}
```

> **Security Default:** If `VIDEO_INTELLIGENCE_ALLOWED_DIRS` is omitted, VIM permits reads **only** from your OS `Downloads` directory and prints a configuration reminder on `stderr` and in path-rejection errors.

---

## V1 MCP Tools

| Tool | Purpose | Images Returned? |
|---|---|---|
| `inspect_video` | Fast technical inspection (duration, resolution, FPS, codecs, audio, size) | No |
| `analyze_video` | Multi-stage adaptive analysis, deduplication, OCR, audio, budget enforcement | No (returns `analysis_id` + frame refs) |
| `get_video_timeline` | Chronological events, scenes, frame refs, OCR & transcript references | No |
| `get_video_frames` | Bounded selective retrieval by `frame_ids` or time window with resize options | Yes (`ImageContent`) |
| `compare_video_frames` | Pixel-level metrics (MAE, RMSE, dHash, bounding box) & diff overlay | Optional PNG overlay |
| `get_video_transcript` | Timestamped speech segments from local `whisper.cpp` with search/range filter | No |

### Optimization Modes

| Mode | Default Max Frames | Max Dimension | Image Quality | Use Case |
|---|---|---|---|---|
| `conservative` | `36` | `1280px` | `82` | Complex debugging flows, dense UI interactions |
| `balanced` *(default)* | `18` | `1024px` | `74` | General screen recordings, bug repros, workflow analysis |
| `aggressive` | `8` | `768px` | `60` | Quick overviews and strict token budgets |

---

## Security Highlights

- **Strict Path Allowlisting + Symlink Containment:** Every path is resolved via `fs.realpath()` and verified against `VIDEO_INTELLIGENCE_ALLOWED_DIRS` (defaulting safely to `Downloads`).
- **No Unsolicited Network Access:** Rejects `http://`, `https://`, `file://`, and other URI schemes. Never downloads models silently.
- **No Shell Interpolation:** Spawns external binaries via argument arrays (`shell: false`) with hard process timeouts (`SIGTERM` -> `SIGKILL`) and buffered output limits.
- **Untrusted Media Guardrails:** Enforces configurable max file size (`2048 MB`), max duration (`3600s`), and max candidate frame caps (`240`).
- **Zero `stdout` Pollution:** All logs and diagnostics emit exclusively to `stderr`.

Read the full security model in [SECURITY.md](docs/SECURITY.md).

---

## Development, Testing & Benchmarking

```bash
npm install
npm run typecheck
npm run build
npm test
npm run benchmark
```

The automated Vitest suite synthesizes real test videos using FFmpeg (`static`, `multi-transition`, `short error popup`, `repeated frames`, `fast navigation`, `audio-only`, `silent audio`, `portrait 60fps`, and `corrupted input`) and runs end-to-end MCP protocol calls over STDIO using `@modelcontextprotocol/sdk/client`.

### Observed Benchmark Snapshot (`1280×720`, 15 fps synthetic clips)

Measured locally via `node dist/benchmark/run-benchmark.js` (comparing 1fps uniform extraction vs. VIM adaptive modes; note that `analyze_video` returns ~1.8–2.2 KB of JSON with **zero inline images**, loading stored frames only when `get_video_frames` is called):

| Scenario | Strategy | Retained Frames | Total Stored Image Bytes | Est. 512px Vision Tiles | Event Recall | Error State Preserved |
|---|---|---:|---:|---:|---:|---|
| `static_5s` (75 raw frames) | Fixed 1fps | 5 | 5,610 B | 20 | 100% | N/A |
| `static_5s` | VIM `balanced` | 2 | 2,244 B | 8 | 100% | N/A |
| `static_5s` | VIM `aggressive` | 2 | 1,472 B | 4 | 100% | N/A |
| `error_popup_6s` (90 raw frames) | Fixed 1fps | 6 | 8,496 B | 24 | 100% | Yes |
| `error_popup_6s` | VIM `balanced` | 4 | 5,858 B | 16 | 100% | Yes |
| `error_popup_6s` | VIM `aggressive` | 4 | 3,794 B | 8 | 100% | Yes |
| `multi_transitions_9s` (135 raw frames) | Fixed 1fps | 9 | 10,320 B | 36 | 100% | N/A |
| `multi_transitions_9s` | VIM `balanced` | 4 | 4,564 B | 16 | 100% | N/A |
| `multi_transitions_9s` | VIM `aggressive` | 4 | 2,806 B | 8 | 100% | N/A |

---

## Documentation

- [Existing Open-Source Project Research](docs/EXISTING_PROJECT_RESEARCH.md)
- [Architecture Overview](docs/ARCHITECTURE.md)
- [Architecture Decision Records](docs/ARCHITECTURE_DECISIONS.md)
- [Installation Guide](docs/INSTALLATION.md)
- [Security Documentation](docs/SECURITY.md)
- [Contributing Guide](docs/CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)

---

## License

[MIT](LICENSE)
