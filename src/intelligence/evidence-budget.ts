import { promises as fs } from 'node:fs';
import path from 'node:path';
import { formatTimestamp } from '../engine/ffmpeg.js';
import type {
  BudgetReport,
  EvidenceBudget,
  ImageFormat,
  StoredFrameRecord,
} from '../types/analysis.js';
import type { ScoredCandidate } from './event-selection.js';
import { estimateVisionTiles, optimizeFrameFile } from './image-optimization.js';

export interface BudgetSelectionResult {
  retainedFrames: StoredFrameRecord[];
  budgetReport: BudgetReport;
}

function selectWithinFrameBudget(
  candidates: readonly ScoredCandidate[],
  maxFrames: number,
): ScoredCandidate[] {
  if (candidates.length <= maxFrames) {
    return [...candidates];
  }

  const isLocked = (item: ScoredCandidate): boolean => {
    const r = item.entry.candidate.reason;
    return (
      r === 'anchor_start' ||
      r === 'anchor_end' ||
      Boolean(item.entry.temporalCoverage) ||
      (item.ocrObservation?.error_indicators.length ?? 0) > 0
    );
  };

  const locked = candidates.filter(isLocked);
  if (locked.length >= maxFrames) {
    return [...locked]
      .sort((a, b) => b.importanceScore - a.importanceScore)
      .slice(0, maxFrames);
  }

  const remainingSlots = maxFrames - locked.length;
  const pool = candidates.filter((item) => !isLocked(item));
  if (pool.length <= remainingSlots) {
    return [...locked, ...pool];
  }

  const minTime = candidates[0]!.entry.candidate.timestamp_sec;
  const maxTime = candidates[candidates.length - 1]!.entry.candidate.timestamp_sec;
  const span = Math.max(0.001, maxTime - minTime);
  const bucketCount = Math.min(6, Math.max(2, remainingSlots));
  const buckets: ScoredCandidate[][] = Array.from({ length: bucketCount }, () => []);

  for (const item of pool) {
    const idx = Math.min(
      bucketCount - 1,
      Math.max(0, Math.floor(((item.entry.candidate.timestamp_sec - minTime) / span) * bucketCount)),
    );
    buckets[idx]!.push(item);
  }

  for (const bucket of buckets) {
    bucket.sort((a, b) => b.importanceScore - a.importanceScore);
  }

  const picked: ScoredCandidate[] = [...locked];
  let progress = true;
  while (picked.length < maxFrames && progress) {
    progress = false;
    for (const bucket of buckets) {
      if (picked.length >= maxFrames) break;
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
 * Select and optimize frames under the configured EvidenceBudget.
 * Prioritizes high-importance transitions, error states, and interaction context,
 * attempts graceful compression scaling before dropping frames for byte limits,
 * and explicitly reports any constraints applied.
 */
export async function applyEvidenceBudget(options: {
  scoredCandidates: readonly ScoredCandidate[];
  candidateCountGenerated: number;
  framesDir: string;
  imageQuality: number;
  imageFormat: ImageFormat;
  budget: EvidenceBudget;
}): Promise<BudgetSelectionResult> {
  const { scoredCandidates, budget } = options;
  const limitations: string[] = [];

  if (scoredCandidates.length === 0) {
    return {
      retainedFrames: [],
      budgetReport: {
        budget,
        candidate_frames_generated: options.candidateCountGenerated,
        frames_after_dedup: 0,
        retained_frames: 0,
        dropped_for_dedup: options.candidateCountGenerated,
        dropped_for_budget: 0,
        total_retained_image_bytes: 0,
        budget_constrained: false,
        limitations,
        estimated_vision_tiles: 0,
        note: 'No decodable visual frames were retained.',
      },
    };
  }

  // Step 1: Select up to maximum_frames preserving anchors, gap coverage, and time-distributed peaks.
  let selected = selectWithinFrameBudget(scoredCandidates, budget.maximum_frames);
  const droppedForCount = Math.max(0, scoredCandidates.length - selected.length);
  if (droppedForCount > 0) {
    limitations.push(
      `Frame count budget (${budget.maximum_frames}) trimmed ${droppedForCount} lower-priority deduplicated frame(s).`,
    );
  }

  // Restore chronological order.
  selected.sort((a, b) => a.entry.candidate.timestamp_sec - b.entry.candidate.timestamp_sec);

  // Step 2: Optimize selected frames into framesDir, tracking byte total.
  const ext = options.imageFormat === 'webp' ? 'webp' : 'jpg';
  const optimizeAll = async (
    items: readonly ScoredCandidate[],
    quality: number,
    maxDim: number,
  ): Promise<Array<{ scored: ScoredCandidate; sizeBytes: number; width: number; height: number; filePath: string; fileName: string }>> => {
    const out: Array<{
      scored: ScoredCandidate;
      sizeBytes: number;
      width: number;
      height: number;
      filePath: string;
      fileName: string;
    }> = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const fileName = `frame_${String(i + 1).padStart(4, '0')}.${ext}`;
      const outputPath = path.join(options.framesDir, fileName);
      const info = await optimizeFrameFile({
        inputPath: item.entry.candidate.file_path,
        outputPath,
        maxDimension: maxDim,
        quality,
        format: options.imageFormat,
      });
      out.push({
        scored: item,
        sizeBytes: info.size_bytes,
        width: info.width,
        height: info.height,
        filePath: outputPath,
        fileName,
      });
    }
    return out;
  };

  let optimized = await optimizeAll(selected, options.imageQuality, budget.maximum_image_dimension);
  let totalBytes = optimized.reduce((acc, item) => acc + item.sizeBytes, 0);

  // Step 3: If over byte budget, attempt graceful quality reduction before dropping frames.
  if (totalBytes > budget.maximum_total_image_bytes && options.imageQuality > 50) {
    const steppedQuality = Math.max(45, options.imageQuality - 20);
    optimized = await optimizeAll(selected, steppedQuality, budget.maximum_image_dimension);
    totalBytes = optimized.reduce((acc, item) => acc + item.sizeBytes, 0);
    limitations.push(
      `Reduced image quality to ${steppedQuality} to fit ${optimized.length} frames within maximum_total_image_bytes (${budget.maximum_total_image_bytes} B).`,
    );
  }

  // Step 4: If still over byte budget, prune lowest-priority frames (keep at least 1).
  let droppedForBytes = 0;
  if (totalBytes > budget.maximum_total_image_bytes && optimized.length > 1) {
    const byPriorityAsc = [...optimized].sort(
      (a, b) => a.scored.importanceScore - b.scored.importanceScore,
    );
    const removedSet = new Set<string>();
    for (const victim of byPriorityAsc) {
      if (totalBytes <= budget.maximum_total_image_bytes) break;
      if (optimized.length - removedSet.size <= 1) break;
      removedSet.add(victim.fileName);
      totalBytes -= victim.sizeBytes;
      droppedForBytes++;
      await fs.rm(victim.filePath, { force: true }).catch(() => undefined);
    }

    if (droppedForBytes > 0) {
      const keptChronological = optimized.filter((item) => !removedSet.has(item.fileName));
      // Re-index filenames cleanly after pruning so frame_0001..N stay contiguous.
      const reindexed: typeof optimized = [];
      for (let i = 0; i < keptChronological.length; i++) {
        const item = keptChronological[i]!;
        const newName = `frame_${String(i + 1).padStart(4, '0')}.${ext}`;
        const newPath = path.join(options.framesDir, newName);
        if (item.filePath !== newPath) {
          await fs.rename(item.filePath, newPath);
        }
        reindexed.push({ ...item, fileName: newName, filePath: newPath });
      }
      optimized = reindexed;
      limitations.push(
        `Byte budget (${budget.maximum_total_image_bytes} B) required dropping ${droppedForBytes} additional lower-priority frame(s).`,
      );
    }
  }

  const retainedFrames: StoredFrameRecord[] = optimized.map((item, idx) => {
    const frameId = `frame_${String(idx + 1).padStart(4, '0')}`;
    const cand = item.scored.entry.candidate;
    const obs = item.scored.ocrObservation;
    if (obs) {
      obs.frame_id = frameId;
    }

    return {
      frame_id: frameId,
      timestamp_sec: cand.timestamp_sec,
      timestamp_formatted: formatTimestamp(cand.timestamp_sec),
      file_name: item.fileName,
      format: options.imageFormat,
      width: item.width,
      height: item.height,
      size_bytes: item.sizeBytes,
      selection_reasons: item.scored.entry.reasons,
      importance_score: item.scored.importanceScore,
      ...(item.scored.entry.diffFromPrevious
        ? { diff_from_previous: item.scored.entry.diffFromPrevious }
        : {}),
      ...(obs ? { ocr_text: obs.text } : {}),
    };
  });

  const estimatedTiles = retainedFrames.reduce(
    (acc, frame) => acc + estimateVisionTiles(frame.width, frame.height),
    0,
  );
  const droppedForDedup = Math.max(0, options.candidateCountGenerated - scoredCandidates.length);
  const totalDroppedBudget = droppedForCount + droppedForBytes;

  return {
    retainedFrames,
    budgetReport: {
      budget,
      candidate_frames_generated: options.candidateCountGenerated,
      frames_after_dedup: scoredCandidates.length,
      retained_frames: retainedFrames.length,
      dropped_for_dedup: droppedForDedup,
      dropped_for_budget: totalDroppedBudget,
      total_retained_image_bytes: retainedFrames.reduce((acc, f) => acc + f.size_bytes, 0),
      budget_constrained: totalDroppedBudget > 0 || limitations.length > 0,
      limitations,
      estimated_vision_tiles: estimatedTiles,
      note: 'estimated_vision_tiles uses a 512px-tile heuristic; actual LLM vision token usage depends on the connected AI client.',
    },
  };
}
