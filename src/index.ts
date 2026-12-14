#!/usr/bin/env node
import { checkDependencies, formatStartupDependencySummary } from './config/dependencies.js';
import { loadRuntimeConfig } from './config/runtime-config.js';
import { VIM_SERVER_NAME, VIM_SERVER_VERSION } from './server/create-server.js';
import { startStdioServer } from './server/transports/stdio.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${VIM_SERVER_NAME} v${VIM_SERVER_VERSION}\n`);
    return;
  }

  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(
      [
        `${VIM_SERVER_NAME} v${VIM_SERVER_VERSION}`,
        '',
        'Usage:',
        '  video-intelligence-mcp               Start MCP STDIO server',
        '  video-intelligence-mcp --check-deps  Check FFmpeg, FFprobe, Tesseract, and whisper.cpp availability',
        '  video-intelligence-mcp --version     Print version',
        '',
        'Environment variables:',
        '  VIDEO_INTELLIGENCE_ALLOWED_DIRS      Permitted video directories (defaults to Downloads if unset)',
        '  VIDEO_INTELLIGENCE_DATA_DIR          Managed directory for analyses and cache',
        '  VIDEO_INTELLIGENCE_WHISPER_BIN       Optional path to whisper-cli / whisper.cpp binary',
        '  VIDEO_INTELLIGENCE_WHISPER_MODEL     Optional path to local ggml whisper model file',
      ].join('\n') + '\n',
    );
    return;
  }

  if (args.includes('--check-deps')) {
    const config = loadRuntimeConfig();
    const status = await checkDependencies(config);
    const notes = formatStartupDependencySummary(status);
    process.stdout.write(
      `${JSON.stringify(
        {
          server: VIM_SERVER_NAME,
          version: VIM_SERVER_VERSION,
          allowed_dirs: config.allowedDirs,
          using_default_downloads_dir: config.usingDefaultAllowedDir,
          data_dir: config.dataDir,
          dependencies: status,
          notes,
        },
        null,
        2,
      )}\n`,
    );
    if (!status.ffmpeg.available || !status.ffprobe.available) {
      process.exitCode = 1;
    }
    return;
  }

  await startStdioServer();
}

main().catch((err) => {
  process.stderr.write(`[vim] Fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
