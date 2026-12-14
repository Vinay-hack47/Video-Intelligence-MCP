import { promises as fs } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { checkDependencies } from '../config/dependencies.js';
import { loadRuntimeConfig } from '../config/runtime-config.js';
import { AnalysisCoordinator } from '../coordinator/analysis-coordinator.js';
import { execFfmpeg } from '../engine/ffmpeg.js';
import { inspectVideoMetadata } from '../engine/metadata.js';
import { estimateVisionTiles, optimizeFrameFile } from '../intelligence/image-optimization.js';
import { AnalysisStore } from '../storage/analysis-store.js';
import type { OptimizationMode } from '../types/analysis.js';

export interface GroundTruthEvent {
  label: string;
  start_sec: number;
  end_sec: number;
  is_error_state?: boolean;
}

export interface BenchmarkScenario {
  name: string;
  video_path: string;
  ground_truth_events: GroundTruthEvent[];
}

export interface StrategyMetrics {
  strategy:
    | 'A_raw_video_baseline'
    | 'B_fixed_interval_1fps'
    | 'C_adaptive_conservative'
    | 'D_adaptive_balanced'
    | 'E_adaptive_aggressive';
  processing_ms: number;
  peak_rss_mb: number;
  candidate_frames: number;
  retained_frames: number;
  duplicate_reduction_ratio: number;
  total_image_bytes: number;
  timeline_response_bytes: number;
  analyze_response_bytes: number;
  estimated_vision_tiles: number;
  important_event_recall: number;
  error_state_preserved: boolean | null;
}

export interface ScenarioBenchmarkResult {
  scenario: string;
  duration_seconds: number;
  resolution: string;
  fps: number | null;
  strategies: StrategyMetrics[];
}

function evaluateRecall(
  retainedTimestamps: readonly number[],
  events: readonly GroundTruthEvent[],
  toleranceSec = 0.55,
): { eventRecall: number; errorPreserved: boolean | null } {
  if (events.length === 0) {
    return { eventRecall: 1, errorPreserved: null };
  }

  let matchedEvents = 0;
  const errorEvents = events.filter((e) => e.is_error_state);
  let matchedErrors = 0;

  for (const evt of events) {
    const hit = retainedTimestamps.some(
      (ts) => ts >= evt.start_sec - toleranceSec && ts <= evt.end_sec + toleranceSec,
    );
    if (hit) {
      matchedEvents++;
      if (evt.is_error_state) matchedErrors++;
    }
  }

  return {
    eventRecall: Math.round((matchedEvents / events.length) * 1000) / 1000,
    errorPreserved: errorEvents.length > 0 ? matchedErrors === errorEvents.length : null,
  };
}

async function runFixedIntervalBaseline(options: {
  videoPath: string;
  ffmpegBin: string;
  workDir: string;
  durationSeconds: number;
  events: readonly GroundTruthEvent[];
}): Promise<StrategyMetrics> {
  const start = performance.now();
  let peakRss = process.memoryUsage().rss;
  await fs.mkdir(options.workDir, { recursive: true });

  const pattern = path.join(options.workDir, 'fixed_%04d.png');
  await execFfmpeg(
    options.ffmpegBin,
    ['-i', options.videoPath, '-vf', 'fps=1', '-y', pattern],
    60_000,
  );

  const files = (await fs.readdir(options.workDir))
    .filter((f) => f.startsWith('fixed_') && f.endsWith('.png'))
    .sort();

  let totalBytes = 0;
  let totalTiles = 0;
  const timestamps: number[] = [];

  for (let i = 0; i < files.length; i++) {
    const src = path.join(options.workDir, files[i]!);
    const dst = path.join(options.workDir, `opt_${i}.webp`);
    const opt = await optimizeFrameFile({
      inputPath: src,
      outputPath: dst,
      maxDimension: 1024,
      quality: 74,
      format: 'webp',
    });
    totalBytes += opt.size_bytes;
    totalTiles += estimateVisionTiles(opt.width, opt.height);
    timestamps.push(i + 0.5);
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }

  const recall = evaluateRecall(timestamps, options.events);
  const pseudoResponse = JSON.stringify({
    frames: timestamps.map((t, idx) => ({ id: idx, timestamp_sec: t })),
  });

  return {
    strategy: 'B_fixed_interval_1fps',
    processing_ms: Math.round(performance.now() - start),
    peak_rss_mb: Math.round((peakRss / (1024 * 1024)) * 10) / 10,
    candidate_frames: files.length,
    retained_frames: files.length,
    duplicate_reduction_ratio: 0,
    total_image_bytes: totalBytes,
    timeline_response_bytes: 0,
    analyze_response_bytes: Buffer.byteLength(pseudoResponse, 'utf8'),
    estimated_vision_tiles: totalTiles,
    important_event_recall: recall.eventRecall,
    error_state_preserved: recall.errorPreserved,
  };
}

export async function benchmarkScenarios(options: {
  scenarios: readonly BenchmarkScenario[];
  allowedDirs: readonly string[];
  dataDir: string;
}): Promise<ScenarioBenchmarkResult[]> {
  const baseConfig = {
    ...loadRuntimeConfig({} as NodeJS.ProcessEnv),
    allowedDirs: [...options.allowedDirs],
    usingDefaultAllowedDir: false,
    dataDir: options.dataDir,
  };
  const deps = await checkDependencies(baseConfig);
  if (!deps.ffmpeg.available || !deps.ffmpeg.binary_path || !deps.ffprobe.available || !deps.ffprobe.binary_path) {
    throw new Error('FFmpeg and ffprobe are required to run benchmarks.');
  }

  const results: ScenarioBenchmarkResult[] = [];

  for (const scenario of options.scenarios) {
    const stat = await fs.stat(scenario.video_path);
    const meta = await inspectVideoMetadata({
      filePath: scenario.video_path,
      fileSizeBytes: stat.size,
      ffprobeBin: deps.ffprobe.binary_path,
      timeoutMs: 30_000,
      maxDurationSec: 3600,
    });

    const totalRawFrames = Math.max(1, Math.round(meta.duration_seconds * (meta.fps ?? 15)));
    // Measure single frame PNG size as empirical raw frame byte reference
    const sampleDir = path.join(options.dataDir, 'bench-sample', scenario.name);
    await fs.mkdir(sampleDir, { recursive: true });
    const rawSamplePath = path.join(sampleDir, 'sample.png');
    await execFfmpeg(
      deps.ffmpeg.binary_path,
      ['-i', scenario.video_path, '-frames:v', '1', '-y', rawSamplePath],
      15_000,
    );
    const rawSampleStat = await fs.stat(rawSamplePath);
    const rawSampleImg = await sharp(rawSamplePath).metadata();
    const rawTilesPerFrame = estimateVisionTiles(rawSampleImg.width ?? meta.width, rawSampleImg.height ?? meta.height);

    const strategyA: StrategyMetrics = {
      strategy: 'A_raw_video_baseline',
      processing_ms: 0,
      peak_rss_mb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
      candidate_frames: totalRawFrames,
      retained_frames: totalRawFrames,
      duplicate_reduction_ratio: 0,
      total_image_bytes: rawSampleStat.size * totalRawFrames,
      timeline_response_bytes: 0,
      analyze_response_bytes: 0,
      estimated_vision_tiles: rawTilesPerFrame * totalRawFrames,
      important_event_recall: 1,
      error_state_preserved: scenario.ground_truth_events.some((e) => e.is_error_state) ? true : null,
    };

    const strategyB = await runFixedIntervalBaseline({
      videoPath: scenario.video_path,
      ffmpegBin: deps.ffmpeg.binary_path,
      workDir: path.join(options.dataDir, 'bench-fixed', scenario.name),
      durationSeconds: meta.duration_seconds,
      events: scenario.ground_truth_events,
    });

    const modes: Array<{
      mode: OptimizationMode;
      strategy: StrategyMetrics['strategy'];
    }> = [
      { mode: 'conservative', strategy: 'C_adaptive_conservative' },
      { mode: 'balanced', strategy: 'D_adaptive_balanced' },
      { mode: 'aggressive', strategy: 'E_adaptive_aggressive' },
    ];

    const adaptiveResults: StrategyMetrics[] = [];
    for (const item of modes) {
      const store = new AnalysisStore({
        dataDir: path.join(options.dataDir, `bench-${item.mode}`),
        retentionHours: 24,
        maxStorageMb: 512,
      });
      const coordinator = new AnalysisCoordinator({ config: baseConfig, store });
      const t0 = performance.now();
      let peakRss = process.memoryUsage().rss;

      const summary = await coordinator.analyzeVideo({
        video_path: scenario.video_path,
        optimization_mode: item.mode,
        force_refresh: true,
      });
      peakRss = Math.max(peakRss, process.memoryUsage().rss);

      const timeline = await coordinator.getVideoTimeline({ analysis_id: summary.analysis_id });
      const elapsed = Math.round(performance.now() - t0);
      const retainedTimestamps = summary.key_frames.map((f) => f.timestamp_sec);
      const recall = evaluateRecall(retainedTimestamps, scenario.ground_truth_events);

      const candCount = Math.max(1, summary.budget_report.candidate_frames_generated);
      const dedupRatio =
        Math.round(((candCount - summary.evidence_overview.retained_frame_count) / candCount) * 1000) /
        1000;

      adaptiveResults.push({
        strategy: item.strategy,
        processing_ms: elapsed,
        peak_rss_mb: Math.round((peakRss / (1024 * 1024)) * 10) / 10,
        candidate_frames: summary.budget_report.candidate_frames_generated,
        retained_frames: summary.evidence_overview.retained_frame_count,
        duplicate_reduction_ratio: dedupRatio,
        total_image_bytes: summary.budget_report.total_retained_image_bytes,
        timeline_response_bytes: Buffer.byteLength(JSON.stringify(timeline), 'utf8'),
        analyze_response_bytes: Buffer.byteLength(JSON.stringify(summary), 'utf8'),
        estimated_vision_tiles: summary.budget_report.estimated_vision_tiles,
        important_event_recall: recall.eventRecall,
        error_state_preserved: recall.errorPreserved,
      });
    }

    results.push({
      scenario: scenario.name,
      duration_seconds: meta.duration_seconds,
      resolution: meta.resolution,
      fps: meta.fps,
      strategies: [strategyA, strategyB, ...adaptiveResults],
    });
  }

  return results;
}
