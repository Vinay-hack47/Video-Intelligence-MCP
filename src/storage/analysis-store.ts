import { createHash } from 'node:crypto';
import { createReadStream, existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  SourceFingerprint,
  StoredAnalysisManifest,
  TimelineEvent,
  TranscriptData,
  VideoMetadata,
} from '../types/analysis.js';
import { VimError } from '../types/errors.js';

export const STORE_SCHEMA_VERSION = 1;

interface IndexEntry {
  analysis_id: string;
  cache_key: string;
  created_at: string;
  last_accessed_at: string;
  total_bytes: number;
  source: SourceFingerprint;
}

interface StoreIndex {
  version: number;
  entries: IndexEntry[];
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (err) => reject(err));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function buildCacheKey(
  fingerprint: SourceFingerprint,
  params: Record<string, unknown>,
): { cacheKey: string; analysisId: string; paramsDigest: string } {
  const paramsDigest = createHash('sha256')
    .update(stableStringify(params))
    .digest('hex')
    .slice(0, 16);

  const cacheKey = createHash('sha256')
    .update(
      stableStringify({
        path: fingerprint.canonical_path,
        size: fingerprint.size_bytes,
        mtime: fingerprint.mtime_ms,
        sha256: fingerprint.sha256,
        params: paramsDigest,
        schema: STORE_SCHEMA_VERSION,
      }),
    )
    .digest('hex');

  return {
    cacheKey,
    analysisId: `vim_${cacheKey.slice(0, 16)}`,
    paramsDigest,
  };
}

async function atomicWriteJson(targetPath: string, payload: unknown): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await fs.rename(tempPath, targetPath);
}

async function directoryByteSize(dirPath: string): Promise<number> {
  let total = 0;
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += await directoryByteSize(full);
      } else if (entry.isFile()) {
        const stat = await fs.stat(full);
        total += stat.size;
      }
    }
  } catch {
    return 0;
  }
  return total;
}

export class AnalysisStore {
  readonly dataDir: string;
  readonly analysesDir: string;
  readonly indexPath: string;
  readonly retentionHours: number;
  readonly maxStorageMb: number;

  constructor(options: { dataDir: string; retentionHours: number; maxStorageMb: number }) {
    this.dataDir = path.resolve(options.dataDir);
    this.analysesDir = path.join(this.dataDir, 'analyses');
    this.indexPath = path.join(this.dataDir, 'index.json');
    this.retentionHours = options.retentionHours;
    this.maxStorageMb = options.maxStorageMb;
  }

  async ensureInitialized(): Promise<void> {
    await fs.mkdir(this.analysesDir, { recursive: true });
  }

  getAnalysisDir(analysisId: string): string {
    if (!/^vim_[a-f0-9]{16}$/.test(analysisId)) {
      throw new VimError('INVALID_INPUT', `Invalid analysis_id format: ${analysisId}`);
    }
    return path.join(this.analysesDir, analysisId);
  }

  getFramesDir(analysisId: string): string {
    return path.join(this.getAnalysisDir(analysisId), 'frames');
  }

  getTemporaryDir(analysisId: string): string {
    return path.join(this.getAnalysisDir(analysisId), 'temporary');
  }

  async prepareAnalysisWorkspace(analysisId: string): Promise<{
    analysisDir: string;
    framesDir: string;
    temporaryDir: string;
  }> {
    await this.ensureInitialized();
    const analysisDir = this.getAnalysisDir(analysisId);
    const framesDir = path.join(analysisDir, 'frames');
    const temporaryDir = path.join(analysisDir, 'temporary');
    await fs.rm(framesDir, { recursive: true, force: true }).catch(() => undefined);
    await fs.mkdir(framesDir, { recursive: true });
    await fs.rm(temporaryDir, { recursive: true, force: true });
    await fs.mkdir(temporaryDir, { recursive: true });
    return { analysisDir, framesDir, temporaryDir };
  }

  async cleanTemporaryDir(analysisId: string): Promise<void> {
    const tempDir = this.getTemporaryDir(analysisId);
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }

  private async readIndex(): Promise<StoreIndex> {
    try {
      const raw = await fs.readFile(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw) as StoreIndex;
      if (parsed && Array.isArray(parsed.entries)) {
        return parsed;
      }
    } catch {
      // Missing or corrupted index recovers cleanly.
    }
    return { version: STORE_SCHEMA_VERSION, entries: [] };
  }

  private async writeIndex(index: StoreIndex): Promise<void> {
    await atomicWriteJson(this.indexPath, index);
  }

  /**
   * Look up a cached analysis and verify source file fingerprint has not changed
   * and frame files remain intact on disk.
   */
  async findValidCache(
    cacheKey: string,
    fingerprint: SourceFingerprint,
  ): Promise<{
    manifest: StoredAnalysisManifest;
    timeline: TimelineEvent[];
    transcript: TranscriptData | null;
  } | null> {
    const index = await this.readIndex();
    const entry = index.entries.find((item) => item.cache_key === cacheKey);
    if (!entry) return null;

    const ageMs = Date.now() - Date.parse(entry.created_at);
    if (this.retentionHours > 0 && ageMs > this.retentionHours * 3_600_000) {
      await this.deleteAnalysis(entry.analysis_id);
      return null;
    }

    try {
      const manifest = await this.loadManifest(entry.analysis_id);
      if (
        manifest.schema_version !== STORE_SCHEMA_VERSION ||
        manifest.cache_key !== cacheKey ||
        manifest.source.sha256 !== fingerprint.sha256 ||
        manifest.source.size_bytes !== fingerprint.size_bytes ||
        manifest.source.mtime_ms !== fingerprint.mtime_ms
      ) {
        return null;
      }

      const framesDir = this.getFramesDir(entry.analysis_id);
      for (const frame of manifest.frames) {
        if (!existsSync(path.join(framesDir, frame.file_name))) {
          return null;
        }
      }

      const timeline = await this.loadTimeline(entry.analysis_id);
      const transcript = await this.loadTranscript(entry.analysis_id);

      entry.last_accessed_at = new Date().toISOString();
      await this.writeIndex(index);

      return { manifest, timeline, transcript };
    } catch {
      return null;
    }
  }

  async saveAnalysis(options: {
    manifest: StoredAnalysisManifest;
    metadata: VideoMetadata;
    timeline: TimelineEvent[];
    transcript: TranscriptData | null;
  }): Promise<void> {
    const analysisDir = this.getAnalysisDir(options.manifest.analysis_id);
    await fs.mkdir(analysisDir, { recursive: true });

    await atomicWriteJson(path.join(analysisDir, 'metadata.json'), {
      source: options.manifest.source,
      metadata: options.metadata,
    });
    await atomicWriteJson(path.join(analysisDir, 'timeline.json'), options.timeline);
    await atomicWriteJson(path.join(analysisDir, 'analysis.json'), options.manifest);
    if (options.transcript) {
      await atomicWriteJson(path.join(analysisDir, 'transcript.json'), options.transcript);
    } else {
      await fs.rm(path.join(analysisDir, 'transcript.json'), { force: true }).catch(() => undefined);
    }

    const totalBytes = await directoryByteSize(analysisDir);
    const index = await this.readIndex();
    const filtered = index.entries.filter(
      (e) => e.analysis_id !== options.manifest.analysis_id,
    );
    const now = new Date().toISOString();
    filtered.push({
      analysis_id: options.manifest.analysis_id,
      cache_key: options.manifest.cache_key,
      created_at: options.manifest.created_at,
      last_accessed_at: now,
      total_bytes: totalBytes,
      source: options.manifest.source,
    });
    index.entries = filtered;
    await this.writeIndex(index);
    await this.pruneExpiredAndOversized();
  }

  async loadManifest(analysisId: string): Promise<StoredAnalysisManifest> {
    const filePath = path.join(this.getAnalysisDir(analysisId), 'analysis.json');
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      return JSON.parse(raw) as StoredAnalysisManifest;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new VimError('ANALYSIS_NOT_FOUND', `Analysis not found for analysis_id: ${analysisId}`, {
          hint: 'Run analyze_video first to create an analysis_id.',
        });
      }
      throw new VimError('PROCESSING_FAILED', `Failed to read analysis manifest for ${analysisId}.`, {
        cause: err,
      });
    }
  }

  async loadTimeline(analysisId: string): Promise<TimelineEvent[]> {
    const filePath = path.join(this.getAnalysisDir(analysisId), 'timeline.json');
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      return JSON.parse(raw) as TimelineEvent[];
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new VimError('ANALYSIS_NOT_FOUND', `Timeline not found for analysis_id: ${analysisId}`);
      }
      throw new VimError('PROCESSING_FAILED', `Failed to read timeline for ${analysisId}.`, {
        cause: err,
      });
    }
  }

  async loadTranscript(analysisId: string): Promise<TranscriptData | null> {
    const filePath = path.join(this.getAnalysisDir(analysisId), 'transcript.json');
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      return JSON.parse(raw) as TranscriptData;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null;
      }
      throw new VimError('PROCESSING_FAILED', `Failed to read transcript for ${analysisId}.`, {
        cause: err,
      });
    }
  }

  async deleteAnalysis(analysisId: string): Promise<void> {
    const dir = this.getAnalysisDir(analysisId);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    const index = await this.readIndex();
    index.entries = index.entries.filter((e) => e.analysis_id !== analysisId);
    await this.writeIndex(index);
  }

  async pruneExpiredAndOversized(): Promise<{ removedIds: string[] }> {
    const index = await this.readIndex();
    const removedIds: string[] = [];
    const now = Date.now();
    const retentionMs = this.retentionHours * 3_600_000;

    // 1. Remove missing or expired entries.
    const surviving: IndexEntry[] = [];
    for (const entry of index.entries) {
      const dirExists = existsSync(path.join(this.analysesDir, entry.analysis_id));
      const ageMs = now - Date.parse(entry.created_at);
      if (!dirExists || (this.retentionHours > 0 && Number.isFinite(ageMs) && ageMs > retentionMs)) {
        await fs
          .rm(path.join(this.analysesDir, entry.analysis_id), { recursive: true, force: true })
          .catch(() => undefined);
        removedIds.push(entry.analysis_id);
      } else {
        surviving.push(entry);
      }
    }

    // 2. Enforce maxStorageMb by evicting least-recently-accessed entries first.
    const maxBytes = this.maxStorageMb * 1024 * 1024;
    let totalBytes = surviving.reduce((acc, item) => acc + item.total_bytes, 0);
    if (totalBytes > maxBytes && surviving.length > 1) {
      surviving.sort(
        (a, b) => Date.parse(a.last_accessed_at) - Date.parse(b.last_accessed_at),
      );
      while (totalBytes > maxBytes && surviving.length > 1) {
        const evicted = surviving.shift();
        if (!evicted) break;
        await fs
          .rm(path.join(this.analysesDir, evicted.analysis_id), { recursive: true, force: true })
          .catch(() => undefined);
        removedIds.push(evicted.analysis_id);
        totalBytes -= evicted.total_bytes;
      }
    }

    if (removedIds.length > 0 || surviving.length !== index.entries.length) {
      index.entries = surviving;
      await this.writeIndex(index);
    }

    return { removedIds };
  }
}
