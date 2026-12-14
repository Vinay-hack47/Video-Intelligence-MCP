import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  AnalysisCoordinator,
  type CoordinatorDependencies,
} from '../coordinator/analysis-coordinator.js';
import { loadRuntimeConfig, type RuntimeConfig } from '../config/runtime-config.js';
import { registerAnalyzeVideoTool } from '../tools/analyze-video.js';
import { registerCompareFramesTool } from '../tools/compare-frames.js';
import { registerGetFramesTool } from '../tools/get-frames.js';
import { registerGetTimelineTool } from '../tools/get-timeline.js';
import { registerGetTranscriptTool } from '../tools/get-transcript.js';
import { registerInspectVideoTool } from '../tools/inspect-video.js';

export const VIM_SERVER_NAME = 'video-intelligence-mcp';
export const VIM_SERVER_VERSION = '0.1.0';

const SERVER_INSTRUCTIONS = `Video Intelligence MCP (VIM) provides token-efficient local video analysis.

Recommended progressive workflow:
1. Call inspect_video for fast technical metadata (resolution, duration, FPS, codecs, audio).
2. Call analyze_video (default optimization_mode="balanced") to extract adaptive keyframes, transitions, optional OCR, and optional local speech transcripts. analyze_video stores optimized frames locally and returns a compact evidence index with analysis_id and frame_ids without embedding images.
3. Call get_video_timeline to inspect chronological events, scenes, and OCR/transcript links.
4. Call get_video_frames selectively with specific frame_ids (or narrow time windows) only when visual inspection is needed.
5. Call compare_video_frames with two frame_ids to measure pixel-level changes and obtain a visual diff overlay.
6. Call get_video_transcript to read or search timestamped speech segments when audio transcription was enabled.`;

export interface CreateServerOptions extends Partial<Omit<CoordinatorDependencies, 'config'>> {
  config?: RuntimeConfig;
}

export function createVideoIntelligenceServer(options: CreateServerOptions = {}): {
  server: McpServer;
  coordinator: AnalysisCoordinator;
  config: RuntimeConfig;
} {
  const config = options.config ?? loadRuntimeConfig();
  const coordinator = new AnalysisCoordinator({
    config,
    store: options.store,
    checkDeps: options.checkDeps,
    ocrRunnerFactory: options.ocrRunnerFactory,
    whisperRunnerFactory: options.whisperRunnerFactory,
  });

  const server = new McpServer(
    {
      name: VIM_SERVER_NAME,
      version: VIM_SERVER_VERSION,
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  registerInspectVideoTool(server, coordinator);
  registerAnalyzeVideoTool(server, coordinator);
  registerGetTimelineTool(server, coordinator);
  registerGetFramesTool(server, coordinator);
  registerCompareFramesTool(server, coordinator);
  registerGetTranscriptTool(server, coordinator);

  return { server, coordinator, config };
}
