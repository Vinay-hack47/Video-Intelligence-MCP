import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadRuntimeConfig } from '../src/config/runtime-config.js';
import { AnalysisCoordinator } from '../src/coordinator/analysis-coordinator.js';
import { AnalysisStore } from '../src/storage/analysis-store.js';
import {
  createMultiTransitionRecording,
  createStaticRecording,
  getTestFfmpegBin,
} from './helpers/synthetic-videos.js';
import { createWorkspaceTempDir, removeDirSafe } from './helpers/workspace-temp.js';

const ffmpegBin = await getTestFfmpegBin();

describe.skipIf(!ffmpegBin)('storage layout, cache invalidation & retention cleanup', () => {
  let rootDir: string;
  let videoDir: string;
  let dataDir: string;
  let mutableClip: string;
  let secondClip: string;

  beforeAll(async () => {
    rootDir = await createWorkspaceTempDir('storage-test');
    videoDir = path.join(rootDir, 'videos');
    dataDir = path.join(rootDir, 'data');
    await fs.mkdir(videoDir, { recursive: true });

    mutableClip = await createStaticRecording(ffmpegBin!, path.join(videoDir, 'mutable.mp4'));
    secondClip = await createMultiTransitionRecording(
      ffmpegBin!,
      path.join(videoDir, 'second.mp4'),
    );
  });

  afterAll(async () => {
    await removeDirSafe(rootDir);
  });

  it('persists required artifacts, removes temporary files, and serves cache hits', async () => {
    const config = {
      ...loadRuntimeConfig({} as NodeJS.ProcessEnv),
      allowedDirs: [videoDir],
      usingDefaultAllowedDir: false,
      dataDir,
    };
    const store = new AnalysisStore({ dataDir, retentionHours: 24, maxStorageMb: 512 });
    const coordinator = new AnalysisCoordinator({ config, store });

    const first = await coordinator.analyzeVideo({
      video_path: mutableClip,
      optimization_mode: 'balanced',
    });
    expect(first.cache_hit).toBe(false);

    const analysisDir = store.getAnalysisDir(first.analysis_id);
    expect(existsSync(path.join(analysisDir, 'metadata.json'))).toBe(true);
    expect(existsSync(path.join(analysisDir, 'timeline.json'))).toBe(true);
    expect(existsSync(path.join(analysisDir, 'analysis.json'))).toBe(true);
    expect(existsSync(path.join(analysisDir, 'frames'))).toBe(true);
    expect(existsSync(path.join(analysisDir, 'temporary'))).toBe(false);

    const cached = await coordinator.analyzeVideo({
      video_path: mutableClip,
      optimization_mode: 'balanced',
    });
    expect(cached.cache_hit).toBe(true);
    expect(cached.analysis_id).toBe(first.analysis_id);

    // Changing optimization_mode generates a separate cached analysis
    const aggressive = await coordinator.analyzeVideo({
      video_path: mutableClip,
      optimization_mode: 'aggressive',
    });
    expect(aggressive.cache_hit).toBe(false);
    expect(aggressive.analysis_id).not.toBe(first.analysis_id);

    // Modifying source video invalidates the cache
    await fs.copyFile(secondClip, mutableClip);
    const afterModify = await coordinator.analyzeVideo({
      video_path: mutableClip,
      optimization_mode: 'balanced',
    });
    expect(afterModify.cache_hit).toBe(false);
    expect(afterModify.analysis_id).not.toBe(first.analysis_id);
  });

  it('prunes analyses exceeding retentionHours', async () => {
    const pruneDataDir = path.join(rootDir, 'prune-data');
    const config = {
      ...loadRuntimeConfig({} as NodeJS.ProcessEnv),
      allowedDirs: [videoDir],
      usingDefaultAllowedDir: false,
      dataDir: pruneDataDir,
    };
    const store = new AnalysisStore({
      dataDir: pruneDataDir,
      retentionHours: 1,
      maxStorageMb: 512,
    });
    const coordinator = new AnalysisCoordinator({ config, store });

    const run = await coordinator.analyzeVideo({
      video_path: secondClip,
      optimization_mode: 'aggressive',
    });

    // Backdate created_at in index.json to trigger retention cleanup
    const rawIdx = JSON.parse(await fs.readFile(store.indexPath, 'utf8')) as {
      version: number;
      entries: Array<{ analysis_id: string; created_at: string }>;
    };
    rawIdx.entries[0]!.created_at = new Date(Date.now() - 3 * 3_600_000).toISOString();
    await fs.writeFile(store.indexPath, JSON.stringify(rawIdx), 'utf8');

    const pruned = await store.pruneExpiredAndOversized();
    expect(pruned.removedIds).toContain(run.analysis_id);
    expect(existsSync(store.getAnalysisDir(run.analysis_id))).toBe(false);
  });
});
