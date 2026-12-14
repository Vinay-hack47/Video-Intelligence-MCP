import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AnalysisCoordinator } from '../coordinator/analysis-coordinator.js';
import { ANALYZE_VIDEO_SHAPE, AnalyzeVideoInputSchema } from '../schemas/tool-schemas.js';
import { executeToolSafely, jsonTextResult, parseToolArgs } from './response-builder.js';

export function registerAnalyzeVideoTool(
  server: McpServer,
  coordinator: AnalysisCoordinator,
): void {
  server.registerTool(
    'analyze_video',
    {
      title: 'Analyze Video Evidence',
      description:
        'Perform token-efficient adaptive analysis of a local video: detects transitions and localized UI updates, deduplicates redundant frames, preserves before/after interaction states, runs optional OCR and local whisper.cpp transcription, stores optimized frames under an analysis_id, and returns a compact evidence index without embedding images.',
      inputSchema: ANALYZE_VIDEO_SHAPE,
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      executeToolSafely(async () => {
        const parsed = parseToolArgs(AnalyzeVideoInputSchema, args);
        const summary = await coordinator.analyzeVideo(parsed);
        return jsonTextResult(summary);
      }),
  );
}
