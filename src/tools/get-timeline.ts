import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AnalysisCoordinator } from '../coordinator/analysis-coordinator.js';
import { GET_VIDEO_TIMELINE_SHAPE, GetVideoTimelineInputSchema } from '../schemas/tool-schemas.js';
import { executeToolSafely, jsonTextResult, parseToolArgs } from './response-builder.js';

export function registerGetTimelineTool(
  server: McpServer,
  coordinator: AnalysisCoordinator,
): void {
  server.registerTool(
    'get_video_timeline',
    {
      title: 'Get Video Timeline',
      description:
        'Return a chronological timeline for a previously analyzed video (events, scene IDs, frame references, deduplicated OCR excerpts, and transcript segment IDs), explicitly separating observed measurements from inferred hints.',
      inputSchema: GET_VIDEO_TIMELINE_SHAPE,
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      executeToolSafely(async () => {
        const parsed = parseToolArgs(GetVideoTimelineInputSchema, args);
        const timeline = await coordinator.getVideoTimeline(parsed);
        return jsonTextResult(timeline);
      }),
  );
}
