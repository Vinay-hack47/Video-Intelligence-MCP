import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { formatStartupDependencySummary } from '../../config/dependencies.js';
import { createVideoIntelligenceServer, type CreateServerOptions, VIM_SERVER_VERSION } from '../create-server.js';

function logStderr(message: string): void {
  process.stderr.write(`${message}\n`);
}

export async function startStdioServer(options: CreateServerOptions = {}): Promise<void> {
  const { server, coordinator, config } = createVideoIntelligenceServer(options);

  if (config.usingDefaultAllowedDir) {
    logStderr(
      `[vim] VIDEO_INTELLIGENCE_ALLOWED_DIRS is not set; defaulting allowed directory to: ${config.allowedDirs.join(', ')}. Set VIDEO_INTELLIGENCE_ALLOWED_DIRS to permit custom directories.`,
    );
  } else {
    logStderr(`[vim] Allowed video directories: ${config.allowedDirs.join(', ')}`);
  }
  logStderr(`[vim] Data directory: ${config.dataDir}`);

  const depsStatus = await coordinator.checkHealth();
  for (const line of formatStartupDependencySummary(depsStatus)) {
    logStderr(line);
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logStderr(`[vim] Video Intelligence MCP v${VIM_SERVER_VERSION} listening on stdio.`);

  const shutdown = async (signal: string) => {
    logStderr(`[vim] Received ${signal}; closing MCP server.`);
    try {
      await server.close();
    } catch {
      // Best-effort close on shutdown.
    }
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}
