import { promises as fs } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { formatTimestamp } from '../engine/ffmpeg.js';
import { runProcess } from '../security/process-runner.js';
import type { CandidateFrame, OcrObservation } from '../types/analysis.js';

export interface OcrRunner {
  recognizeFile(imagePath: string, language: string, timeoutMs: number): Promise<string>;
}

const ERROR_PATTERN =
  /\b(error|exception|failed|failure|fatal|panic|traceback|unhandled|enoent|eacces|econnrefused|etimedout|typeerror|referenceerror|syntaxerror|crash|crashed|denied|forbidden|unauthorized|status\s*(?:4\d\d|5\d\d))\b/gi;

export function normalizeOcrText(raw: string): string {
  return raw
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function detectErrorIndicators(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();
  for (const match of text.matchAll(ERROR_PATTERN)) {
    if (match[0]) {
      found.add(match[0].toLowerCase());
    }
  }
  return Array.from(found).sort();
}

function tokenSet(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9_./:-]+/)
      .filter((t) => t.length >= 2),
  );
}

export function textJaccardSimilarity(a: string, b: string): number {
  const normA = a.replace(/\s+/g, ' ').trim().toLowerCase();
  const normB = b.replace(/\s+/g, ' ').trim().toLowerCase();
  if (normA === normB) return 1;
  if (!normA || !normB) return 0;

  const setA = tokenSet(normA);
  const setB = tokenSet(normB);
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

/**
 * Preprocess a full-resolution frame for Tesseract LSTM accuracy:
 * greyscale + Lanczos upscale to >=1600px wide (max 2800px) + normalize + mild sharpen.
 */
export async function preprocessImageForOcr(
  inputPath: string,
  outputPath: string,
): Promise<string> {
  try {
    const meta = await sharp(inputPath).metadata();
    const width = meta.width ?? 0;
    const targetWidth =
      width > 0 && width < 1600 ? Math.min(2800, Math.max(1600, width * 2)) : undefined;

    let pipeline = sharp(inputPath).greyscale();
    if (targetWidth) {
      pipeline = pipeline.resize({ width: targetWidth, kernel: sharp.kernel.lanczos3 });
    }
    await pipeline.normalise().sharpen({ sigma: 0.9 }).png().toFile(outputPath);
    return outputPath;
  } catch {
    return inputPath;
  }
}

export function createTesseractCliRunner(tesseractBin: string): OcrRunner {
  return {
    async recognizeFile(imagePath: string, language: string, timeoutMs: number): Promise<string> {
      const res = await runProcess(
        tesseractBin,
        [
          imagePath,
          'stdout',
          '-l',
          language,
          '--oem',
          '1',
          '--psm',
          '3',
          '--dpi',
          '300',
          '-c',
          'preserve_interword_spaces=1',
        ],
        { timeoutMs },
      );
      if (res.exitCode !== 0) {
        throw new Error(res.stderr.trim() || `tesseract exited with status ${res.exitCode}`);
      }
      return res.stdout;
    },
  };
}

export interface CandidateOcrResult {
  textsByCandidateOrder: string[];
  observationsByCandidateIndex: Map<number, OcrObservation>;
  warnings: string[];
}

/**
 * Run OCR across candidate frames using pre-optimization full-resolution stills,
 * returning aligned raw texts for text-aware deduplication plus structured observations.
 */
export async function runOcrOnCandidates(options: {
  candidates: readonly CandidateFrame[];
  temporaryDir: string;
  runner: OcrRunner;
  language: string;
  timeoutMs: number;
}): Promise<CandidateOcrResult> {
  const textsByCandidateOrder: string[] = [];
  const observationsByCandidateIndex = new Map<number, OcrObservation>();
  const warnings: string[] = [];

  await fs.mkdir(options.temporaryDir, { recursive: true });
  let failureCount = 0;
  let lastFailureReason = '';

  for (let i = 0; i < options.candidates.length; i++) {
    const cand = options.candidates[i]!;
    const preppedPath = path.join(
      options.temporaryDir,
      `ocr_${String(cand.index).padStart(4, '0')}.png`,
    );

    const target = await preprocessImageForOcr(cand.file_path, preppedPath);
    try {
      const raw = await options.runner.recognizeFile(
        target,
        options.language,
        Math.min(options.timeoutMs, 45_000),
      );
      const text = normalizeOcrText(raw);
      textsByCandidateOrder.push(text);

      if (text.length >= 3) {
        const errorIndicators = detectErrorIndicators(text);
        observationsByCandidateIndex.set(cand.index, {
          frame_id: `cand_${cand.index}`,
          timestamp_sec: cand.timestamp_sec,
          timestamp_formatted: formatTimestamp(cand.timestamp_sec),
          text,
          line_count: text.split('\n').length,
          error_indicators: errorIndicators,
          observation_source: 'tesseract_ocr',
        });
      }
    } catch (err) {
      failureCount++;
      lastFailureReason = err instanceof Error ? err.message : String(err);
      textsByCandidateOrder.push('');

      // Fail fast if Tesseract language data itself is missing so we don't repeat broken invocations.
      if (/error opening data file|failed loading language/i.test(lastFailureReason)) {
        warnings.push(
          `OCR aborted: Tesseract language data for "${options.language}" is unavailable (${lastFailureReason.slice(0, 140)}).`,
        );
        while (textsByCandidateOrder.length < options.candidates.length) {
          textsByCandidateOrder.push('');
        }
        break;
      }
    } finally {
      if (target !== cand.file_path) {
        await fs.rm(target, { force: true }).catch(() => undefined);
      }
    }
  }

  if (failureCount > 0 && warnings.length === 0) {
    warnings.push(
      `OCR failed on ${failureCount} frame(s): ${lastFailureReason.slice(0, 160)}`,
    );
  }

  return {
    textsByCandidateOrder,
    observationsByCandidateIndex,
    warnings,
  };
}

/**
 * Remove consecutive duplicate OCR observations while retaining any observation
 * whose text materially changed or introduced new error indicators.
 */
export function deduplicateOcrObservations(
  observations: readonly OcrObservation[],
  similarityThreshold = 0.94,
): OcrObservation[] {
  if (observations.length === 0) return [];

  const deduped: OcrObservation[] = [];
  let prev: OcrObservation | null = null;

  for (const curr of observations) {
    if (!curr.text.trim()) continue;
    if (!prev) {
      deduped.push(curr);
      prev = curr;
      continue;
    }

    const similarity = textJaccardSimilarity(prev.text, curr.text);
    const hasNewError = curr.error_indicators.some(
      (ind) => !prev!.error_indicators.includes(ind),
    );

    if (similarity < similarityThreshold || hasNewError) {
      deduped.push(curr);
      prev = curr;
    }
  }

  return deduped;
}
