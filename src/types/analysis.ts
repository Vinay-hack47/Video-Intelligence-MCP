export type OptimizationMode = 'conservative' | 'balanced' | 'aggressive';
export type ImageFormat = 'webp' | 'jpeg';

export type FrameSelectionReason =
  | 'anchor_start'
  | 'anchor_end'
  | 'anchor_interval'
  | 'scene_change'
  | 'localized_ui_change'
  | 'transition_before'
  | 'transition_after'
  | 'ocr_text_change';

export interface VideoStreamDetails {
  index: number;
  codec_name: string;
  codec_long_name?: string;
  width: number;
  height: number;
  fps: number | null;
  pixel_format?: string;
  bit_rate?: number;
  rotation_degrees: number;
}

export interface AudioStreamDetails {
  index: number;
  codec_name: string;
  codec_long_name?: string;
  channels?: number;
  channel_layout?: string;
  sample_rate?: number;
  bit_rate?: number;
}

export interface VideoMetadata {
  file_name: string;
  file_size_bytes: number;
  container_format: string;
  duration_seconds: number;
  width: number;
  height: number;
  resolution: string;
  fps: number | null;
  video_codec: string;
  has_audio: boolean;
  audio_codec: string | null;
  rotation_degrees: number;
  bit_rate?: number;
  tags: Record<string, string>;
  streams?: {
    video: VideoStreamDetails[];
    audio: AudioStreamDetails[];
    subtitle_count: number;
  };
}

export interface SourceFingerprint {
  canonical_path: string;
  size_bytes: number;
  mtime_ms: number;
  sha256: string;
}

export interface CandidateFrame {
  index: number;
  timestamp_sec: number;
  file_path: string;
  width: number;
  height: number;
  reason: FrameSelectionReason;
  scene_score?: number;
}

export interface FrameDiffMetrics {
  dhash_distance_from_prev: number;
  global_mae: number;
  max_block_mae: number;
  changed_block_count: number;
  changed_pixel_ratio: number;
}

export interface StoredFrameRecord {
  frame_id: string;
  timestamp_sec: number;
  timestamp_formatted: string;
  file_name: string;
  format: ImageFormat;
  width: number;
  height: number;
  size_bytes: number;
  selection_reasons: FrameSelectionReason[];
  importance_score: number;
  diff_from_previous?: FrameDiffMetrics;
  scene_id?: string;
  event_id?: string;
  ocr_text?: string;
}

export interface OcrObservation {
  frame_id: string;
  timestamp_sec: number;
  timestamp_formatted: string;
  text: string;
  line_count: number;
  error_indicators: string[];
  observation_source: 'tesseract_ocr';
}

export interface TranscriptSegment {
  segment_id: string;
  start_sec: number;
  end_sec: number;
  start_formatted: string;
  end_formatted: string;
  text: string;
}

export interface TranscriptData {
  engine: 'whisper.cpp';
  model_name: string;
  language?: string;
  audio_mean_volume_db: number | null;
  segments: TranscriptSegment[];
  notes: string[];
}

export type TimelineEventType =
  | 'video_start'
  | 'video_end'
  | 'scene_transition'
  | 'localized_ui_change'
  | 'text_change'
  | 'steady_anchor'
  | 'speech_segment';

export interface TimelineEvent {
  event_id: string;
  scene_id: string;
  timestamp_sec: number;
  timestamp_formatted: string;
  end_timestamp_sec?: number;
  event_type: TimelineEventType;
  observation_source: 'cv_metric' | 'ffmpeg_scene' | 'ocr' | 'transcript' | 'temporal_anchor';
  observed_summary: string;
  inferred_context?: string;
  frame_ids: string[];
  ocr_excerpt?: string;
  transcript_segment_ids?: string[];
  metrics?: {
    scene_score?: number;
    dhash_distance?: number;
    max_block_mae?: number;
    changed_pixel_ratio?: number;
  };
}

export interface EvidenceBudget {
  maximum_frames: number;
  maximum_image_dimension: number;
  maximum_total_image_bytes: number;
  maximum_transcript_chars: number;
  maximum_timeline_events: number;
  maximum_response_bytes: number;
}

export interface BudgetReport {
  budget: EvidenceBudget;
  candidate_frames_generated: number;
  frames_after_dedup: number;
  retained_frames: number;
  dropped_for_dedup: number;
  dropped_for_budget: number;
  total_retained_image_bytes: number;
  budget_constrained: boolean;
  limitations: string[];
  estimated_vision_tiles: number;
  note: string;
}

export interface AnalyzeOptionsInput {
  video_path: string;
  optimization_mode: OptimizationMode;
  maximum_frames?: number;
  image_quality?: number;
  maximum_image_dimension?: number;
  scene_sensitivity?: number;
  image_format?: ImageFormat;
  include_audio?: boolean;
  include_ocr?: boolean;
  ocr_language?: string;
  force_refresh?: boolean;
  budget_overrides?: Partial<EvidenceBudget>;
}

export interface AnalysisSummary {
  analysis_id: string;
  cache_hit: boolean;
  created_at: string;
  optimization_mode: OptimizationMode;
  video: {
    file_name: string;
    duration_seconds: number;
    resolution: string;
    fps: number | null;
    video_codec: string;
    has_audio: boolean;
  };
  evidence_overview: {
    retained_frame_count: number;
    timeline_event_count: number;
    scene_count: number;
    ocr_observation_count: number;
    transcript_segment_count: number;
    error_indicator_count: number;
  };
  key_frames: Array<{
    frame_id: string;
    timestamp_sec: number;
    timestamp_formatted: string;
    reasons: FrameSelectionReason[];
    width: number;
    height: number;
    size_bytes: number;
  }>;
  error_highlights: Array<{
    frame_id: string;
    timestamp_sec: number;
    indicators: string[];
    excerpt: string;
  }>;
  budget_report: BudgetReport;
  capabilities_used: {
    ocr: { requested: boolean; status: 'completed' | 'skipped' | 'unavailable'; note?: string };
    audio_transcription: {
      requested: boolean;
      status: 'completed' | 'skipped' | 'silent' | 'unavailable';
      note?: string;
    };
  };
  warnings: string[];
  next_steps: string[];
}

export interface StoredAnalysisManifest {
  schema_version: number;
  analysis_id: string;
  cache_key: string;
  created_at: string;
  source: SourceFingerprint;
  params_digest: string;
  optimization_mode: OptimizationMode;
  metadata: VideoMetadata;
  frames: StoredFrameRecord[];
  ocr_observations: OcrObservation[];
  budget_report: BudgetReport;
  capabilities_used: AnalysisSummary['capabilities_used'];
  warnings: string[];
}

export interface ComparisonRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  changed_pixel_ratio: number;
}

export interface FrameComparisonResult {
  analysis_id: string;
  first_frame: {
    frame_id: string;
    timestamp_sec: number;
    timestamp_formatted: string;
    width: number;
    height: number;
  };
  second_frame: {
    frame_id: string;
    timestamp_sec: number;
    timestamp_formatted: string;
    width: number;
    height: number;
  };
  time_delta_seconds: number;
  metrics: {
    dhash_hamming_distance: number;
    mean_absolute_error: number;
    root_mean_square_error: number;
    changed_pixel_ratio: number;
    max_block_mae: number;
    changed_blocks: number;
    total_blocks: number;
    dimensions_matched: boolean;
  };
  changed_bounding_box: ComparisonRegion | null;
  observations: string[];
  limitations: string[];
  diff_image?: {
    mime_type: 'image/png';
    base64: string;
    width: number;
    height: number;
    description: string;
  };
}

export type DependencyAvailability = {
  available: boolean;
  binary_path: string | null;
  version: string | null;
  install_hint: string;
};

export interface DependencyCheckResult {
  platform: NodeJS.Platform;
  ffmpeg: DependencyAvailability;
  ffprobe: DependencyAvailability;
  tesseract: DependencyAvailability;
  whisper_cpp: DependencyAvailability & {
    model_configured: boolean;
    model_path: string | null;
  };
}
