# MCP Client Configurations

> Note: If `VIDEO_INTELLIGENCE_ALLOWED_DIRS` is omitted, VIM restricts local video reads to your OS `Downloads` directory by default and prints an advisory to `stderr`. Set `VIDEO_INTELLIGENCE_ALLOWED_DIRS` explicitly for project recordings or custom folders.

## Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "video-intelligence": {
      "command": "npx",
      "args": ["-y", "video-intelligence-mcp"],
      "env": {
        "VIDEO_INTELLIGENCE_ALLOWED_DIRS": "/home/user/videos,/home/user/Downloads"
      }
    }
  }
}
```

## Gemini CLI (`~/.gemini/settings.json`)

```json
{
  "mcpServers": {
    "video-intelligence": {
      "command": "npx",
      "args": ["-y", "video-intelligence-mcp"],
      "env": {
        "VIDEO_INTELLIGENCE_ALLOWED_DIRS": "/home/user/videos,/home/user/Downloads"
      }
    }
  }
}
```

## Windsurf (`~/.codeium/windsurf/mcp_config.json`)

```json
{
  "mcpServers": {
    "video-intelligence": {
      "command": "npx",
      "args": ["-y", "video-intelligence-mcp"],
      "env": {
        "VIDEO_INTELLIGENCE_ALLOWED_DIRS": "/home/user/videos,/home/user/Downloads"
      }
    }
  }
}
```

## VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "video-intelligence": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "video-intelligence-mcp"],
      "env": {
        "VIDEO_INTELLIGENCE_ALLOWED_DIRS": "${workspaceFolder}/recordings,${userHome}/Downloads"
      }
    }
  }
}
```

## Windows Paths Example

Use `;` or `,` to separate multiple Windows directories:

```json
{
  "mcpServers": {
    "video-intelligence": {
      "command": "npx",
      "args": ["-y", "video-intelligence-mcp"],
      "env": {
        "VIDEO_INTELLIGENCE_ALLOWED_DIRS": "C:\\Users\\you\\Videos;C:\\Users\\you\\Downloads",
        "VIDEO_INTELLIGENCE_DATA_DIR": "C:\\Users\\you\\AppData\\Local\\video-intelligence"
      }
    }
  }
}
```
