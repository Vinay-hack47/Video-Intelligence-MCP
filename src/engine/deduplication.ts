import sharp from 'sharp';
import type { CandidateFrame, FrameDiffMetrics, FrameSelectionReason } from '../types/analysis.js';

const DHASH_WIDTH = 9;
const DHASH_HEIGHT = 8;
const SIG_WIDTH = 160;
const SIG_HEIGHT = 120;
const GRID_COLS = 16;
const GRID_ROWS = 12;

export interface FrameSignature {
  dhash: Buffer;
  meanBrightness: number;
  grayBuffer: Buffer;
  width: number;
  height: number;
}

export interface DeduplicatedCandidate {
  candidate: CandidateFrame;
  reasons: FrameSelectionReason[];
  diffFromPrevious?: FrameDiffMetrics;
  signature: FrameSignature;
  temporalCoverage?: boolean;
}

export interface DeduplicationOptions {
  maxDHashDistance: number;
  minGlobalMae: number;
  minBlockMaeForUiChange: number;
  minChangedPixelRatio: number;
  blankBrightnessThreshold?: number;
  maxGapSec?: number;
  ocrTextsByIndex?: readonly string[];
}

export function hammingDistance(a: Buffer, b: Buffer): number {
  const len = Math.min(a.length, b.length);
  let dist = 0;
  for (let i = 0; i < len; i++) {
    let xor = (a[i] ?? 0) ^ (b[i] ?? 0);
    while (xor !== 0) {
      dist += xor & 1;
      xor >>= 1;
    }
  }
  return dist;
}

export function computeDHashFromGray9x8(pixels: Buffer): Buffer {
  const hash = Buffer.alloc(8);
  let bitIdx = 0;
  for (let y = 0; y < DHASH_HEIGHT; y++) {
    for (let x = 0; x < DHASH_WIDTH - 1; x++) {
      const left = pixels[y * DHASH_WIDTH + x] ?? 0;
      const right = pixels[y * DHASH_WIDTH + x + 1] ?? 0;
      if (left > right) {
        hash[Math.floor(bitIdx / 8)]! |= 1 << (7 - (bitIdx % 8));
      }
      bitIdx++;
    }
  }
  return hash;
}

export async function computeFrameSignature(filePath: string): Promise<FrameSignature> {
  const [hashPixels, sigPixels] = await Promise.all([
    sharp(filePath)
      .greyscale()
      .resize(DHASH_WIDTH, DHASH_HEIGHT, { fit: 'fill' })
      .raw()
      .toBuffer(),
    sharp(filePath)
      .greyscale()
      .resize(SIG_WIDTH, SIG_HEIGHT, { fit: 'fill' })
      .raw()
      .toBuffer(),
  ]);

  let sum = 0;
  for (let i = 0; i < sigPixels.length; i++) {
    sum += sigPixels[i] ?? 0;
  }

  return {
    dhash: computeDHashFromGray9x8(hashPixels),
    meanBrightness: sigPixels.length > 0 ? sum / sigPixels.length : 0,
    grayBuffer: sigPixels,
    width: SIG_WIDTH,
    height: SIG_HEIGHT,
  };
}

/**
 * Compare two normalized grayscale frame signatures across both global and 16x12 local blocks.
 */
export function compareFrameSignatures(
  prev: FrameSignature,
  curr: FrameSignature,
  pixelDeltaThreshold = 16,
  blockMaeThreshold = 8,
): FrameDiffMetrics {
  const len = Math.min(prev.grayBuffer.length, curr.grayBuffer.length);
  let absSum = 0;
  let sqSum = 0;
  let changedPixels = 0;

  for (let i = 0; i < len; i++) {
    const diff = Math.abs((curr.grayBuffer[i] ?? 0) - (prev.grayBuffer[i] ?? 0));
    absSum += diff;
    sqSum += diff * diff;
    if (diff >= pixelDeltaThreshold) {
      changedPixels++;
    }
  }

  const blockW = Math.floor(SIG_WIDTH / GRID_COLS);
  const blockH = Math.floor(SIG_HEIGHT / GRID_ROWS);
  let maxBlockMae = 0;
  let changedBlockCount = 0;

  for (let by = 0; by < GRID_ROWS; by++) {
    for (let bx = 0; bx < GRID_COLS; bx++) {
      let blockSum = 0;
      const count = blockW * blockH;
      for (let y = by * blockH; y < (by + 1) * blockH; y++) {
        const rowOffset = y * SIG_WIDTH;
        for (let x = bx * blockW; x < (bx + 1) * blockW; x++) {
          const idx = rowOffset + x;
          blockSum += Math.abs((curr.grayBuffer[idx] ?? 0) - (prev.grayBuffer[idx] ?? 0));
        }
      }
      const blockMae = count > 0 ? blockSum / count : 0;
      if (blockMae > maxBlockMae) maxBlockMae = blockMae;
      if (blockMae >= blockMaeThreshold) changedBlockCount++;
    }
  }

  return {
    dhash_distance_from_prev: hammingDistance(prev.dhash, curr.dhash),
    global_mae: len > 0 ? Math.round((absSum / len) * 100) / 100 : 0,
    max_block_mae: Math.round(maxBlockMae * 100) / 100,
    changed_block_count: changedBlockCount,
    changed_pixel_ratio: len > 0 ? Math.round((changedPixels / len) * 10_000) / 10_000 : 0,
  };
}

function normalizeTextForCompare(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Multi-signal deduplication: removes visually redundant frames while preserving
 * global scene cuts, localized UI changes (popups/errors), protected start/end anchors,
 * transition context pairs, and frames whose OCR text changed.
 */
export async function deduplicateCandidates(
  candidates: readonly CandidateFrame[],
  options: DeduplicationOptions,
): Promise<{
  kept: DeduplicatedCandidate[];
  blankRemovedCount: number;
  duplicateRemovedCount: number;
}> {
  if (candidates.length === 0) {
    return { kept: [], blankRemovedCount: 0, duplicateRemovedCount: 0 };
  }

  const signatures = await Promise.all(
    candidates.map((cand) => computeFrameSignature(cand.file_path)),
  );

  const blankThreshold = options.blankBrightnessThreshold ?? 6;
  const nonBlankEntries: Array<{
    candidate: CandidateFrame;
    signature: FrameSignature;
    ocrText: string;
  }> = [];

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const signature = signatures[i]!;
    const ocrText = normalizeTextForCompare(options.ocrTextsByIndex?.[i] ?? '');
    const isProtected =
      candidate.reason === 'anchor_start' || candidate.reason === 'anchor_end';
    if (signature.meanBrightness >= blankThreshold || isProtected) {
      nonBlankEntries.push({ candidate, signature, ocrText });
    }
  }

  // If every single frame was completely dark, retain first/last rather than returning nothing.
  const working =
    nonBlankEntries.length > 0
      ? nonBlankEntries
      : candidates.map((candidate, i) => ({
          candidate,
          signature: signatures[i]!,
          ocrText: normalizeTextForCompare(options.ocrTextsByIndex?.[i] ?? ''),
        }));

  const blankRemovedCount = Math.max(0, candidates.length - nonBlankEntries.length);
  if (working.length === 0) {
    return { kept: [], blankRemovedCount, duplicateRemovedCount: 0 };
  }

  const first = working[0]!;
  const kept: DeduplicatedCandidate[] = [
    {
      candidate: first.candidate,
      reasons: [first.candidate.reason],
      signature: first.signature,
    },
  ];

  let lastKeptSig = first.signature;
  let lastKeptOcr = first.ocrText;
  let lastKeptTimestamp = first.candidate.timestamp_sec;

  for (let i = 1; i < working.length; i++) {
    const entry = working[i]!;
    const diff = compareFrameSignatures(lastKeptSig, entry.signature);
    const isEndAnchor = entry.candidate.reason === 'anchor_end';
    const isBeforeAfter =
      entry.candidate.reason === 'transition_before' ||
      entry.candidate.reason === 'transition_after';

    const globalVisualChange =
      diff.dhash_distance_from_prev > options.maxDHashDistance ||
      diff.global_mae >= options.minGlobalMae;

    const localizedUiChange =
      diff.max_block_mae >= options.minBlockMaeForUiChange ||
      (diff.changed_block_count >= 2 && diff.changed_pixel_ratio >= options.minChangedPixelRatio);

    const textChanged = entry.ocrText.length > 0 && entry.ocrText !== lastKeptOcr;

    const virtuallyIdentical =
      diff.dhash_distance_from_prev === 0 &&
      diff.max_block_mae < 3 &&
      diff.changed_pixel_ratio < 0.0015 &&
      !textChanged;

    const gapExceeded =
      options.maxGapSec !== undefined &&
      options.maxGapSec > 0 &&
      entry.candidate.reason === 'anchor_interval' &&
      entry.candidate.timestamp_sec - lastKeptTimestamp >= options.maxGapSec;

    const shouldKeep =
      isEndAnchor ||
      globalVisualChange ||
      localizedUiChange ||
      textChanged ||
      gapExceeded ||
      (isBeforeAfter && !virtuallyIdentical);

    if (shouldKeep) {
      const reasons: FrameSelectionReason[] = [entry.candidate.reason];
      if (localizedUiChange && !reasons.includes('localized_ui_change')) {
        reasons.push('localized_ui_change');
      }
      if (textChanged && !reasons.includes('ocr_text_change')) {
        reasons.push('ocr_text_change');
      }
      kept.push({
        candidate: entry.candidate,
        reasons,
        diffFromPrevious: diff,
        signature: entry.signature,
        ...(gapExceeded && !globalVisualChange && !localizedUiChange && !textChanged
          ? { temporalCoverage: true }
          : {}),
      });
      lastKeptSig = entry.signature;
      lastKeptTimestamp = entry.candidate.timestamp_sec;
      if (entry.ocrText.length > 0) {
        lastKeptOcr = entry.ocrText;
      }
    }
  }

  const duplicateRemovedCount = Math.max(0, working.length - kept.length);
  return { kept, blankRemovedCount, duplicateRemovedCount };
}
