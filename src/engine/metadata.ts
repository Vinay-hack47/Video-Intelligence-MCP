import path from 'node:path';
import type { AudioStreamDetails, VideoMetadata, VideoStreamDetails } from '../types/analysis.js';
import { VimError } from '../types/errors.js';
import { execFfprobe, parseRationalFps } from './ffmpeg.js';

interface RawFfprobeStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  codec_long_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  pix_fmt?: string;
  bit_rate?: string;
  channels?: number;
  channel_layout?: string;
  sample_rate?: string;
  duration?: string;
  disposition?: {
    attached_pic?: number;
  };
  tags?: Record<string, string>;
  side_data_list?: Array<{
    rotation?: number;
  }>;
}

interface RawFfprobeOutput {
  format?: {
    format_name?: string;
    duration?: string;
    size?: string;
    bit_rate?: string;
    tags?: Record<string, string>;
  };
  streams?: RawFfprobeStream[];
}

function toFiniteNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

function parseRotation(stream: RawFfprobeStream): number {
  const sideRotation = stream.side_data_list?.find((item) => typeof item.rotation === 'number')?.rotation;
  if (typeof sideRotation === 'number' && Number.isFinite(sideRotation)) {
    return ((Math.round(sideRotation) % 360) + 360) % 360;
  }
  const tagRotation = toFiniteNumber(stream.tags?.rotate);
  if (tagRotation !== undefined) {
    return ((Math.round(tagRotation) % 360) + 360) % 360;
  }
  return 0;
}

function sanitizeTags(tags: Record<string, string> | undefined): Record<string, string> {
  if (!tags || typeof tags !== 'object') return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(tags)) {
    if (typeof value === 'string' && value.length <= 512) {
      result[key] = value;
    }
  }
  return result;
}

export async function inspectVideoMetadata(options: {
  filePath: string;
  fileSizeBytes: number;
  ffprobeBin: string;
  timeoutMs: number;
  maxDurationSec: number;
  includeStreamDetails?: boolean;
}): Promise<VideoMetadata> {
  const res = await execFfprobe(
    options.ffprobeBin,
    ['-print_format', 'json', '-show_format', '-show_streams', options.filePath],
    options.timeoutMs,
  );

  let parsed: RawFfprobeOutput;
  try {
    parsed = JSON.parse(res.stdout) as RawFfprobeOutput;
  } catch (err) {
    throw new VimError('UNSUPPORTED_MEDIA', 'ffprobe returned invalid JSON metadata.', {
      cause: err,
    });
  }

  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const rawVideoStreams = streams.filter(
    (s) => s.codec_type === 'video' && !s.disposition?.attached_pic,
  );
  const rawAudioStreams = streams.filter((s) => s.codec_type === 'audio');
  const subtitleCount = streams.filter((s) => s.codec_type === 'subtitle').length;

  if (rawVideoStreams.length === 0 && rawAudioStreams.length === 0) {
    throw new VimError(
      'UNSUPPORTED_MEDIA',
      'No decodable video or audio stream found in the provided file.',
    );
  }

  const primaryVideo = rawVideoStreams[0];
  const primaryAudio = rawAudioStreams[0];

  const durationRaw =
    toFiniteNumber(parsed.format?.duration) ??
    toFiniteNumber(primaryVideo?.duration) ??
    toFiniteNumber(primaryAudio?.duration) ??
    0;

  if (durationRaw > options.maxDurationSec) {
    throw new VimError(
      'INVALID_INPUT',
      `Media duration (${durationRaw.toFixed(1)}s) exceeds maximum allowed duration of ${options.maxDurationSec}s.`,
      {
        hint: 'Increase VIDEO_INTELLIGENCE_MAX_DURATION_SEC if analyzing longer videos is intentional.',
      },
    );
  }

  const width = primaryVideo?.width ?? 0;
  const height = primaryVideo?.height ?? 0;
  const fps = primaryVideo
    ? (parseRationalFps(primaryVideo.avg_frame_rate) ?? parseRationalFps(primaryVideo.r_frame_rate))
    : null;

  const videoDetails: VideoStreamDetails[] = rawVideoStreams.map((s, idx) => ({
    index: s.index ?? idx,
    codec_name: s.codec_name ?? 'unknown',
    ...(s.codec_long_name ? { codec_long_name: s.codec_long_name } : {}),
    width: s.width ?? 0,
    height: s.height ?? 0,
    fps: parseRationalFps(s.avg_frame_rate) ?? parseRationalFps(s.r_frame_rate),
    ...(s.pix_fmt ? { pixel_format: s.pix_fmt } : {}),
    ...(toFiniteNumber(s.bit_rate) !== undefined ? { bit_rate: toFiniteNumber(s.bit_rate) } : {}),
    rotation_degrees: parseRotation(s),
  }));

  const audioDetails: AudioStreamDetails[] = rawAudioStreams.map((s, idx) => ({
    index: s.index ?? idx,
    codec_name: s.codec_name ?? 'unknown',
    ...(s.codec_long_name ? { codec_long_name: s.codec_long_name } : {}),
    ...(typeof s.channels === 'number' ? { channels: s.channels } : {}),
    ...(s.channel_layout ? { channel_layout: s.channel_layout } : {}),
    ...(toFiniteNumber(s.sample_rate) !== undefined
      ? { sample_rate: toFiniteNumber(s.sample_rate) }
      : {}),
    ...(toFiniteNumber(s.bit_rate) !== undefined ? { bit_rate: toFiniteNumber(s.bit_rate) } : {}),
  }));

  const bitRate = toFiniteNumber(parsed.format?.bit_rate);

  return {
    file_name: path.basename(options.filePath),
    file_size_bytes: options.fileSizeBytes,
    container_format: parsed.format?.format_name ?? 'unknown',
    duration_seconds: Math.round(durationRaw * 1000) / 1000,
    width,
    height,
    resolution: `${width}x${height}`,
    fps,
    video_codec: primaryVideo?.codec_name ?? 'none',
    has_audio: rawAudioStreams.length > 0,
    audio_codec: primaryAudio?.codec_name ?? null,
    rotation_degrees: primaryVideo ? parseRotation(primaryVideo) : 0,
    ...(bitRate !== undefined ? { bit_rate: bitRate } : {}),
    tags: sanitizeTags(parsed.format?.tags),
    ...(options.includeStreamDetails
      ? {
          streams: {
            video: videoDetails,
            audio: audioDetails,
            subtitle_count: subtitleCount,
          },
        }
      : {}),
  };
}
