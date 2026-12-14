# Claude Code Integration

## Quick Setup (Ubuntu Linux / macOS)

1. Ensure Node.js (`>=20`) and `ffmpeg` / `ffprobe` are installed:

```bash
node -v
ffmpeg -version
ffprobe -version
```

2. Optionally verify VIM dependencies before connecting:

```bash
npx -y video-intelligence-mcp --check-deps
```

3. Register the MCP server with Claude Code:

```bash
claude mcp add video-intelligence \
  -e VIDEO_INTELLIGENCE_ALLOWED_DIRS="$HOME/videos,$HOME/Downloads" \
  -e VIDEO_INTELLIGENCE_DATA_DIR="$HOME/.local/share/video-intelligence" \
  -- npx -y video-intelligence-mcp
```

Or add the configuration from [`mcp-config.json`](./mcp-config.json) into your project `.mcp.json` or `~/.claude.json`.

## Optional Local OCR & Speech Transcription

To enable screen-text OCR and local speech transcription, also install Tesseract and `whisper.cpp`, then pass your local `ggml` model path:

```json
{
  "mcpServers": {
    "video-intelligence": {
      "command": "npx",
      "args": ["-y", "video-intelligence-mcp"],
      "env": {
        "VIDEO_INTELLIGENCE_ALLOWED_DIRS": "/home/user/videos",
        "VIDEO_INTELLIGENCE_DATA_DIR": "/home/user/.local/share/video-intelligence",
        "VIDEO_INTELLIGENCE_WHISPER_BIN": "/usr/local/bin/whisper-cli",
        "VIDEO_INTELLIGENCE_WHISPER_MODEL": "/home/user/.local/share/whisper-models/ggml-base.en.bin"
      }
    }
  }
}
```

## Example Prompts

- *"Inspect `/home/user/videos/bug-repro.mp4` and analyze it with balanced optimization and OCR enabled."*
- *"Show the timeline around the error popup, then retrieve only the frame before and during the error."*
- *"Compare those two frames to verify which region of the screen changed."*
