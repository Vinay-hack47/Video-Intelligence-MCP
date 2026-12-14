import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkDependencies } from '../src/config/dependencies.js';
import { loadRuntimeConfig } from '../src/config/runtime-config.js';
import { AnalysisCoordinator } from '../src/coordinator/analysis-coordinator.js';
import {
  deduplicateOcrObservations,
  detectErrorIndicators,
} from '../src/ocr/text-extraction.js';
import { AnalysisStore } from '../src/storage/analysis-store.js';
import type { DependencyCheckResult } from '../src/types/analysis.js';
import {
  createAudioOnlyClip,
  createSilentAudioVideo,
  createStaticRecording,
  createVideoWithAudio,
  getTestFfmpegBin,
} from './helpers/synthetic-videos.js';
import { createWorkspaceTempDir, removeDirSafe } from './helpers/workspace-temp.js';

const ffmpegBin = await getTestFfmpegBin();

describe.skipIf(!ffmpegBin)('OCR and optional local whisper.cpp transcription', () => {
  let rootDir: string;
  let videoDir: string;
  let dataDir: string;
  let modelStubPath: string;
  let staticClip: string;
  let audioVideoClip: string;
  let silentVideoClip: string;
  let audioOnlyClip: string;
  let baseDeps: DependencyCheckResult;

  beforeAll(async () => {
    rootDir = await createWorkspaceTempDir('ocr-audio-test');
    videoDir = path.join(rootDir, 'videos');
    dataDir = path.join(rootDir, 'data');
    await fs.mkdir(videoDir, { recursive: true });
    modelStubPath = path.join(rootDir, 'ggml-base.en.bin');
    await fs.writeFile(modelStubPath, Buffer.from('stub-ggml-model'));

    staticClip = await createStaticRecording(ffmpegBin!, path.join(videoDir, 'static.mp4'));
    audioVideoClip = await createVideoWithAudio(ffmpegBin!, path.join(videoDir, 'speech.mp4'));
    silentVideoClip = await createSilentAudioVideo(ffmpegBin!, path.join(videoDir, 'silent.mp4'));
    audioOnlyClip = await createAudioOnlyClip(ffmpegBin!, path.join(videoDir, 'audio_only.wav'));

    baseDeps = await checkDependencies(loadRuntimeConfig({} as NodeJS.ProcessEnv));
  });

  afterAll(async () => {
    await removeDirSafe(rootDir);
  });

  it('detects error keywords and deduplicates consecutive identical OCR text', () => {
    expect(detectErrorIndicators('Unhandled TypeError: Cannot read properties (status 500)')).toEqual([
      'status 500',
      'typeerror',
      'unhandled',
    ]);

    const deduped = deduplicateOcrObservations([
      {
        frame_id: 'frame_0001',
        timestamp_sec: 0,
        timestamp_formatted: '0:00',
        text: 'Dashboard Loading Projects',
        line_count: 1,
        error_indicators: [],
        observation_source: 'tesseract_ocr',
      },
      {
        frame_id: 'frame_0002',
        timestamp_sec: 1,
        timestamp_formatted: '0:01',
        text: 'Dashboard Loading Projects',
        line_count: 1,
        error_indicators: [],
        observation_source: 'tesseract_ocr',
      },
      {
        frame_id: 'frame_0003',
        timestamp_sec: 2,
        timestamp_formatted: '0:02',
        text: 'Error: ENOENT config.json not found',
        line_count: 1,
        error_indicators: ['enoent', 'error'],
        observation_source: 'tesseract_ocr',
      },
    ]);

    expect(deduped).toHaveLength(2);
    expect(deduped[1]!.frame_id).toBe('frame_0003');
  });

  it('retains static-background frames when OCR text changes and surfaces error highlights', async () => {
    const config = {
      ...loadRuntimeConfig({} as NodeJS.ProcessEnv),
      allowedDirs: [videoDir],
      usingDefaultAllowedDir: false,
      dataDir: path.join(dataDir, 'ocr-run'),
    };
    const store = new AnalysisStore({
      dataDir: config.dataDir,
      retentionHours: 24,
      maxStorageMb: 512,
    });

    let callIdx = 0;
    const simulatedTexts = [
      'Home Page Ready',
      'Home Page Ready',
      'Fatal Error: Failed to connect (status 502)',
      'Home Page Ready',
    ];

    const coordinator = new AnalysisCoordinator({
      config,
      store,
      checkDeps: async () => ({
        ...baseDeps,
        tesseract: {
          available: true,
          binary_path: 'mock-tesseract',
          version: 'tesseract 5.4.0',
          install_hint: 'apt install tesseract-ocr',
        },
      }),
      ocrRunnerFactory: () => ({
        async recognizeFile() {
          const text = simulatedTexts[Math.min(callIdx, simulatedTexts.length - 1)] ?? '';
          callIdx++;
          return text;
        },
      }),
    });

    const summary = await coordinator.analyzeVideo({
      video_path: staticClip,
      optimization_mode: 'balanced',
      include_ocr: true,
    });

    expect(summary.capabilities_used.ocr.status).toBe('completed');
    expect(summary.evidence_overview.ocr_observation_count).toBeGreaterThanOrEqual(2);
    expect(summary.error_highlights.length).toBeGreaterThanOrEqual(1);
    expect(summary.error_highlights[0]!.indicators).toContain('error');
  });

  it('degrades gracefully when OCR or whisper.cpp binaries are missing', async () => {
    const config = {
      ...loadRuntimeConfig({} as NodeJS.ProcessEnv),
      allowedDirs: [videoDir],
      usingDefaultAllowedDir: false,
      dataDir: path.join(dataDir, 'missing-deps'),
    };
    const store = new AnalysisStore({
      dataDir: config.dataDir,
      retentionHours: 24,
      maxStorageMb: 512,
    });

    const coordinator = new AnalysisCoordinator({
      config,
      store,
      checkDeps: async () => ({
        ...baseDeps,
        tesseract: {
          available: false,
          binary_path: null,
          version: null,
          install_hint: 'sudo apt-get install -y tesseract-ocr',
        },
        whisper_cpp: {
          available: false,
          binary_path: null,
          version: null,
          install_hint: 'install whisper.cpp',
          model_configured: false,
          model_path: null,
        },
      }),
    });

    const summary = await coordinator.analyzeVideo({
      video_path: audioVideoClip,
      optimization_mode: 'aggressive',
      include_ocr: true,
      include_audio: true,
    });

    expect(summary.capabilities_used.ocr.status).toBe('unavailable');
    expect(summary.capabilities_used.audio_transcription.status).toBe('unavailable');
    expect(summary.evidence_overview.retained_frame_count).toBeGreaterThan(0);

    await expect(
      coordinator.getVideoTranscript({ analysis_id: summary.analysis_id }),
    ).rejects.toMatchObject({ code: 'TRANSCRIPTION_UNAVAILABLE' });
  });

  it('skips transcription cleanly on silent audio tracks and transcribes audible speech via whisper.cpp', async () => {
    const config = {
      ...loadRuntimeConfig({} as NodeJS.ProcessEnv),
      allowedDirs: [videoDir],
      usingDefaultAllowedDir: false,
      dataDir: path.join(dataDir, 'whisper-run'),
      whisperModelPath: modelStubPath,
    };
    const store = new AnalysisStore({
      dataDir: config.dataDir,
      retentionHours: 24,
      maxStorageMb: 512,
    });

    const coordinator = new AnalysisCoordinator({
      config,
      store,
      checkDeps: async () => ({
        ...baseDeps,
        whisper_cpp: {
          available: true,
          binary_path: 'mock-whisper-cli',
          version: 'whisper.cpp 1.7',
          install_hint: 'install whisper.cpp',
          model_configured: true,
          model_path: modelStubPath,
        },
      }),
      whisperRunnerFactory: () => ({
        async transcribeWav() {
          return JSON.stringify({
            result: { language: 'en' },
            transcription: [
              { offsets: { from: 0, to: 1200 }, text: ' [BLANK_AUDIO] ' },
              { offsets: { from: 1200, to: 2100 }, text: ' Click save button now ' },
              { offsets: { from: 2100, to: 2900 }, text: ' Database connection failed ' },
            ],
          });
        },
      }),
    });

    const silentSummary = await coordinator.analyzeVideo({
      video_path: silentVideoClip,
      include_audio: true,
      optimization_mode: 'aggressive',
    });
    expect(silentSummary.capabilities_used.audio_transcription.status).toBe('silent');

    const speechSummary = await coordinator.analyzeVideo({
      video_path: audioVideoClip,
      include_audio: true,
      optimization_mode: 'aggressive',
    });
    expect(speechSummary.capabilities_used.audio_transcription.status).toBe('completed');
    expect(speechSummary.evidence_overview.transcript_segment_count).toBe(2);

    const filtered = await coordinator.getVideoTranscript({
      analysis_id: speechSummary.analysis_id,
      search_text: 'database',
    });
    expect(filtered.matched_segments).toBe(1);
    expect(filtered.segments[0]!.text).toContain('Database connection failed');

    // Audio-only input handles 0 video frames + transcript cleanly
    const audioOnlySummary = await coordinator.analyzeVideo({
      video_path: audioOnlyClip,
      include_audio: true,
      optimization_mode: 'balanced',
    });
    expect(audioOnlySummary.evidence_overview.retained_frame_count).toBe(0);
    expect(audioOnlySummary.evidence_overview.transcript_segment_count).toBe(2);
    expect(audioOnlySummary.warnings.some((w) => /no decodable video stream/i.test(w))).toBe(true);
  });
});
