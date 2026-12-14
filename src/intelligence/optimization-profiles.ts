import type {
  AnalyzeOptionsInput,
  EvidenceBudget,
  ImageFormat,
  OptimizationMode,
} from '../types/analysis.js';
import type { DeduplicationOptions } from '../engine/deduplication.js';

export interface OptimizationProfile {
  mode: OptimizationMode;
  defaultMaxFrames: number;
  defaultImageQuality: number;
  defaultMaxDimension: number;
  defaultSceneSensitivity: number;
  defaultImageFormat: ImageFormat;
  anchorIntervalSec: number;
  minGapAnchorSec: number;
  minAnchors: number;
  maxAnchors: number;
  maxTransitionClusters: number;
  beforeOffsetSec: number;
  afterOffsetSec: number;
  dedup: Omit<DeduplicationOptions, 'ocrTextsByIndex' | 'maxGapSec'>;
  defaultBudget: EvidenceBudget;
}

const PROFILES: Record<OptimizationMode, OptimizationProfile> = {
  conservative: {
    mode: 'conservative',
    defaultMaxFrames: 36,
    defaultImageQuality: 82,
    defaultMaxDimension: 1280,
    defaultSceneSensitivity: 0.72,
    defaultImageFormat: 'webp',
    anchorIntervalSec: 4,
    minGapAnchorSec: 7,
    minAnchors: 3,
    maxAnchors: 24,
    maxTransitionClusters: 20,
    beforeOffsetSec: 0.35,
    afterOffsetSec: 0.45,
    dedup: {
      maxDHashDistance: 2,
      minGlobalMae: 3.0,
      minBlockMaeForUiChange: 5.8,
      minChangedPixelRatio: 0.0025,
      blankBrightnessThreshold: 6,
    },
    defaultBudget: {
      maximum_frames: 36,
      maximum_image_dimension: 1280,
      maximum_total_image_bytes: 4 * 1024 * 1024,
      maximum_transcript_chars: 32_000,
      maximum_timeline_events: 80,
      maximum_response_bytes: 256 * 1024,
    },
  },
  balanced: {
    mode: 'balanced',
    defaultMaxFrames: 18,
    defaultImageQuality: 74,
    defaultMaxDimension: 1024,
    defaultSceneSensitivity: 0.55,
    defaultImageFormat: 'webp',
    anchorIntervalSec: 7,
    minGapAnchorSec: 10,
    minAnchors: 2,
    maxAnchors: 14,
    maxTransitionClusters: 12,
    beforeOffsetSec: 0.3,
    afterOffsetSec: 0.4,
    dedup: {
      maxDHashDistance: 4,
      minGlobalMae: 5.0,
      minBlockMaeForUiChange: 7.5,
      minChangedPixelRatio: 0.0035,
      blankBrightnessThreshold: 6,
    },
    defaultBudget: {
      maximum_frames: 18,
      maximum_image_dimension: 1024,
      maximum_total_image_bytes: 2 * 1024 * 1024,
      maximum_transcript_chars: 18_000,
      maximum_timeline_events: 50,
      maximum_response_bytes: 160 * 1024,
    },
  },
  aggressive: {
    mode: 'aggressive',
    defaultMaxFrames: 8,
    defaultImageQuality: 60,
    defaultMaxDimension: 768,
    defaultSceneSensitivity: 0.35,
    defaultImageFormat: 'webp',
    anchorIntervalSec: 15,
    minGapAnchorSec: 16,
    minAnchors: 1,
    maxAnchors: 6,
    maxTransitionClusters: 6,
    beforeOffsetSec: 0.2,
    afterOffsetSec: 0.3,
    dedup: {
      maxDHashDistance: 6,
      minGlobalMae: 8.5,
      minBlockMaeForUiChange: 12.5,
      minChangedPixelRatio: 0.007,
      blankBrightnessThreshold: 6,
    },
    defaultBudget: {
      maximum_frames: 8,
      maximum_image_dimension: 768,
      maximum_total_image_bytes: 768 * 1024,
      maximum_transcript_chars: 8_000,
      maximum_timeline_events: 25,
      maximum_response_bytes: 96 * 1024,
    },
  },
};

export interface ResolvedAnalysisProfile {
  profile: OptimizationProfile;
  maxFrames: number;
  imageQuality: number;
  maxImageDimension: number;
  sceneSensitivity: number;
  imageFormat: ImageFormat;
  anchorCount: number;
  maxGapSec: number;
  budget: EvidenceBudget;
}

export function getOptimizationProfile(mode: OptimizationMode): OptimizationProfile {
  return PROFILES[mode];
}

export function resolveAnalysisProfile(
  options: AnalyzeOptionsInput,
  durationSeconds: number,
  maxCandidateCap: number,
): ResolvedAnalysisProfile {
  const profile = PROFILES[options.optimization_mode ?? 'balanced'];

  const maxFrames = Math.min(
    options.maximum_frames ?? options.budget_overrides?.maximum_frames ?? profile.defaultMaxFrames,
    maxCandidateCap,
  );
  const imageQuality = options.image_quality ?? profile.defaultImageQuality;
  const maxImageDimension =
    options.maximum_image_dimension ??
    options.budget_overrides?.maximum_image_dimension ??
    profile.defaultMaxDimension;
  const sceneSensitivity = options.scene_sensitivity ?? profile.defaultSceneSensitivity;
  const imageFormat = options.image_format ?? profile.defaultImageFormat;

  const estimatedAnchors =
    durationSeconds > 0
      ? Math.round(durationSeconds / profile.anchorIntervalSec)
      : profile.minAnchors;
  const anchorCount = Math.max(
    profile.minAnchors,
    Math.min(profile.maxAnchors, estimatedAnchors, Math.max(2, maxFrames)),
  );

  // Reserve at most half of maxFrames for temporal coverage anchors so long videos
  // still cover the entire timeline without starving high-value transitions.
  const maxCoverageSlots = Math.max(2, Math.floor(maxFrames * 0.5));
  const maxGapSec =
    durationSeconds > 0
      ? Math.max(profile.minGapAnchorSec, Math.round((durationSeconds / maxCoverageSlots) * 10) / 10)
      : profile.minGapAnchorSec;

  const budget: EvidenceBudget = {
    maximum_frames: maxFrames,
    maximum_image_dimension: maxImageDimension,
    maximum_total_image_bytes:
      options.budget_overrides?.maximum_total_image_bytes ??
      profile.defaultBudget.maximum_total_image_bytes,
    maximum_transcript_chars:
      options.budget_overrides?.maximum_transcript_chars ??
      profile.defaultBudget.maximum_transcript_chars,
    maximum_timeline_events:
      options.budget_overrides?.maximum_timeline_events ??
      profile.defaultBudget.maximum_timeline_events,
    maximum_response_bytes:
      options.budget_overrides?.maximum_response_bytes ??
      profile.defaultBudget.maximum_response_bytes,
  };

  return {
    profile,
    maxFrames,
    imageQuality,
    maxImageDimension,
    sceneSensitivity,
    imageFormat,
    anchorCount,
    maxGapSec,
    budget,
  };
}
