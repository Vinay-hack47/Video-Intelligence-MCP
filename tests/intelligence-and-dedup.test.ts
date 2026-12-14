import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadRuntimeConfig } from '../src/config/runtime-config.js';
import { AnalysisCoordinator } from '../src/coordinator/analysis-coordinator.js';
import { AnalysisStore } from '../src/storage/analysis-store.js';
import {
  createErrorPopupRecording,
  createFastNavigationRecording,
  createLongEarlyActiveRecording,
  createMultiTransitionRecording,
  createRepeatedFramesRecording,
  createStaticRecording,
  getTestFfmpegBin,
} from './helpers/synthetic-videos.js';
import { createWorkspaceTempDir, removeDirSafe } from './helpers/workspace-temp.js';

const ffmpegBin = await getTestFfmpegBin();

describe.skipIf(!ffmpegBin)('token optimization, deduplication, event preservation & budgets', () => {
  let rootDir: string;
  let videoDir: string;
  let dataDir: string;
  let coordinator: AnalysisCoordinator;

  let staticClip: string;
  let multiClip: string;
  let errorPopupClip: string;
  let repeatedClip: string;
  let fastNavClip: string;
  let longEarlyClip: string;

  beforeAll(async () => {
    rootDir = await createWorkspaceTempDir('intelligence-test');
    videoDir = path.join(rootDir, 'videos');
    dataDir = path.join(rootDir, 'data');
    await fs.mkdir(videoDir, { recursive: true });

    const config = {
      ...loadRuntimeConfig({} as NodeJS.ProcessEnv),
      allowedDirs: [videoDir],
      usingDefaultAllowedDir: false,
      dataDir,
    };
    const store = new AnalysisStore({ dataDir, retentionHours: 24, maxStorageMb: 512 });
    coordinator = new AnalysisCoordinator({ config, store });

    staticClip = await createStaticRecording(ffmpegBin!, path.join(videoDir, 'static.mp4'));
    multiClip = await createMultiTransitionRecording(ffmpegBin!, path.join(videoDir, 'multi.mp4'));
    errorPopupClip = await createErrorPopupRecording(
      ffmpegBin!,
      path.join(videoDir, 'error_popup.mp4'),
    );
    repeatedClip = await createRepeatedFramesRecording(
      ffmpegBin!,
      path.join(videoDir, 'repeated.mp4'),
    );
    fastNavClip = await createFastNavigationRecording(
      ffmpegBin!,
      path.join(videoDir, 'fast_nav.mp4'),
    );
    longEarlyClip = await createLongEarlyActiveRecording(
      ffmpegBin!,
      path.join(videoDir, 'long_early.mp4'),
    );
  });

  afterAll(async () => {
    await removeDirSafe(rootDir);
  });

  it('deduplicates static and repeated-frame recordings while preserving start/end and state shifts', async () => {
    const staticSummary = await coordinator.analyzeVideo({
      video_path: staticClip,
      optimization_mode: 'balanced',
    });
    expect(staticSummary.budget_report.dropped_for_dedup).toBeGreaterThan(0);
    expect(staticSummary.evidence_overview.retained_frame_count).toBeLessThanOrEqual(3);

    const repeatedSummary = await coordinator.analyzeVideo({
      video_path: repeatedClip,
      optimization_mode: 'balanced',
    });
    // Alternating A -> B -> A drops redundant frames inside identical plateaus
    expect(repeatedSummary.budget_report.dropped_for_dedup).toBeGreaterThan(0);
    expect(repeatedSummary.evidence_overview.retained_frame_count).toBeGreaterThanOrEqual(3);
  });

  it('detects a short localized error popup and preserves before/during/after states', async () => {
    const summary = await coordinator.analyzeVideo({
      video_path: errorPopupClip,
      optimization_mode: 'balanced',
    });

    // Must retain at least one frame inside the popup window [2.4s .. 3.5s]
    const popupFrames = summary.key_frames.filter(
      (f) => f.timestamp_sec >= 2.3 && f.timestamp_sec <= 3.5,
    );
    expect(popupFrames.length).toBeGreaterThanOrEqual(1);

    // Must retain pre-popup context (<2.4s) AND post-popup recovery (>3.5s)
    const beforeFrames = summary.key_frames.filter((f) => f.timestamp_sec < 2.3);
    const afterFrames = summary.key_frames.filter((f) => f.timestamp_sec > 3.5);
    expect(beforeFrames.length).toBeGreaterThanOrEqual(1);
    expect(afterFrames.length).toBeGreaterThanOrEqual(1);

    // Verify compare_video_frames spots the localized bounding box between pre-popup and popup frame
    const preFrame = beforeFrames[beforeFrames.length - 1]!;
    const popupFrame = popupFrames[0]!;
    const diff = await coordinator.compareVideoFrames({
      analysis_id: summary.analysis_id,
      first_frame_id: preFrame.frame_id,
      second_frame_id: popupFrame.frame_id,
      include_diff_image: true,
    });
    expect(diff.metrics.max_block_mae).toBeGreaterThan(15);
    expect(diff.changed_bounding_box).not.toBeNull();
    expect(diff.diff_image?.mime_type).toBe('image/png');
    expect(diff.limitations.some((l) => /pixel-difference/i.test(l))).toBe(true);
  });

  it('captures multi-transition and fast-navigation state changes accurately', async () => {
    const multiSummary = await coordinator.analyzeVideo({
      video_path: multiClip,
      optimization_mode: 'balanced',
    });
    expect(multiSummary.evidence_overview.scene_count).toBeGreaterThanOrEqual(3);

    const fastSummary = await coordinator.analyzeVideo({
      video_path: fastNavClip,
      optimization_mode: 'conservative',
      maximum_frames: 24,
    });
    // 6 distinct rapid screen views -> should retain >= 5 distinct states
    expect(fastSummary.evidence_overview.retained_frame_count).toBeGreaterThanOrEqual(5);
  });

  it('enforces evidence budgets and reports limitations transparently', async () => {
    const constrained = await coordinator.analyzeVideo({
      video_path: fastNavClip,
      optimization_mode: 'balanced',
      maximum_frames: 3,
      budget_overrides: {
        maximum_total_image_bytes: 25_000,
        maximum_timeline_events: 2,
      },
    });

    expect(constrained.evidence_overview.retained_frame_count).toBeLessThanOrEqual(3);
    expect(constrained.budget_report.total_retained_image_bytes).toBeLessThanOrEqual(25_000);
    expect(constrained.evidence_overview.timeline_event_count).toBeLessThanOrEqual(2);
    expect(constrained.budget_report.budget_constrained).toBe(true);
    expect(constrained.budget_report.limitations.length).toBeGreaterThan(0);
  });

  it('supports selective frame resizing and JPEG/WebP re-encoding via getVideoFrames', async () => {
    const summary = await coordinator.analyzeVideo({
      video_path: multiClip,
      optimization_mode: 'aggressive',
      image_format: 'webp',
    });

    const firstId = summary.key_frames[0]!.frame_id;
    const resized = await coordinator.getVideoFrames({
      analysis_id: summary.analysis_id,
      frame_ids: [firstId],
      max_dimension: 320,
      image_quality: 60,
      format: 'jpeg',
    });

    expect(resized.returned_count).toBe(1);
    expect(resized.frames[0]!.mime_type).toBe('image/jpeg');
    expect(resized.frames[0]!.width).toBeLessThanOrEqual(320);
    expect(resized.frames[0]!.base64.length).toBeGreaterThan(50);
  });

  it('maintains bounded temporal coverage across long quiet sections after early transitions', async () => {
    const summary = await coordinator.analyzeVideo({
      video_path: longEarlyClip,
      optimization_mode: 'balanced',
    });

    const timestamps = summary.key_frames.map((f) => f.timestamp_sec);
    let maxGap = 0;
    for (let i = 1; i < timestamps.length; i++) {
      maxGap = Math.max(maxGap, timestamps[i]! - timestamps[i - 1]!);
    }

    expect(timestamps.some((t) => t > 10 && t < 30)).toBe(true);
    expect(maxGap).toBeLessThanOrEqual(15);
  });
});
