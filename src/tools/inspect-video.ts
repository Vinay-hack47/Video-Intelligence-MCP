import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AnalysisCoordinator } from '../coordinator/analysis-coordinator.js';
import { INSPECT_VIDEO_SHAPE, InspectVideoInputSchema } from '../schemas/tool-schemas.js';
import { executeToolSafely, jsonTextResult, parseToolArgs } from './response-builder.js';

export function registerInspectVideoTool(
  server: McpServer,
  coordinator: AnalysisCoordinator,
): void {
  server.registerTool(
    'inspect_video',
    {
      title: 'Inspect Video Metadata',
      description:
        'Retrieve fast technical metadata for a local video file (duration, resolution, FPS, codecs, audio availability, container, size) via ffprobe without decoding frames.',
      inputSchema: INSPECT_VIDEO_SHAPE,
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      executeToolSafely(async () => {
        const parsed = parseToolArgs(InspectVideoInputSchema, args);
        const metadata = await coordinator.inspectVideo(parsed);
        return jsonTextResult(metadata);
      }),
  );
}
