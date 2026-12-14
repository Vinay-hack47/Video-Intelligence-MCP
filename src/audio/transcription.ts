import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { formatTimestamp } from '../engine/ffmpeg.js';
import { runProcess } from '../security/process-runner.js';
import type { TranscriptData, TranscriptSegment } from '../types/analysis.js';
import { VimError } from '../types/errors.js';

export interface WhisperRunner {
  transcribeWav(options: {
    wavPath: string;
    outputPrefix: string;
    modelPath: string;
    threads?: number;
    language?: string;
    timeoutMs: number;
  }): Promise<string>;
}

const NON_SPEECH_MARKERS = new Set([
  '[blank_audio]',
  '[silence]',
  '(silence)',
  '[ silence ]',
  '[music]',
  '(music)',
  '[ music ]',
]);

export function isNonSpeechMarker(text: string): boolean {
  const norm = text.trim().toLowerCase();
  return norm.length === 0 || NON_SPEECH_MARKERS.has(norm);
}

interface WhisperCppJsonOutput {
  result?: {
    language?: string;
  };
  transcription?: Array<{
    offsets?: { from?: number; to?: number };
    timestamps?: { from?: string; to?: string };
    text?: string;
  }>;
  segments?: Array<{
    start?: number;
    end?: number;
    t0?: number;
    t1?: number;
    text?: string;
  }>;
}

export function parseWhisperCppJson(
  rawJson: string,
  modelPath: string,
  meanVolumeDb: number | null,
): TranscriptData {
  let parsed: WhisperCppJsonOutput;
  try {
    parsed = JSON.parse(rawJson) as WhisperCppJsonOutput;
  } catch (err) {
    throw new VimError('PROCESSING_FAILED', 'whisper.cpp produced unparseable JSON output.', {
      cause: err,
    });
  }

  const segments: TranscriptSegment[] = [];
  if (Array.isArray(parsed.transcription)) {
    for (const item of parsed.transcription) {
      const text = (item.text ?? '').trim();
      if (isNonSpeechMarker(text)) continue;
      const startSec = Math.max(0, (item.offsets?.from ?? 0) / 1000);
      const endSec = Math.max(startSec, (item.offsets?.to ?? item.offsets?.from ?? 0) / 1000);
      segments.push({
        segment_id: `seg_${String(segments.length + 1).padStart(4, '0')}`,
        start_sec: Math.round(startSec * 1000) / 1000,
        end_sec: Math.round(endSec * 1000) / 1000,
        start_formatted: formatTimestamp(startSec),
        end_formatted: formatTimestamp(endSec),
        text,
      });
    }
  } else if (Array.isArray(parsed.segments)) {
    for (const item of parsed.segments) {
      const text = (item.text ?? '').trim();
      if (isNonSpeechMarker(text)) continue;
      const startSec =
        typeof item.start === 'number'
          ? item.start
          : typeof item.t0 === 'number'
            ? item.t0 / 100
            : 0;
      const endSec =
        typeof item.end === 'number'
          ? item.end
          : typeof item.t1 === 'number'
            ? item.t1 / 100
            : startSec;
      segments.push({
        segment_id: `seg_${String(segments.length + 1).padStart(4, '0')}`,
        start_sec: Math.round(Math.max(0, startSec) * 1000) / 1000,
        end_sec: Math.round(Math.max(startSec, endSec) * 1000) / 1000,
        start_formatted: formatTimestamp(Math.max(0, startSec)),
        end_formatted: formatTimestamp(Math.max(startSec, endSec)),
        text,
      });
    }
  }

  return {
    engine: 'whisper.cpp',
    model_name: path.basename(modelPath),
    ...(parsed.result?.language ? { language: parsed.result.language } : {}),
    audio_mean_volume_db: meanVolumeDb,
    segments,
    notes:
      segments.length === 0
        ? ['whisper.cpp completed but detected no spoken words.']
        : [],
  };
}

export function createWhisperCppCliRunner(whisperBin: string): WhisperRunner {
  return {
    async transcribeWav(options): Promise<string> {
      const args = [
        '-m',
        options.modelPath,
        '-f',
        options.wavPath,
        '-oj',
        '-of',
        options.outputPrefix,
      ];
      if (options.threads !== undefined && options.threads > 0) {
        args.push('-t', String(options.threads));
      }
      if (options.language) {
        args.push('-l', options.language);
      }

      const res = await runProcess(whisperBin, args, {
        timeoutMs: Math.max(options.timeoutMs, 180_000),
      });
      if (res.exitCode !== 0) {
        throw new VimError(
          'PROCESSING_FAILED',
          `whisper.cpp exited with status ${res.exitCode}: ${res.stderr.slice(-240).trim()}`,
        );
      }

      const jsonPath = `${options.outputPrefix}.json`;
      if (!existsSync(jsonPath)) {
        throw new VimError('PROCESSING_FAILED', 'whisper.cpp did not produce a JSON transcript file.');
      }
      return fs.readFile(jsonPath, 'utf8');
    },
  };
}

export async function transcribeAudioWithWhisperCpp(options: {
  wavPath: string;
  temporaryDir: string;
  runner: WhisperRunner;
  modelPath: string;
  meanVolumeDb: number | null;
  threads?: number;
  language?: string;
  timeoutMs: number;
}): Promise<TranscriptData> {
  await fs.mkdir(options.temporaryDir, { recursive: true });
  const outputPrefix = path.join(options.temporaryDir, 'whisper_transcript');

  try {
    const rawJson = await options.runner.transcribeWav({
      wavPath: options.wavPath,
      outputPrefix,
      modelPath: options.modelPath,
      threads: options.threads,
      language: options.language,
      timeoutMs: options.timeoutMs,
    });
    return parseWhisperCppJson(rawJson, options.modelPath, options.meanVolumeDb);
  } finally {
    await fs.rm(`${outputPrefix}.json`, { force: true }).catch(() => undefined);
  }
}
