import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { AnalysisCoordinator } from '../coordinator/analysis-coordinator.js';
import {
  COMPARE_VIDEO_FRAMES_SHAPE,
  CompareVideoFramesInputSchema,
} from '../schemas/tool-schemas.js';
import { executeToolSafely, parseToolArgs } from './response-builder.js';

export function registerCompareFramesTool(
  server: McpServer,
  coordinator: AnalysisCoordinator,
): void {
  server.registerTool(
    'compare_video_frames',
    {
      title: 'Compare Video Frames',
      description:
        'Compare two stored frames from an analysis using pixel-level metrics (MAE, RMSE, dHash distance, changed-pixel ratio, changed bounding box) and optionally return a visual difference overlay image.',
      inputSchema: COMPARE_VIDEO_FRAMES_SHAPE,
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      executeToolSafely(async (): Promise<CallToolResult> => {
        const parsed = parseToolArgs(CompareVideoFramesInputSchema, args);
        const comparison = await coordinator.compareVideoFrames(parsed);

        const { diff_image, ...metricsDoc } = comparison;
        const payload = {
          ...metricsDoc,
          diff_image_included: Boolean(diff_image),
          ...(diff_image
            ? {
                diff_image_info: {
                  width: diff_image.width,
                  height: diff_image.height,
                  mime_type: diff_image.mime_type,
                  description: diff_image.description,
                },
              }
            : {}),
        };

        const content: CallToolResult['content'] = [
          { type: 'text', text: JSON.stringify(payload) },
        ];

        if (diff_image) {
          content.push({
            type: 'image',
            data: diff_image.base64,
            mimeType: diff_image.mime_type,
          });
        }

        return { content };
      }),
  );
}
