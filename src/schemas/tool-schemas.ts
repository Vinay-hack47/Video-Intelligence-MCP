import { z } from 'zod';

const VIDEO_PATH_SCHEMA = z
  .string()
  .min(1, 'video_path is required.')
  .describe('Local filesystem path to a video file inside an allowed directory.');

const ANALYSIS_ID_SCHEMA = z
  .string()
  .regex(/^vim_[a-f0-9]{16}$/, 'analysis_id must match vim_<16 hex chars>.')
  .describe('Unique analysis identifier returned by analyze_video.');

const FRAME_ID_SCHEMA = z
  .string()
  .regex(/^frame_\d{4}$/, 'frame_id must match frame_XXXX.')
  .describe('Stable frame identifier such as "frame_0001".');

export const INSPECT_VIDEO_SHAPE = {
  video_path: VIDEO_PATH_SCHEMA,
  include_stream_details: z
    .boolean()
    .optional()
    .describe('Include detailed per-stream video, audio, and subtitle metadata (default: false).'),
};

export const ANALYZE_VIDEO_SHAPE = {
  video_path: VIDEO_PATH_SCHEMA,
  optimization_mode: z
    .enum(['conservative', 'balanced', 'aggressive'])
    .default('balanced')
    .describe(
      'Token/evidence tradeoff profile: "balanced" (default), "conservative" (higher recall/detail), or "aggressive" (minimal frame count/size).',
    ),
  maximum_frames: z
    .number()
    .int()
    .min(1)
    .max(120)
    .optional()
    .describe('Upper limit on retained frames after adaptive selection and deduplication.'),
  image_quality: z
    .number()
    .int()
    .min(20)
    .max(95)
    .optional()
    .describe('Encoded image quality (20-95). Defaults to profile setting.'),
  maximum_image_dimension: z
    .number()
    .int()
    .min(240)
    .max(2560)
    .optional()
    .describe('Maximum width or height in pixels (preserves aspect ratio, never upscales).'),
  scene_sensitivity: z
    .number()
    .min(0.05)
    .max(0.95)
    .optional()
    .describe('Visual transition sensitivity from 0.05 (cuts only) to 0.95 (very sensitive to subtle UI updates).'),
  image_format: z
    .enum(['webp', 'jpeg'])
    .optional()
    .describe('Output image format for stored evidence frames (default: "webp").'),
  include_audio: z
    .boolean()
    .default(false)
    .describe('Extract audio and run optional local whisper.cpp speech transcription (default: false).'),
  include_ocr: z
    .boolean()
    .default(false)
    .describe('Extract visible screen text via optional local Tesseract OCR on full-res frames (default: false).'),
  ocr_language: z
    .string()
    .min(2)
    .max(64)
    .optional()
    .describe('Tesseract language code(s) when include_ocr is true, e.g. "eng" or "eng+deu".'),
  force_refresh: z
    .boolean()
    .optional()
    .describe('Bypass cached analysis and recompute from source video.'),
};

export const GET_VIDEO_TIMELINE_SHAPE = {
  analysis_id: ANALYSIS_ID_SCHEMA,
  start_time: z.number().min(0).optional().describe('Filter events starting at or after this timestamp (seconds).'),
  end_time: z.number().min(0).optional().describe('Filter events at or before this timestamp (seconds).'),
  event_types: z
    .array(
      z.enum([
        'video_start',
        'video_end',
        'scene_transition',
        'localized_ui_change',
        'text_change',
        'steady_anchor',
        'speech_segment',
      ]),
    )
    .optional()
    .describe('Optional filter for specific timeline event types.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(50)
    .describe('Maximum timeline events to return per page (default: 50).'),
  offset: z.number().int().min(0).default(0).describe('Pagination offset (default: 0).'),
};

export const GET_VIDEO_FRAMES_SHAPE = {
  analysis_id: ANALYSIS_ID_SCHEMA,
  frame_ids: z
    .array(FRAME_ID_SCHEMA)
    .min(1)
    .max(12)
    .optional()
    .describe('Specific frame_ids to retrieve (recommended for token efficiency).'),
  start_time: z.number().min(0).optional().describe('Retrieve frames at or after this timestamp (seconds).'),
  end_time: z.number().min(0).optional().describe('Retrieve frames at or before this timestamp (seconds).'),
  image_dimension: z
    .number()
    .int()
    .min(240)
    .max(2560)
    .optional()
    .describe('Optional max width/height override for returned images.'),
  image_quality: z
    .number()
    .int()
    .min(20)
    .max(95)
    .optional()
    .describe('Optional image quality override (20-95).'),
  format: z
    .enum(['webp', 'jpeg'])
    .optional()
    .describe('Optional encoding override for returned images.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(12)
    .default(6)
    .describe('Maximum number of frames to return in one call (default: 6, max: 12).'),
  offset: z.number().int().min(0).default(0).describe('Pagination offset (default: 0).'),
};

export const COMPARE_VIDEO_FRAMES_SHAPE = {
  analysis_id: ANALYSIS_ID_SCHEMA,
  first_frame_id: FRAME_ID_SCHEMA.describe('Baseline frame_id for comparison.'),
  second_frame_id: FRAME_ID_SCHEMA.describe('Target frame_id to compare against first_frame_id.'),
  include_diff_image: z
    .boolean()
    .default(true)
    .describe('Include a highlighted visual difference PNG overlay when differences are found (default: true).'),
};

export const GET_VIDEO_TRANSCRIPT_SHAPE = {
  analysis_id: ANALYSIS_ID_SCHEMA,
  start_time: z.number().min(0).optional().describe('Filter segments ending at or after this timestamp (seconds).'),
  end_time: z.number().min(0).optional().describe('Filter segments starting at or before this timestamp (seconds).'),
  search_text: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Case-insensitive substring filter over transcript segment text.'),
  max_chars: z
    .number()
    .int()
    .min(200)
    .max(64_000)
    .default(18_000)
    .describe('Maximum transcript characters returned in one response (default: 18000).'),
};

export const InspectVideoInputSchema = z.object(INSPECT_VIDEO_SHAPE);
export const AnalyzeVideoInputSchema = z.object(ANALYZE_VIDEO_SHAPE);
export const GetVideoTimelineInputSchema = z.object(GET_VIDEO_TIMELINE_SHAPE).refine(
  (v) => v.end_time === undefined || v.start_time === undefined || v.end_time >= v.start_time,
  { message: 'end_time must be greater than or equal to start_time', path: ['end_time'] },
);
export const GetVideoFramesInputSchema = z.object(GET_VIDEO_FRAMES_SHAPE).refine(
  (v) => v.end_time === undefined || v.start_time === undefined || v.end_time >= v.start_time,
  { message: 'end_time must be greater than or equal to start_time', path: ['end_time'] },
);
export const CompareVideoFramesInputSchema = z.object(COMPARE_VIDEO_FRAMES_SHAPE);
export const GetVideoTranscriptInputSchema = z.object(GET_VIDEO_TRANSCRIPT_SHAPE).refine(
  (v) => v.end_time === undefined || v.start_time === undefined || v.end_time >= v.start_time,
  { message: 'end_time must be greater than or equal to start_time', path: ['end_time'] },
);
