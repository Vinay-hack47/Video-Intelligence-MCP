import type { RuntimeConfig } from '../config/runtime-config.js';
import { execFfmpeg } from './ffmpeg.js';

export interface SceneTransition {
  timestamp_sec: number;
  burst_start_sec: number;
  burst_end_sec: number;
  scene_score: number;
  kind: 'hard_cut' | 'localized_ui_change';
}

export interface SceneDetectionOptions {
  filePath: string;
  durationSeconds: number;
  ffmpegBin: string;
  timeoutMs: number;
  sceneSensitivity: number; // 0.05 (very sensitive) to 0.95 (hard cuts only)
  config?: RuntimeConfig;
}

/**
 * Parse `pts_time:<t>` and `lavfi.scene_score=<score>` pairs emitted by FFmpeg metadata=print.
 */
export function parseMetadataSceneOutput(output: string): Array<{ timestamp_sec: number; scene_score: number }> {
  const results: Array<{ timestamp_sec: number; scene_score: number }> = [];
  let currentTime: number | null = null;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const ptsMatch = line.match(/pts_time:\s*(-?\d+(?:\.\d+)?)/);
    if (ptsMatch?.[1]) {
      const t = Number(ptsMatch[1]);
      currentTime = Number.isFinite(t) && t >= 0 ? t : null;
      continue;
    }

    const scoreMatch = line.match(/lavfi\.scene_score=\s*(\d+(?:\.\d+)?)/);
    if (scoreMatch?.[1] && currentTime !== null) {
      const score = Number(scoreMatch[1]);
      if (Number.isFinite(score)) {
        results.push({ timestamp_sec: currentTime, scene_score: score });
      }
      currentTime = null;
    }
  }

  return results;
}

/**
 * Group consecutive transition spikes within `minGapSec` into a single transition
 * holding burst start/peak/end bounds so before/during/after states can be sampled.
 */
export function coalesceSceneSpikes(
  spikes: ReadonlyArray<{ timestamp_sec: number; scene_score: number }>,
  hardCutThreshold: number,
  minGapSec = 0.45,
): SceneTransition[] {
  if (spikes.length === 0) return [];

  const sorted = [...spikes].sort((a, b) => a.timestamp_sec - b.timestamp_sec);
  const transitions: SceneTransition[] = [];

  let groupStart = sorted[0]!.timestamp_sec;
  let groupEnd = sorted[0]!.timestamp_sec;
  let peak = sorted[0]!;

  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i]!;
    if (curr.timestamp_sec - groupEnd <= minGapSec) {
      groupEnd = curr.timestamp_sec;
      if (curr.scene_score > peak.scene_score) {
        peak = curr;
      }
    } else {
      transitions.push({
        timestamp_sec: peak.timestamp_sec,
        burst_start_sec: groupStart,
        burst_end_sec: groupEnd,
        scene_score: Math.round(peak.scene_score * 10_000) / 10_000,
        kind: peak.scene_score >= hardCutThreshold ? 'hard_cut' : 'localized_ui_change',
      });
      groupStart = curr.timestamp_sec;
      groupEnd = curr.timestamp_sec;
      peak = curr;
    }
  }

  transitions.push({
    timestamp_sec: peak.timestamp_sec,
    burst_start_sec: groupStart,
    burst_end_sec: groupEnd,
    scene_score: Math.round(peak.scene_score * 10_000) / 10_000,
    kind: peak.scene_score >= hardCutThreshold ? 'hard_cut' : 'localized_ui_change',
  });

  return transitions;
}

/**
 * Convert user sensitivity (0..1, higher = more sensitive) into FFmpeg's scene threshold.
 * Note: screen recording popups/modals typically score ~0.008–0.05 on full-frame scene diff,
 * whereas hard cuts score >= 0.15. We keep the probe floor low enough to catch localized UI updates.
 */
export function mapSensitivityToThresholds(sensitivity: number): {
  probeFloor: number;
  hardCutThreshold: number;
} {
  const clamped = Math.max(0.05, Math.min(0.95, sensitivity));
  // Higher sensitivity -> lower threshold so subtle 1080p UI updates (0.003–0.015) are detected.
  // sensitivity 0.72 -> ~0.0021, 0.55 -> ~0.0038, 0.35 -> ~0.0081, 0.15 -> ~0.0155
  const probeFloor = Math.round((0.0015 + Math.pow(1 - clamped, 2.8) * 0.022) * 10_000) / 10_000;
  const hardCutThreshold = Math.round((0.08 + (1 - clamped) * 0.25) * 1000) / 1000;
  return { probeFloor, hardCutThreshold };
}

/**
 * Detect visual transitions across a video using a fast downscaled FFmpeg proxy stream.
 */
export async function detectSceneTransitions(
  options: SceneDetectionOptions,
): Promise<SceneTransition[]> {
  if (options.durationSeconds <= 0) {
    return [];
  }

  const { probeFloor, hardCutThreshold } = mapSensitivityToThresholds(options.sceneSensitivity);
  const vf = `scale=320:-2:flags=fast_bilinear,select='gt(scene,${probeFloor})',metadata=print:file=-`;

  const result = await execFfmpeg(
    options.ffmpegBin,
    ['-i', options.filePath, '-an', '-sn', '-dn', '-vf', vf, '-f', 'null', '-'],
    options.timeoutMs,
  );

  const spikes = parseMetadataSceneOutput(result.stdout);
  return coalesceSceneSpikes(spikes, hardCutThreshold);
}
