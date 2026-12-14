import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnalysisCoordinator } from '../src/coordinator/analysis-coordinator.js';
import { formatTimestamp, parseRationalFps } from '../src/engine/ffmpeg.js';
import { loadRuntimeConfig } from '../src/config/runtime-config.js';
import { AnalysisStore } from '../src/storage/analysis-store.js';
import {
  createCorruptedFile,
  createHighFpsPortraitVideo,
  createMultiTransitionRecording,
  createVideoWithAudio,
  getTestFfmpegBin,
} from './helpers/synthetic-videos.js';
import { createWorkspaceTempDir, removeDirSafe } from './helpers/workspace-temp.js';

const ffmpegBin = await getTestFfmpegBin();

describe.skipIf(!ffmpegBin)('metadata inspection & frame extraction', () => {
  let rootDir: string;
  let videoDir: string;
  let dataDir: string;
  let coordinator: AnalysisCoordinator;
  let portraitClip: string;
  let audioVideoClip: string;
  let multiClip: string;
  let corruptedClip: string;

  beforeAll(async () => {
    rootDir = await createWorkspaceTempDir('metadata-test');
    videoDir = path.join(rootDir, 'videos');
    dataDir = path.join(rootDir, 'data');

    const config = {
      ...loadRuntimeConfig({} as NodeJS.ProcessEnv),
      allowedDirs: [videoDir],
      usingDefaultAllowedDir: false,
      dataDir,
    };
    const store = new AnalysisStore({ dataDir, retentionHours: 24, maxStorageMb: 512 });
    await store.ensureInitialized();
    coordinator = new AnalysisCoordinator({ config, store });

    const { promises: fs } = await import('node:fs');
    await fs.mkdir(videoDir, { recursive: true });

    portraitClip = await createHighFpsPortraitVideo(
      ffmpegBin!,
      path.join(videoDir, 'portrait_60fps.mp4'),
    );
    audioVideoClip = await createVideoWithAudio(
      ffmpegBin!,
      path.join(videoDir, 'with_audio.mp4'),
    );
    multiClip = await createMultiTransitionRecording(
      ffmpegBin!,
      path.join(videoDir, 'multi_transition.mp4'),
    );
    corruptedClip = await createCorruptedFile(path.join(videoDir, 'corrupted.mp4'));
  });

  afterAll(async () => {
    await removeDirSafe(rootDir);
  });

  it('extracts accurate technical metadata and stream details without decoding frames', async () => {
    const meta = await coordinator.inspectVideo({
      video_path: portraitClip,
      include_stream_details: true,
    });

    expect(meta.file_name).toBe('portrait_60fps.mp4');
    expect(meta.width).toBe(720);
    expect(meta.height).toBe(1280);
    expect(meta.resolution).toBe('720x1280');
    expect(meta.fps).toBe(60);
    expect(meta.duration_seconds).toBeGreaterThan(1.8);
    expect(meta.duration_seconds).toBeLessThan(2.3);
    expect(meta.video_codec).toBe('h264');
    expect(meta.has_audio).toBe(false);
    expect(meta.audio_codec).toBeNull();
    expect(meta.streams?.video.length).toBe(1);
    expect(meta.streams?.audio.length).toBe(0);
  });

  it('detects audio stream details accurately when present', async () => {
    const meta = await coordinator.inspectVideo({
      video_path: audioVideoClip,
      include_stream_details: true,
    });
    expect(meta.has_audio).toBe(true);
    expect(meta.audio_codec).toBe('aac');
    expect(meta.streams?.audio.length).toBe(1);
  });

  it('rejects corrupted or unsupported media files with UNSUPPORTED_MEDIA', async () => {
    await expect(
      coordinator.inspectVideo({ video_path: corruptedClip }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA' });
  });

  it('enforces maxDurationSec limits cleanly', async () => {
    const tightConfig = {
      ...coordinator.config,
      maxDurationSec: 1,
    };
    const tightCoordinator = new AnalysisCoordinator({
      config: tightConfig,
      store: coordinator.store,
    });

    await expect(
      tightCoordinator.inspectVideo({ video_path: multiClip }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('preserves accurate timestamps and aspect ratios across extracted frames', async () => {
    const summary = await coordinator.analyzeVideo({
      video_path: portraitClip,
      optimization_mode: 'balanced',
      maximum_image_dimension: 320,
    });

    expect(summary.video.resolution).toBe('720x1280');
    expect(summary.key_frames.length).toBeGreaterThanOrEqual(2);
    for (const f of summary.key_frames) {
      expect(f.timestamp_sec).toBeGreaterThanOrEqual(0);
      expect(f.timestamp_sec).toBeLessThanOrEqual(summary.video.duration_seconds);
      // Aspect ratio 720:1280 = 9:16 preserved under 320px max dimension
      expect(f.height).toBeLessThanOrEqual(320);
      expect(f.width).toBeLessThan(f.height);
    }

    // Utility checks
    expect(parseRationalFps('30000/1001')).toBeCloseTo(29.97, 2);
    expect(parseRationalFps('0/0')).toBeNull();
    expect(formatTimestamp(65.25)).toBe('1:05.250');
  });
});
