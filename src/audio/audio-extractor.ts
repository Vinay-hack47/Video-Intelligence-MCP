import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { execFfmpeg } from './../engine/ffmpeg.js';

export const SILENCE_MEAN_VOLUME_DB = -55;

export function parseMeanVolumeDb(stderr: string): number | null {
  const match = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  if (!match?.[1]) return null;
  const val = Number(match[1]);
  return Number.isFinite(val) ? val : null;
}

/**
 * Extract 16kHz mono PCM WAV into temporaryDir for local speech transcription.
 */
export async function extractAudioWav(options: {
  filePath: string;
  temporaryDir: string;
  ffmpegBin: string;
  timeoutMs: number;
}): Promise<string | null> {
  await fs.mkdir(options.temporaryDir, { recursive: true });
  const wavPath = path.join(options.temporaryDir, 'audio_16k.wav');

  try {
    await execFfmpeg(
      options.ffmpegBin,
      [
        '-i',
        options.filePath,
        '-vn',
        '-acodec',
        'pcm_s16le',
        '-ar',
        '16000',
        '-ac',
        '1',
        '-y',
        wavPath,
      ],
      options.timeoutMs,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/does not contain any stream|no audio/i.test(msg)) {
      return null;
    }
    throw err;
  }

  if (!existsSync(wavPath)) return null;
  const stat = await fs.stat(wavPath);
  if (stat.size <= 44) {
    // WAV header-only / zero samples.
    return null;
  }
  return wavPath;
}

/**
 * Probe mean audio level (dBFS) across up to the first 120 seconds.
 */
export async function detectMeanVolumeDb(options: {
  wavPath: string;
  ffmpegBin: string;
  timeoutMs: number;
}): Promise<number | null> {
  try {
    const res = await execFfmpeg(
      options.ffmpegBin,
      ['-t', '120', '-i', options.wavPath, '-af', 'volumedetect', '-f', 'null', '-'],
      Math.min(options.timeoutMs, 30_000),
    );
    return parseMeanVolumeDb(res.stderr);
  } catch {
    return null;
  }
}
