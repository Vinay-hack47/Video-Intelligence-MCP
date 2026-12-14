import { promises as fs } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { CandidateFrame, FrameSelectionReason, VideoMetadata } from '../types/analysis.js';
import { execFfmpeg } from './ffmpeg.js';
import type { SceneTransition } from './scene-detection.js';

export interface CandidatePlanEntry {
  timestamp_sec: number;
  reason: FrameSelectionReason;
  scene_score?: number;
}

export interface BuildCandidatePlanOptions {
  durationSeconds: number;
  transitions: readonly SceneTransition[];
  anchorCount: number;
  maxTransitionClusters: number;
  beforeOffsetSec: number;
  afterOffsetSec: number;
  maxCandidates: number;
}

const REASON_PRIORITY: Record<FrameSelectionReason, number> = {
  anchor_start: 100,
  anchor_end: 99,
  scene_change: 95,
  localized_ui_change: 92,
  transition_before: 85,
  transition_after: 84,
  ocr_text_change: 80,
  anchor_interval: 50,
};

function clampTimestamp(t: number, duration: number): number {
  if (duration <= 0) return 0;
  const maxSafe = Math.max(0, duration - 0.04);
  return Math.round(Math.max(0, Math.min(t, maxSafe)) * 1000) / 1000;
}

/**
 * Select up to `limit` transitions distributed round-robin across time buckets
 * so dense activity early in a video cannot starve transitions later in the video.
 */
function selectDistributedTransitions(
  transitions: readonly SceneTransition[],
  durationSeconds: number,
  limit: number,
): SceneTransition[] {
  if (transitions.length <= limit) return [...transitions];
  if (durationSeconds <= 0 || limit <= 1) {
    return [...transitions].sort((a, b) => b.scene_score - a.scene_score).slice(0, limit);
  }

  const bucketCount = Math.min(6, Math.max(2, Math.floor(limit / 2)));
  const buckets: SceneTransition[][] = Array.from({ length: bucketCount }, () => []);

  for (const tr of transitions) {
    const idx = Math.min(
      bucketCount - 1,
      Math.max(0, Math.floor((tr.timestamp_sec / durationSeconds) * bucketCount)),
    );
    buckets[idx]!.push(tr);
  }

  for (const bucket of buckets) {
    bucket.sort((a, b) => b.scene_score - a.scene_score);
  }

  const picked: SceneTransition[] = [];
  let progress = true;
  while (picked.length < limit && progress) {
    progress = false;
    for (const bucket of buckets) {
      if (picked.length >= limit) break;
      const next = bucket.shift();
      if (next) {
        picked.push(next);
        progress = true;
      }
    }
  }

  return picked;
}

/**
 * Build a prioritized list of candidate timestamps combining start/end anchors,
 * time-distributed transitions with before/during/after interaction windows, and periodic anchors.
 */
export function buildCandidatePlan(options: BuildCandidatePlanOptions): CandidatePlanEntry[] {
  const duration = Math.max(0, options.durationSeconds);
  const raw: CandidatePlanEntry[] = [];

  if (duration <= 0.1) {
    return [{ timestamp_sec: 0, reason: 'anchor_start' }];
  }

  // Always preserve start and end state anchors.
  raw.push({ timestamp_sec: clampTimestamp(0.02, duration), reason: 'anchor_start' });
  raw.push({
    timestamp_sec: clampTimestamp(Math.max(0.05, duration - 0.08), duration),
    reason: 'anchor_end',
  });

  // Preserve top scene transitions distributed across the full video + before/after windows.
  const rankedTransitions = selectDistributedTransitions(
    options.transitions,
    duration,
    options.maxTransitionClusters,
  );

  for (const tr of rankedTransitions) {
    const baseReason: FrameSelectionReason =
      tr.kind === 'hard_cut' ? 'scene_change' : 'localized_ui_change';

    raw.push({
      timestamp_sec: clampTimestamp(tr.timestamp_sec, duration),
      reason: baseReason,
      scene_score: tr.scene_score,
    });

    if (options.beforeOffsetSec > 0 && tr.burst_start_sec > 0.08) {
      raw.push({
        timestamp_sec: clampTimestamp(tr.burst_start_sec - options.beforeOffsetSec, duration),
        reason: 'transition_before',
        scene_score: tr.scene_score,
      });
    }

    if (options.afterOffsetSec > 0 && tr.burst_end_sec + 0.05 < duration) {
      raw.push({
        timestamp_sec: clampTimestamp(tr.burst_end_sec + options.afterOffsetSec, duration),
        reason: 'transition_after',
        scene_score: tr.scene_score,
      });
    }
  }

  // Add periodic temporal anchors to guarantee coverage across static or slow-changing segments.
  const anchorCount = Math.max(0, options.anchorCount);
  for (let i = 1; i <= anchorCount; i++) {
    const t = (i * duration) / (anchorCount + 1);
    raw.push({
      timestamp_sec: clampTimestamp(t, duration),
      reason: 'anchor_interval',
    });
  }

  // Coalesce near-identical timestamps (within 0.10s), preserving higher-priority reason.
  raw.sort((a, b) => a.timestamp_sec - b.timestamp_sec);
  const coalesced: CandidatePlanEntry[] = [];
  for (const item of raw) {
    const prev = coalesced[coalesced.length - 1];
    if (prev && Math.abs(item.timestamp_sec - prev.timestamp_sec) < 0.1) {
      if (REASON_PRIORITY[item.reason] > REASON_PRIORITY[prev.reason]) {
        coalesced[coalesced.length - 1] = {
          ...item,
          scene_score: item.scene_score ?? prev.scene_score,
        };
      }
    } else {
      coalesced.push(item);
    }
  }

  if (coalesced.length <= options.maxCandidates) {
    return coalesced;
  }

  // If over candidate cap, retain highest priority entries and re-sort chronologically.
  return coalesced
    .sort((a, b) => {
      const pDiff = REASON_PRIORITY[b.reason] - REASON_PRIORITY[a.reason];
      if (pDiff !== 0) return pDiff;
      return (b.scene_score ?? 0) - (a.scene_score ?? 0);
    })
    .slice(0, options.maxCandidates)
    .sort((a, b) => a.timestamp_sec - b.timestamp_sec);
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  async function next(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]!, idx);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

/**
 * Extract full-resolution candidate PNG stills into temporaryDir for accurate CV metrics & OCR.
 */
export async function extractCandidateFrames(options: {
  filePath: string;
  metadata: VideoMetadata;
  plan: readonly CandidatePlanEntry[];
  temporaryDir: string;
  ffmpegBin: string;
  timeoutMs: number;
  concurrency?: number;
}): Promise<CandidateFrame[]> {
  await fs.mkdir(options.temporaryDir, { recursive: true });

  const extracted = await runWithConcurrency(
    options.plan,
    options.concurrency ?? 4,
    async (entry, idx): Promise<CandidateFrame | null> => {
      const outPath = path.join(
        options.temporaryDir,
        `cand_${String(idx).padStart(4, '0')}.png`,
      );
      try {
        await execFfmpeg(
          options.ffmpegBin,
          [
            '-ss',
            entry.timestamp_sec.toFixed(3),
            '-i',
            options.filePath,
            '-frames:v',
            '1',
            '-an',
            '-sn',
            '-y',
            outPath,
          ],
          Math.min(options.timeoutMs, 30_000),
        );
        const stat = await fs.stat(outPath);
        if (stat.size <= 0) return null;
        const imgMeta = await sharp(outPath).metadata();
        return {
          index: idx,
          timestamp_sec: entry.timestamp_sec,
          file_path: outPath,
          width: imgMeta.width ?? options.metadata.width,
          height: imgMeta.height ?? options.metadata.height,
          reason: entry.reason,
          ...(entry.scene_score !== undefined ? { scene_score: entry.scene_score } : {}),
        };
      } catch {
        return null;
      }
    },
  );

  return extracted.filter((frame): frame is CandidateFrame => frame !== null);
}
