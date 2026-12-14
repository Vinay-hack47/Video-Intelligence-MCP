# Changelog

All notable changes to this project will be documented in this file.

## [0.1.0] - 2026-12-10

### Added
- Official `@modelcontextprotocol/sdk` STDIO MCP server (`video-intelligence-mcp`) with Zod v4 validation.
- Six primary tools: `inspect_video`, `analyze_video`, `get_video_timeline`, `get_video_frames`, `compare_video_frames`, and `get_video_transcript`.
- Hybrid adaptive token optimization engine combining FFmpeg scene-transition probing, temporal baseline anchors, before/during/after interaction context preservation, 64-bit dHash + 16x12 spatial block pixel-diff deduplication, Sharp image optimization, and configurable `EvidenceBudget` enforcement.
- Optional native `tesseract` OCR with high-resolution preprocessing, consecutive text deduplication, and error-keyword highlighting.
- Optional local `whisper.cpp` speech transcription with FFmpeg 16kHz WAV extraction and `volumedetect` silence gating.
- Local managed analysis store (`analysis_id` manifests, timelines, transcripts, frames) with SHA-256/`mtime`/`size` cache invalidation and TTL/storage pruning.
- Strict security controls: `VIDEO_INTELLIGENCE_ALLOWED_DIRS` (with Downloads default + guidance), `realpath` symlink escape prevention, URL rejection, `spawn` (`shell: false`), timeouts, and resource caps.
- Automated Vitest test suite (including real STDIO MCP client/server integration) and empirical benchmarking framework (`npm run benchmark`).
