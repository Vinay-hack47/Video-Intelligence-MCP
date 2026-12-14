import { VimError } from '../types/errors.js';
import { runProcess, type ProcessRunResult } from '../security/process-runner.js';
import { sanitizeErrorMessage } from '../security/path-validation.js';

export function formatTimestamp(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalMillis = Math.round(safe * 1000);
  const hours = Math.floor(totalMillis / 3_600_000);
  const minutes = Math.floor((totalMillis % 3_600_000) / 60_000);
  const secs = Math.floor((totalMillis % 60_000) / 1000);
  const millis = totalMillis % 1000;

  const base =
    hours > 0
      ? `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
      : `${minutes}:${String(secs).padStart(2, '0')}`;

  return millis > 0 ? `${base}.${String(millis).padStart(3, '0')}` : base;
}

export function parseRationalFps(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('/')) {
    const [numStr, denStr] = trimmed.split('/');
    const num = Number(numStr);
    const den = Number(denStr);
    if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num <= 0) {
      return null;
    }
    return Math.round((num / den) * 1000) / 1000;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 1000) / 1000 : null;
}

export function toFfmpegPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

export async function execFfprobe(
  ffprobeBin: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<ProcessRunResult> {
  const result = await runProcess(ffprobeBin, ['-v', 'error', ...args], { timeoutMs });
  if (result.exitCode !== 0) {
    const detail = sanitizeErrorMessage(result.stderr || 'ffprobe returned non-zero status');
    throw new VimError('UNSUPPORTED_MEDIA', `Failed to inspect media stream: ${detail}`, {
      hint: 'Ensure the file is a valid, non-corrupted video or audio container.',
    });
  }
  return result;
}

export async function execFfmpeg(
  ffmpegBin: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<ProcessRunResult> {
  const result = await runProcess(ffmpegBin, ['-hide_banner', '-nostdin', ...args], { timeoutMs });
  if (result.exitCode !== 0) {
    const detail = sanitizeErrorMessage(result.stderr || 'ffmpeg returned non-zero status');
    throw new VimError('PROCESSING_FAILED', `FFmpeg processing failed: ${detail}`);
  }
  return result;
}
