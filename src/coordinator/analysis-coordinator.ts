import path from 'node:path';
import {
  detectMeanVolumeDb,
  extractAudioWav,
  SILENCE_MEAN_VOLUME_DB,
} from '../audio/audio-extractor.js';
import {
  createWhisperCppCliRunner,
  transcribeAudioWithWhisperCpp,
  type WhisperRunner,
} from '../audio/transcription.js';
import {
  checkDependencies,
  getInstallHint,
} from '../config/dependencies.js';
import type { RuntimeConfig } from '../config/runtime-config.js';
import { deduplicateCandidates } from '../engine/deduplication.js';
import { formatTimestamp } from '../engine/ffmpeg.js';
import { buildCandidatePlan, extractCandidateFrames } from '../engine/frame-extraction.js';
import { inspectVideoMetadata } from '../engine/metadata.js';
import { detectSceneTransitions } from '../engine/scene-detection.js';
import { applyEvidenceBudget } from '../intelligence/evidence-budget.js';
import { buildTimeline, scoreCandidates } from '../intelligence/event-selection.js';
import {
  compareTwoFrameFiles,
  encodeFrameBufferForResponse,
} from '../intelligence/image-optimization.js';
import { resolveAnalysisProfile } from '../intelligence/optimization-profiles.js';
import {
  createTesseractCliRunner,
  deduplicateOcrObservations,
  runOcrOnCandidates,
  type OcrRunner,
} from '../ocr/text-extraction.js';
import { validateVideoPath } from '../security/path-validation.js';
import {
  AnalysisStore,
  buildCacheKey,
  computeFileSha256,
  STORE_SCHEMA_VERSION,
} from '../storage/analysis-store.js';
import type {
  AnalysisSummary,
  AnalyzeOptionsInput,
  DependencyCheckResult,
  FrameComparisonResult,
  ImageFormat,
  OcrObservation,
  SourceFingerprint,
  StoredAnalysisManifest,
  StoredFrameRecord,
  TimelineEvent,
  TimelineEventType,
  TranscriptData,
  TranscriptSegment,
  VideoMetadata,
} from '../types/analysis.js';
import { VimError } from '../types/errors.js';

export interface CoordinatorDependencies {
  config: RuntimeConfig;
  store?: AnalysisStore;
  checkDeps?: (config: RuntimeConfig) => Promise<DependencyCheckResult>;
  ocrRunnerFactory?: (binPath: string) => OcrRunner;
  whisperRunnerFactory?: (binPath: string) => WhisperRunner;
}

export interface RetrievedFrameItem {
  frame_id: string;
  timestamp_sec: number;
  timestamp_formatted: string;
  width: number;
  height: number;
  size_bytes: number;
  mime_type: string;
  base64: string;
  selection_reasons: StoredFrameRecord['selection_reasons'];
  ocr_text?: string;
}

export interface GetFramesResponse {
  analysis_id: string;
  total_retained_frames: number;
  matched_count: number;
  returned_count: number;
  offset: number;
  limit: number;
  has_more: boolean;
  frames: RetrievedFrameItem[];
  notes: string[];
}

export interface GetTimelineResponse {
  analysis_id: string;
  video_file_name: string;
  duration_seconds: number;
  total_events: number;
  returned_events: number;
  offset: number;
  limit: number;
  has_more: boolean;
  observation_distinction: string;
  events: TimelineEvent[];
}

export interface GetTranscriptResponse {
  analysis_id: string;
  engine: string;
  model_name: string;
  language?: string;
  audio_mean_volume_db: number | null;
  total_segments: number;
  matched_segments: number;
  truncated_by_char_budget: boolean;
  segments: TranscriptSegment[];
  notes: string[];
}

export class AnalysisCoordinator {
  readonly config: RuntimeConfig;
  readonly store: AnalysisStore;
  private readonly depsChecker: (config: RuntimeConfig) => Promise<DependencyCheckResult>;
  private readonly ocrFactory: (binPath: string) => OcrRunner;
  private readonly whisperFactory: (binPath: string) => WhisperRunner;

  constructor(deps: CoordinatorDependencies) {
    this.config = deps.config;
    this.store =
      deps.store ??
      new AnalysisStore({
        dataDir: deps.config.dataDir,
        retentionHours: deps.config.retentionHours,
        maxStorageMb: deps.config.maxStorageMb,
      });
    this.depsChecker = deps.checkDeps ?? checkDependencies;
    this.ocrFactory = deps.ocrRunnerFactory ?? createTesseractCliRunner;
    this.whisperFactory = deps.whisperRunnerFactory ?? createWhisperCppCliRunner;
  }

  async checkHealth(): Promise<DependencyCheckResult> {
    return this.depsChecker(this.config);
  }

  async inspectVideo(input: {
    video_path: string;
    include_stream_details?: boolean;
  }): Promise<VideoMetadata> {
    const validated = await validateVideoPath(input.video_path, {
      allowedDirs: this.config.allowedDirs,
      usingDefaultAllowedDir: this.config.usingDefaultAllowedDir,
      maxFileSizeMb: this.config.maxFileSizeMb,
    });

    const deps = await this.depsChecker(this.config);
    if (!deps.ffprobe.available || !deps.ffprobe.binary_path) {
      throw new VimError(
        'DEPENDENCY_MISSING',
        'ffprobe is required to inspect video metadata.',
        { hint: deps.ffprobe.install_hint },
      );
    }

    return inspectVideoMetadata({
      filePath: validated.canonicalPath,
      fileSizeBytes: validated.sizeBytes,
      ffprobeBin: deps.ffprobe.binary_path,
      timeoutMs: Math.min(this.config.processTimeoutMs, 30_000),
      maxDurationSec: this.config.maxDurationSec,
      includeStreamDetails: input.include_stream_details ?? false,
    });
  }

  async analyzeVideo(input: AnalyzeOptionsInput): Promise<AnalysisSummary> {
    const validated = await validateVideoPath(input.video_path, {
      allowedDirs: this.config.allowedDirs,
      usingDefaultAllowedDir: this.config.usingDefaultAllowedDir,
      maxFileSizeMb: this.config.maxFileSizeMb,
    });

    const deps = await this.depsChecker(this.config);
    if (!deps.ffmpeg.available || !deps.ffmpeg.binary_path) {
      throw new VimError('DEPENDENCY_MISSING', 'ffmpeg is required to analyze videos.', {
        hint: deps.ffmpeg.install_hint,
      });
    }
    if (!deps.ffprobe.available || !deps.ffprobe.binary_path) {
      throw new VimError('DEPENDENCY_MISSING', 'ffprobe is required to inspect videos.', {
        hint: deps.ffprobe.install_hint,
      });
    }

    const sha256 = await computeFileSha256(validated.canonicalPath);
    const fingerprint: SourceFingerprint = {
      canonical_path: validated.canonicalPath,
      size_bytes: validated.sizeBytes,
      mtime_ms: validated.mtimeMs,
      sha256,
    };

    const metadata = await inspectVideoMetadata({
      filePath: validated.canonicalPath,
      fileSizeBytes: validated.sizeBytes,
      ffprobeBin: deps.ffprobe.binary_path,
      timeoutMs: Math.min(this.config.processTimeoutMs, 30_000),
      maxDurationSec: this.config.maxDurationSec,
      includeStreamDetails: true,
    });

    const resolved = resolveAnalysisProfile(
      input,
      metadata.duration_seconds,
      this.config.maxCandidateFrames,
    );

    const includeAudio = input.include_audio ?? false;
    const includeOcr = input.include_ocr ?? false;
    const ocrLanguage = input.ocr_language ?? 'eng';

    const cacheParams = {
      optimization_mode: resolved.profile.mode,
      maximum_frames: resolved.maxFrames,
      image_quality: resolved.imageQuality,
      maximum_image_dimension: resolved.maxImageDimension,
      scene_sensitivity: resolved.sceneSensitivity,
      image_format: resolved.imageFormat,
      include_audio: includeAudio,
      include_ocr: includeOcr,
      ocr_language: includeOcr ? ocrLanguage : undefined,
      ocr_available: includeOcr ? deps.tesseract.available : undefined,
      whisper_available: includeAudio
        ? deps.whisper_cpp.available && deps.whisper_cpp.model_configured
        : undefined,
      budget: resolved.budget,
    };

    const { cacheKey, analysisId, paramsDigest } = buildCacheKey(fingerprint, cacheParams);

    if (!input.force_refresh) {
      const cached = await this.store.findValidCache(cacheKey, fingerprint);
      if (cached) {
        return this.toSummary(cached.manifest, cached.timeline, cached.transcript, true);
      }
    }

    const { framesDir, temporaryDir } = await this.store.prepareAnalysisWorkspace(analysisId);
    const warnings: string[] = [];

    const capabilitiesUsed: AnalysisSummary['capabilities_used'] = {
      ocr: { requested: includeOcr, status: includeOcr ? 'skipped' : 'skipped' },
      audio_transcription: {
        requested: includeAudio,
        status: includeAudio ? 'skipped' : 'skipped',
      },
    };

    let retainedFrames: StoredFrameRecord[] = [];
    let ocrObservations: OcrObservation[] = [];
    let transcriptData: TranscriptData | null = null;
    let budgetReport = (
      await applyEvidenceBudget({
        scoredCandidates: [],
        candidateCountGenerated: 0,
        framesDir,
        imageQuality: resolved.imageQuality,
        imageFormat: resolved.imageFormat,
        budget: resolved.budget,
      })
    ).budgetReport;

    try {
      const hasVideoStream = metadata.video_codec !== 'none' && metadata.width > 0 && metadata.height > 0;

      if (!hasVideoStream) {
        warnings.push('Input has no decodable video stream; visual frame analysis was skipped.');
        if (includeOcr) {
          capabilitiesUsed.ocr = {
            requested: true,
            status: 'skipped',
            note: 'No video stream available for OCR.',
          };
        }
      } else {
        // Stage 1: Scene/UI transition probing + candidate plan
        const transitions = await detectSceneTransitions({
          filePath: validated.canonicalPath,
          durationSeconds: metadata.duration_seconds,
          ffmpegBin: deps.ffmpeg.binary_path,
          timeoutMs: this.config.processTimeoutMs,
          sceneSensitivity: resolved.sceneSensitivity,
          config: this.config,
        });

        const maxCandidates = Math.min(
          this.config.maxCandidateFrames,
          Math.max(resolved.maxFrames * 3, 24),
        );

        const plan = buildCandidatePlan({
          durationSeconds: metadata.duration_seconds,
          transitions,
          anchorCount: resolved.anchorCount,
          maxTransitionClusters: resolved.profile.maxTransitionClusters,
          beforeOffsetSec: resolved.profile.beforeOffsetSec,
          afterOffsetSec: resolved.profile.afterOffsetSec,
          maxCandidates,
        });

        const candidates = await extractCandidateFrames({
          filePath: validated.canonicalPath,
          metadata,
          plan,
          temporaryDir,
          ffmpegBin: deps.ffmpeg.binary_path,
          timeoutMs: this.config.processTimeoutMs,
        });

        if (candidates.length === 0) {
          warnings.push('No decodable video frames could be extracted from the stream.');
        }

        // Optional OCR runs on pre-optimized full-resolution candidates
        let candidateOcrTexts: string[] | undefined;
        let ocrMap = new Map<number, OcrObservation>();
        if (includeOcr && candidates.length > 0) {
          if (!deps.tesseract.available || !deps.tesseract.binary_path) {
            capabilitiesUsed.ocr = {
              requested: true,
              status: 'unavailable',
              note: `Tesseract binary not found. ${deps.tesseract.install_hint}`,
            };
            warnings.push(`OCR skipped: tesseract is unavailable. ${deps.tesseract.install_hint}`);
          } else {
            const ocrRes = await runOcrOnCandidates({
              candidates,
              temporaryDir,
              runner: this.ocrFactory(deps.tesseract.binary_path),
              language: ocrLanguage,
              timeoutMs: this.config.processTimeoutMs,
            });
            candidateOcrTexts = ocrRes.textsByCandidateOrder;
            ocrMap = ocrRes.observationsByCandidateIndex;
            warnings.push(...ocrRes.warnings);
            capabilitiesUsed.ocr = {
              requested: true,
              status: 'completed',
              note: `Processed ${candidates.length} candidate frame(s) with Tesseract (${ocrLanguage}).`,
            };
          }
        }

        // Stage 2: Multi-signal deduplication (dHash + 16x12 block diff + temporal gap coverage + OCR text changes)
        const dedupRes = await deduplicateCandidates(candidates, {
          ...resolved.profile.dedup,
          maxGapSec: resolved.maxGapSec,
          ocrTextsByIndex: candidateOcrTexts,
        });

        if (dedupRes.blankRemovedCount > 0) {
          warnings.push(
            `Filtered ${dedupRes.blankRemovedCount} near-black/blank candidate frame(s).`,
          );
        }

        // Stage 3: Score events and reinforce before/after interaction context
        const scored = scoreCandidates(dedupRes.kept, ocrMap);

        // Stage 4 & 5: Optimize images and apply EvidenceBudget
        const budgeted = await applyEvidenceBudget({
          scoredCandidates: scored,
          candidateCountGenerated: candidates.length,
          framesDir,
          imageQuality: resolved.imageQuality,
          imageFormat: resolved.imageFormat,
          budget: resolved.budget,
        });

        retainedFrames = budgeted.retainedFrames;
        budgetReport = budgeted.budgetReport;

        const retainedOcrRaw: OcrObservation[] = [];
        for (const item of scored) {
          if (!item.ocrObservation) continue;
          const matchingRetained = retainedFrames.find(
            (f) => f.timestamp_sec === item.entry.candidate.timestamp_sec,
          );
          if (matchingRetained) {
            retainedOcrRaw.push({
              ...item.ocrObservation,
              frame_id: matchingRetained.frame_id,
            });
          }
        }
        ocrObservations = deduplicateOcrObservations(retainedOcrRaw);
      }

      // Audio extraction + optional local whisper.cpp transcription
      if (includeAudio) {
        if (!metadata.has_audio) {
          capabilitiesUsed.audio_transcription = {
            requested: true,
            status: 'skipped',
            note: 'Media file contains no audio stream.',
          };
          warnings.push('Audio transcription skipped: no audio stream in file.');
        } else if (!deps.whisper_cpp.available || !deps.whisper_cpp.binary_path || !deps.whisper_cpp.model_configured || !deps.whisper_cpp.model_path) {
          const reason = !deps.whisper_cpp.available
            ? `whisper.cpp binary not found. ${getInstallHint('whisper_cpp')}`
            : 'VIDEO_INTELLIGENCE_WHISPER_MODEL is not configured or file does not exist.';
          capabilitiesUsed.audio_transcription = {
            requested: true,
            status: 'unavailable',
            note: reason,
          };
          warnings.push(`Audio transcription unavailable: ${reason}`);
        } else {
          const wavPath = await extractAudioWav({
            filePath: validated.canonicalPath,
            temporaryDir,
            ffmpegBin: deps.ffmpeg.binary_path,
            timeoutMs: this.config.processTimeoutMs,
          });

          if (!wavPath) {
            capabilitiesUsed.audio_transcription = {
              requested: true,
              status: 'skipped',
              note: 'Audio stream could not be decoded into samples.',
            };
          } else {
            const meanDb = await detectMeanVolumeDb({
              wavPath,
              ffmpegBin: deps.ffmpeg.binary_path,
              timeoutMs: this.config.processTimeoutMs,
            });

            if (meanDb !== null && meanDb <= SILENCE_MEAN_VOLUME_DB) {
              capabilitiesUsed.audio_transcription = {
                requested: true,
                status: 'silent',
                note: `Audio track is silent (mean volume ${meanDb} dB <= ${SILENCE_MEAN_VOLUME_DB} dB); transcription skipped.`,
              };
              transcriptData = {
                engine: 'whisper.cpp',
                model_name: path.basename(deps.whisper_cpp.model_path),
                audio_mean_volume_db: meanDb,
                segments: [],
                notes: [
                  `Audio track measured silent (${meanDb} dB mean volume); no speech to transcribe.`,
                ],
              };
            } else {
              transcriptData = await transcribeAudioWithWhisperCpp({
                wavPath,
                temporaryDir,
                runner: this.whisperFactory(deps.whisper_cpp.binary_path),
                modelPath: deps.whisper_cpp.model_path,
                meanVolumeDb: meanDb,
                threads: this.config.whisperThreads,
                timeoutMs: this.config.processTimeoutMs,
              });
              capabilitiesUsed.audio_transcription = {
                requested: true,
                status: 'completed',
                note: `Transcribed ${transcriptData.segments.length} segment(s) with ${transcriptData.model_name}.`,
              };
            }
          }
        }
      }

      // Stage 6: Build chronological timeline linking frames, OCR, and speech
      const timelineResult = buildTimeline({
        frames: retainedFrames,
        ocrObservations,
        transcriptSegments: transcriptData?.segments ?? [],
        maxTimelineEvents: resolved.budget.maximum_timeline_events,
      });

      if (timelineResult.truncatedByBudget) {
        budgetReport.budget_constrained = true;
        budgetReport.limitations.push(
          `Timeline event budget (${resolved.budget.maximum_timeline_events}) truncated standalone speech/low-priority timeline entries.`,
        );
      }

      const manifest: StoredAnalysisManifest = {
        schema_version: STORE_SCHEMA_VERSION,
        analysis_id: analysisId,
        cache_key: cacheKey,
        created_at: new Date().toISOString(),
        source: fingerprint,
        params_digest: paramsDigest,
        optimization_mode: resolved.profile.mode,
        metadata,
        frames: retainedFrames,
        ocr_observations: ocrObservations,
        budget_report: budgetReport,
        capabilities_used: capabilitiesUsed,
        warnings,
      };

      await this.store.saveAnalysis({
        manifest,
        metadata,
        timeline: timelineResult.events,
        transcript: transcriptData,
      });

      return this.toSummary(manifest, timelineResult.events, transcriptData, false);
    } finally {
      await this.store.cleanTemporaryDir(analysisId);
    }
  }

  async getVideoTimeline(input: {
    analysis_id: string;
    start_time?: number;
    end_time?: number;
    event_types?: TimelineEventType[];
    limit?: number;
    offset?: number;
  }): Promise<GetTimelineResponse> {
    const manifest = await this.store.loadManifest(input.analysis_id);
    const timeline = await this.store.loadTimeline(input.analysis_id);

    let filtered = timeline;
    if (input.start_time !== undefined) {
      filtered = filtered.filter((e) => e.timestamp_sec >= input.start_time!);
    }
    if (input.end_time !== undefined) {
      filtered = filtered.filter((e) => e.timestamp_sec <= input.end_time!);
    }
    if (input.event_types && input.event_types.length > 0) {
      const allowed = new Set(input.event_types);
      filtered = filtered.filter((e) => allowed.has(e.event_type));
    }

    const offset = input.offset ?? 0;
    const limit = input.limit ?? 50;
    const page = filtered.slice(offset, offset + limit);

    return {
      analysis_id: manifest.analysis_id,
      video_file_name: manifest.metadata.file_name,
      duration_seconds: manifest.metadata.duration_seconds,
      total_events: filtered.length,
      returned_events: page.length,
      offset,
      limit,
      has_more: offset + page.length < filtered.length,
      observation_distinction:
        'observed_summary states measured FFmpeg/CV/OCR/transcript data; inferred_context (when present) is an unverified structural hint requiring visual inspection.',
      events: page,
    };
  }

  async getVideoFrames(input: {
    analysis_id: string;
    frame_ids?: string[];
    start_time?: number;
    end_time?: number;
    max_dimension?: number;
    image_quality?: number;
    format?: ImageFormat;
    limit?: number;
    offset?: number;
  }): Promise<GetFramesResponse> {
    const manifest = await this.store.loadManifest(input.analysis_id);
    const framesDir = this.store.getFramesDir(manifest.analysis_id);

    let selected: StoredFrameRecord[];
    const notes: string[] = [];

    if (input.frame_ids && input.frame_ids.length > 0) {
      const byId = new Map(manifest.frames.map((f) => [f.frame_id, f]));
      selected = [];
      for (const id of input.frame_ids) {
        const found = byId.get(id);
        if (!found) {
          throw new VimError('FRAME_NOT_FOUND', `Frame ID "${id}" does not exist in ${input.analysis_id}.`, {
            details: { available_frame_ids: manifest.frames.map((f) => f.frame_id) },
          });
        }
        selected.push(found);
      }
    } else {
      selected = manifest.frames;
      if (input.start_time !== undefined) {
        selected = selected.filter((f) => f.timestamp_sec >= input.start_time!);
      }
      if (input.end_time !== undefined) {
        selected = selected.filter((f) => f.timestamp_sec <= input.end_time!);
      }
    }

    const offset = input.offset ?? 0;
    const limit = input.limit ?? 6;
    const page = selected.slice(offset, offset + limit);

    if (offset + page.length < selected.length) {
      notes.push(
        `Returned ${page.length} of ${selected.length} matched frames (offset=${offset}, limit=${limit}). Request next page with offset=${offset + page.length}.`,
      );
    }

    const items: RetrievedFrameItem[] = [];
    for (const frame of page) {
      const framePath = path.join(framesDir, frame.file_name);
      const encoded = await encodeFrameBufferForResponse({
        inputPath: framePath,
        maxDimension: input.max_dimension,
        quality: input.image_quality,
        format: input.format,
      });

      items.push({
        frame_id: frame.frame_id,
        timestamp_sec: frame.timestamp_sec,
        timestamp_formatted: frame.timestamp_formatted,
        width: encoded.width,
        height: encoded.height,
        size_bytes: encoded.buffer.length,
        mime_type: encoded.mimeType,
        base64: encoded.buffer.toString('base64'),
        selection_reasons: frame.selection_reasons,
        ...(frame.ocr_text ? { ocr_text: frame.ocr_text } : {}),
      });
    }

    return {
      analysis_id: manifest.analysis_id,
      total_retained_frames: manifest.frames.length,
      matched_count: selected.length,
      returned_count: items.length,
      offset,
      limit,
      has_more: offset + items.length < selected.length,
      frames: items,
      notes,
    };
  }

  async compareVideoFrames(input: {
    analysis_id: string;
    first_frame_id: string;
    second_frame_id: string;
    include_diff_image?: boolean;
  }): Promise<FrameComparisonResult> {
    const manifest = await this.store.loadManifest(input.analysis_id);
    const framesDir = this.store.getFramesDir(manifest.analysis_id);

    const first = manifest.frames.find((f) => f.frame_id === input.first_frame_id);
    if (!first) {
      throw new VimError(
        'FRAME_NOT_FOUND',
        `First frame_id "${input.first_frame_id}" not found in ${input.analysis_id}.`,
        { details: { available_frame_ids: manifest.frames.map((f) => f.frame_id) } },
      );
    }

    const second = manifest.frames.find((f) => f.frame_id === input.second_frame_id);
    if (!second) {
      throw new VimError(
        'FRAME_NOT_FOUND',
        `Second frame_id "${input.second_frame_id}" not found in ${input.analysis_id}.`,
        { details: { available_frame_ids: manifest.frames.map((f) => f.frame_id) } },
      );
    }

    return compareTwoFrameFiles({
      analysisId: manifest.analysis_id,
      first: {
        frame_id: first.frame_id,
        timestamp_sec: first.timestamp_sec,
        timestamp_formatted: first.timestamp_formatted,
        file_path: path.join(framesDir, first.file_name),
        width: first.width,
        height: first.height,
      },
      second: {
        frame_id: second.frame_id,
        timestamp_sec: second.timestamp_sec,
        timestamp_formatted: second.timestamp_formatted,
        file_path: path.join(framesDir, second.file_name),
        width: second.width,
        height: second.height,
      },
      includeDiffImage: input.include_diff_image ?? true,
    });
  }

  async getVideoTranscript(input: {
    analysis_id: string;
    start_time?: number;
    end_time?: number;
    search_text?: string;
    max_chars?: number;
  }): Promise<GetTranscriptResponse> {
    const manifest = await this.store.loadManifest(input.analysis_id);
    const transcript = await this.store.loadTranscript(input.analysis_id);

    if (!transcript) {
      if (!manifest.metadata.has_audio) {
        return {
          analysis_id: manifest.analysis_id,
          engine: 'none',
          model_name: 'none',
          audio_mean_volume_db: null,
          total_segments: 0,
          matched_segments: 0,
          truncated_by_char_budget: false,
          segments: [],
          notes: ['This video contains no audio stream.'],
        };
      }

      const audioCap = manifest.capabilities_used.audio_transcription;
      const hint =
        audioCap.status === 'skipped' && !audioCap.requested
          ? 'Re-run analyze_video with include_audio=true to generate a local whisper.cpp transcript.'
          : getInstallHint('whisper_cpp');

      throw new VimError(
        'TRANSCRIPTION_UNAVAILABLE',
        audioCap.note ??
          'Speech transcript is unavailable for this analysis. Configure local whisper.cpp or run analyze_video with include_audio=true.',
        { hint },
      );
    }

    let segments = transcript.segments;
    if (input.start_time !== undefined) {
      segments = segments.filter((s) => s.end_sec >= input.start_time!);
    }
    if (input.end_time !== undefined) {
      segments = segments.filter((s) => s.start_sec <= input.end_time!);
    }
    if (input.search_text && input.search_text.trim()) {
      const needle = input.search_text.trim().toLowerCase();
      segments = segments.filter((s) => s.text.toLowerCase().includes(needle));
    }

    const maxChars = input.max_chars ?? 18_000;
    const bounded: TranscriptSegment[] = [];
    let chars = 0;
    let truncated = false;

    for (const seg of segments) {
      const len = seg.text.length + 24;
      if (chars + len > maxChars && bounded.length > 0) {
        truncated = true;
        break;
      }
      bounded.push(seg);
      chars += len;
    }

    return {
      analysis_id: manifest.analysis_id,
      engine: transcript.engine,
      model_name: transcript.model_name,
      ...(transcript.language ? { language: transcript.language } : {}),
      audio_mean_volume_db: transcript.audio_mean_volume_db,
      total_segments: transcript.segments.length,
      matched_segments: segments.length,
      truncated_by_char_budget: truncated,
      segments: bounded,
      notes: [
        ...transcript.notes,
        ...(truncated
          ? [`Transcript output truncated at ${maxChars} characters; narrow start_time/end_time or pass search_text.`]
          : []),
      ],
    };
  }

  private toSummary(
    manifest: StoredAnalysisManifest,
    timeline: readonly TimelineEvent[],
    transcript: TranscriptData | null,
    cacheHit: boolean,
  ): AnalysisSummary {
    const scenes = new Set(timeline.map((e) => e.scene_id));
    const errorHighlights = manifest.ocr_observations
      .filter((obs) => obs.error_indicators.length > 0)
      .map((obs) => ({
        frame_id: obs.frame_id,
        timestamp_sec: obs.timestamp_sec,
        indicators: obs.error_indicators,
        excerpt: obs.text.length > 200 ? `${obs.text.slice(0, 197)}...` : obs.text,
      }));

    const nextSteps = [
      `Call get_video_timeline with analysis_id="${manifest.analysis_id}" to inspect chronological events.`,
      `Call get_video_frames with analysis_id="${manifest.analysis_id}" and selected frame_ids to visually inspect specific moments.`,
    ];
    if (manifest.frames.length >= 2) {
      nextSteps.push(
        `Call compare_video_frames with two frame_ids (e.g., "${manifest.frames[0]!.frame_id}" and "${manifest.frames[manifest.frames.length - 1]!.frame_id}") to measure pixel changes.`,
      );
    }
    if (transcript && transcript.segments.length > 0) {
      nextSteps.push(
        `Call get_video_transcript with analysis_id="${manifest.analysis_id}" to read or search spoken audio.`,
      );
    }

    return {
      analysis_id: manifest.analysis_id,
      cache_hit: cacheHit,
      created_at: manifest.created_at,
      optimization_mode: manifest.optimization_mode,
      video: {
        file_name: manifest.metadata.file_name,
        duration_seconds: manifest.metadata.duration_seconds,
        resolution: manifest.metadata.resolution,
        fps: manifest.metadata.fps,
        video_codec: manifest.metadata.video_codec,
        has_audio: manifest.metadata.has_audio,
      },
      evidence_overview: {
        retained_frame_count: manifest.frames.length,
        timeline_event_count: timeline.length,
        scene_count: scenes.size,
        ocr_observation_count: manifest.ocr_observations.length,
        transcript_segment_count: transcript?.segments.length ?? 0,
        error_indicator_count: errorHighlights.length,
      },
      key_frames: manifest.frames.map((f) => ({
        frame_id: f.frame_id,
        timestamp_sec: f.timestamp_sec,
        timestamp_formatted: f.timestamp_formatted,
        reasons: f.selection_reasons,
        width: f.width,
        height: f.height,
        size_bytes: f.size_bytes,
      })),
      error_highlights: errorHighlights,
      budget_report: manifest.budget_report,
      capabilities_used: manifest.capabilities_used,
      warnings: manifest.warnings,
      next_steps: nextSteps,
    };
  }
}

export { formatTimestamp };
