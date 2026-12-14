import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createErrorPopupRecording,
  createVideoWithAudio,
  getTestFfmpegBin,
} from './helpers/synthetic-videos.js';
import { createWorkspaceTempDir, PROJECT_ROOT, removeDirSafe } from './helpers/workspace-temp.js';

const ffmpegBin = await getTestFfmpegBin();

describe.skipIf(!ffmpegBin)('MCP protocol integration over STDIO', () => {
  let rootDir: string;
  let videoDir: string;
  let dataDir: string;
  let testVideo: string;
  let audioVideo: string;
  let client: Client;
  let transport: StdioClientTransport;

  beforeAll(async () => {
    rootDir = await createWorkspaceTempDir('mcp-e2e');
    videoDir = path.join(rootDir, 'videos');
    dataDir = path.join(rootDir, 'data');
    await fs.mkdir(videoDir, { recursive: true });
    testVideo = await createErrorPopupRecording(ffmpegBin!, path.join(videoDir, 'demo.mp4'));
    audioVideo = await createVideoWithAudio(ffmpegBin!, path.join(videoDir, 'with_audio.mp4'));

    const distEntry = path.join(PROJECT_ROOT, 'dist', 'index.js');
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [distEntry],
      env: {
        ...process.env,
        VIDEO_INTELLIGENCE_ALLOWED_DIRS: videoDir,
        VIDEO_INTELLIGENCE_DATA_DIR: dataDir,
      },
      stderr: 'pipe',
    });

    client = new Client({ name: 'vim-integration-test', version: '0.1.0' });
    await client.connect(transport);
  });

  afterAll(async () => {
    await client.close().catch(() => undefined);
    await removeDirSafe(rootDir);
  });

  it('registers all six required V1 tools', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'analyze_video',
      'compare_video_frames',
      'get_video_frames',
      'get_video_timeline',
      'get_video_transcript',
      'inspect_video',
    ]);
  });

  it('executes progressive workflow: inspect -> analyze -> timeline -> frames -> compare -> structured errors', async () => {
    // 1. inspect_video
    const inspectRes = await client.callTool({
      name: 'inspect_video',
      arguments: { video_path: testVideo, include_stream_details: true },
    });
    expect(inspectRes.isError).toBeFalsy();
    const inspectText = (inspectRes.content[0] as { type: 'text'; text: string }).text;
    const inspectJson = JSON.parse(inspectText) as { width: number; height: number; fps: number };
    expect(inspectJson.width).toBe(640);
    expect(inspectJson.height).toBe(360);

    // 2. analyze_video (must NOT return raw image items)
    const analyzeRes = await client.callTool({
      name: 'analyze_video',
      arguments: { video_path: testVideo, optimization_mode: 'balanced' },
    });
    expect(analyzeRes.isError).toBeFalsy();
    expect(analyzeRes.content.every((c) => c.type === 'text')).toBe(true);
    const analysis = JSON.parse(
      (analyzeRes.content[0] as { type: 'text'; text: string }).text,
    ) as {
      analysis_id: string;
      key_frames: Array<{ frame_id: string; timestamp_sec: number }>;
    };
    expect(analysis.analysis_id).toMatch(/^vim_[a-f0-9]{16}$/);
    expect(analysis.key_frames.length).toBeGreaterThanOrEqual(3);

    // 3. get_video_timeline
    const timelineRes = await client.callTool({
      name: 'get_video_timeline',
      arguments: { analysis_id: analysis.analysis_id },
    });
    expect(timelineRes.isError).toBeFalsy();
    const timelineJson = JSON.parse(
      (timelineRes.content[0] as { type: 'text'; text: string }).text,
    ) as { events: Array<{ event_id: string }>; observation_distinction: string };
    expect(timelineJson.events.length).toBeGreaterThanOrEqual(3);
    expect(timelineJson.observation_distinction).toContain('observed_summary');

    // 4. get_video_frames (selective retrieval returns MCP ImageContent)
    const firstId = analysis.key_frames[0]!.frame_id;
    const midId = analysis.key_frames[Math.floor(analysis.key_frames.length / 2)]!.frame_id;
    const framesRes = await client.callTool({
      name: 'get_video_frames',
      arguments: {
        analysis_id: analysis.analysis_id,
        frame_ids: [firstId, midId],
      },
    });
    expect(framesRes.isError).toBeFalsy();
    const imageParts = framesRes.content.filter((c) => c.type === 'image');
    expect(imageParts).toHaveLength(2);

    // 5. compare_video_frames
    const compareRes = await client.callTool({
      name: 'compare_video_frames',
      arguments: {
        analysis_id: analysis.analysis_id,
        first_frame_id: firstId,
        second_frame_id: midId,
        include_diff_image: true,
      },
    });
    expect(compareRes.isError).toBeFalsy();
    const compareJson = JSON.parse(
      (compareRes.content[0] as { type: 'text'; text: string }).text,
    ) as { metrics: { max_block_mae: number } };
    expect(compareJson.metrics.max_block_mae).toBeGreaterThanOrEqual(0);

    // 6. Structured errors
    const outsideErr = await client.callTool({
      name: 'inspect_video',
      arguments: { video_path: 'https://example.com/blocked.mp4' },
    });
    expect(outsideErr.isError).toBe(true);
    const parsedErr = JSON.parse(
      (outsideErr.content[0] as { type: 'text'; text: string }).text,
    ) as { error: { code: string } };
    expect(parsedErr.error.code).toBe('PATH_VALIDATION_ERROR');

    const noAudioTranscript = await client.callTool({
      name: 'get_video_transcript',
      arguments: { analysis_id: analysis.analysis_id },
    });
    expect(noAudioTranscript.isError).toBeFalsy();
    // Test video had no audio stream, so transcript cleanly reports empty segments
    const trJson = JSON.parse(
      (noAudioTranscript.content[0] as { type: 'text'; text: string }).text,
    ) as { segments: unknown[] };
    expect(trJson.segments).toEqual([]);

    // Video with audio when whisper.cpp is unavailable returns actionable TRANSCRIPTION_UNAVAILABLE
    const audioAnalyze = await client.callTool({
      name: 'analyze_video',
      arguments: { video_path: audioVideo, optimization_mode: 'aggressive', include_audio: true },
    });
    expect(audioAnalyze.isError).toBeFalsy();
    const audioAnalysisJson = JSON.parse(
      (audioAnalyze.content[0] as { type: 'text'; text: string }).text,
    ) as { analysis_id: string };
    const unavailableTr = await client.callTool({
      name: 'get_video_transcript',
      arguments: { analysis_id: audioAnalysisJson.analysis_id },
    });
    expect(unavailableTr.isError).toBe(true);
    const unavailableJson = JSON.parse(
      (unavailableTr.content[0] as { type: 'text'; text: string }).text,
    ) as { error: { code: string; hint?: string } };
    expect(unavailableJson.error.code).toBe('TRANSCRIPTION_UNAVAILABLE');
    expect(unavailableJson.error.hint).toBeTruthy();

    const missingAnalysis = await client.callTool({
      name: 'get_video_timeline',
      arguments: { analysis_id: 'vim_0000000000000000' },
    });
    expect(missingAnalysis.isError).toBe(true);
    const missingJson = JSON.parse(
      (missingAnalysis.content[0] as { type: 'text'; text: string }).text,
    ) as { error: { code: string } };
    expect(missingJson.error.code).toBe('ANALYSIS_NOT_FOUND');

    const badRange = await client.callTool({
      name: 'get_video_frames',
      arguments: { analysis_id: analysis.analysis_id, start_time: 5, end_time: 1 },
    });
    expect(badRange.isError).toBe(true);
    const badRangeJson = JSON.parse(
      (badRange.content[0] as { type: 'text'; text: string }).text,
    ) as { error: { code: string } };
    expect(badRangeJson.error.code).toBe('INVALID_INPUT');

    const missingFrame = await client.callTool({
      name: 'get_video_frames',
      arguments: { analysis_id: analysis.analysis_id, frame_ids: ['frame_9999'] },
    });
    expect(missingFrame.isError).toBe(true);
    const missingFrameJson = JSON.parse(
      (missingFrame.content[0] as { type: 'text'; text: string }).text,
    ) as { error: { code: string } };
    expect(missingFrameJson.error.code).toBe('FRAME_NOT_FOUND');
  });
});
