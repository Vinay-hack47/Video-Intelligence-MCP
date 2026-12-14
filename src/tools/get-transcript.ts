import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AnalysisCoordinator } from '../coordinator/analysis-coordinator.js';
import {
  GET_VIDEO_TRANSCRIPT_SHAPE,
  GetVideoTranscriptInputSchema,
} from '../schemas/tool-schemas.js';
import { executeToolSafely, jsonTextResult, parseToolArgs } from './response-builder.js';

export function registerGetTranscriptTool(
  server: McpServer,
  coordinator: AnalysisCoordinator,
): void {
  server.registerTool(
    'get_video_transcript',
    {
      title: 'Get Video Transcript',
      description:
        'Return timestamped local whisper.cpp speech transcript segments for an analysis, with optional time-range filtering, substring search, and character budget bounds.',
      inputSchema: GET_VIDEO_TRANSCRIPT_SHAPE,
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      executeToolSafely(async () => {
        const parsed = parseToolArgs(GetVideoTranscriptInputSchema, args);
        const transcript = await coordinator.getVideoTranscript(parsed);
        return jsonTextResult(transcript);
      }),
  );
}
