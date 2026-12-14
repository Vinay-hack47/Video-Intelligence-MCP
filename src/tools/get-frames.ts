import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { AnalysisCoordinator } from '../coordinator/analysis-coordinator.js';
import { GET_VIDEO_FRAMES_SHAPE, GetVideoFramesInputSchema } from '../schemas/tool-schemas.js';
import { executeToolSafely, parseToolArgs } from './response-builder.js';

export function registerGetFramesTool(
  server: McpServer,
  coordinator: AnalysisCoordinator,
): void {
  server.registerTool(
    'get_video_frames',
    {
      title: 'Get Video Frames',
      description:
        'Selectively retrieve stored frames by frame_ids or timestamp range as MCP image content. Supports bounded pagination and optional image dimension/quality overrides for token efficiency.',
      inputSchema: GET_VIDEO_FRAMES_SHAPE,
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      executeToolSafely(async (): Promise<CallToolResult> => {
        const data = parseToolArgs(GetVideoFramesInputSchema, args);
        const result = await coordinator.getVideoFrames({
          analysis_id: data.analysis_id,
          frame_ids: data.frame_ids,
          start_time: data.start_time,
          end_time: data.end_time,
          max_dimension: data.image_dimension,
          image_quality: data.image_quality,
          format: data.format,
          limit: data.limit,
          offset: data.offset,
        });

        const metadataOnly = {
          analysis_id: result.analysis_id,
          total_retained_frames: result.total_retained_frames,
          matched_count: result.matched_count,
          returned_count: result.returned_count,
          offset: result.offset,
          limit: result.limit,
          has_more: result.has_more,
          notes: result.notes,
          frames: result.frames.map((f) => ({
            frame_id: f.frame_id,
            timestamp_sec: f.timestamp_sec,
            timestamp_formatted: f.timestamp_formatted,
            width: f.width,
            height: f.height,
            size_bytes: f.size_bytes,
            mime_type: f.mime_type,
            selection_reasons: f.selection_reasons,
            ...(f.ocr_text ? { ocr_text: f.ocr_text } : {}),
          })),
        };

        const content: CallToolResult['content'] = [
          { type: 'text', text: JSON.stringify(metadataOnly) },
        ];

        for (const frame of result.frames) {
          content.push({
            type: 'text',
            text: `${frame.frame_id} @ ${frame.timestamp_formatted} (${frame.width}x${frame.height})`,
          });
          content.push({
            type: 'image',
            data: frame.base64,
            mimeType: frame.mime_type,
          });
        }

        return { content };
      }),
  );
}
