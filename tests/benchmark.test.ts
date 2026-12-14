import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { benchmarkScenarios } from '../src/benchmark/benchmark-runner.js';
import {
  createErrorPopupRecording,
  createStaticRecording,
  getTestFfmpegBin,
} from './helpers/synthetic-videos.js';
import { createWorkspaceTempDir, removeDirSafe } from './helpers/workspace-temp.js';

const ffmpegBin = await getTestFfmpegBin();

describe.skipIf(!ffmpegBin)('benchmark framework metrics and recall preservation', () => {
  let rootDir: string;
  let videoDir: string;
  let dataDir: string;
  let staticClip: string;
  let popupClip: string;

  beforeAll(async () => {
    rootDir = await createWorkspaceTempDir('benchmark-test');
    videoDir = path.join(rootDir, 'videos');
    dataDir = path.join(rootDir, 'data');
    await fs.mkdir(videoDir, { recursive: true });

    staticClip = await createStaticRecording(ffmpegBin!, path.join(videoDir, 'static.mp4'));
    popupClip = await createErrorPopupRecording(ffmpegBin!, path.join(videoDir, 'popup.mp4'));
  });

  afterAll(async () => {
    await removeDirSafe(rootDir);
  });

  it('compares raw baseline, fixed 1fps, and adaptive modes while measuring recall & bytes', async () => {
    const results = await benchmarkScenarios({
      scenarios: [
        {
          name: 'static_5s',
          video_path: staticClip,
          ground_truth_events: [{ label: 'baseline', start_sec: 0, end_sec: 5 }],
        },
        {
          name: 'error_popup_6s',
          video_path: popupClip,
          ground_truth_events: [
            { label: 'before', start_sec: 0, end_sec: 2.3 },
            { label: 'popup', start_sec: 2.5, end_sec: 3.4, is_error_state: true },
            { label: 'after', start_sec: 3.6, end_sec: 5.9 },
          ],
        },
      ],
      allowedDirs: [videoDir],
      dataDir,
    });

    expect(results).toHaveLength(2);

    const staticBench = results[0]!;
    const fixedStatic = staticBench.strategies.find((s) => s.strategy === 'B_fixed_interval_1fps')!;
    const balancedStatic = staticBench.strategies.find((s) => s.strategy === 'D_adaptive_balanced')!;
    expect(balancedStatic.retained_frames).toBeLessThan(fixedStatic.retained_frames);
    expect(balancedStatic.total_image_bytes).toBeLessThan(fixedStatic.total_image_bytes);

    const popupBench = results[1]!;
    const balancedPopup = popupBench.strategies.find((s) => s.strategy === 'D_adaptive_balanced')!;
    expect(balancedPopup.error_state_preserved).toBe(true);
    expect(balancedPopup.important_event_recall).toBe(1);
    expect(balancedPopup.analyze_response_bytes).toBeGreaterThan(0);
    expect(balancedPopup.timeline_response_bytes).toBeGreaterThan(0);
  });
});
