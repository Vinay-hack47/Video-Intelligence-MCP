import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface RuntimeConfig {
  allowedDirs: string[];
  usingDefaultAllowedDir: boolean;
  dataDir: string;
  maxFileSizeMb: number;
  maxDurationSec: number;
  maxCandidateFrames: number;
  processTimeoutMs: number;
  retentionHours: number;
  maxStorageMb: number;
  ffmpegBin?: string;
  ffprobeBin?: string;
  tesseractBin?: string;
  whisperBin?: string;
  whisperModelPath?: string;
  whisperThreads?: number;
}

function expandHome(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

/**
 * Resolve the user's Downloads directory across Linux, macOS, and Windows.
 */
export function resolveDefaultDownloadsDir(): string {
  if (process.platform === 'linux') {
    const xdgDownload = process.env.XDG_DOWNLOAD_DIR?.trim();
    if (xdgDownload) {
      return path.resolve(expandHome(xdgDownload));
    }
    const userDirsFile = path.join(
      process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
      'user-dirs.dirs',
    );
    if (existsSync(userDirsFile)) {
      try {
        const content = readFileSync(userDirsFile, 'utf8');
        const match = content.match(/^XDG_DOWNLOAD_DIR=["']?([^"'\r\n]+)["']?/m);
        if (match?.[1]) {
          const resolved = match[1].replace(/^\$HOME(?=[\\/]|$)/, os.homedir());
          return path.resolve(resolved);
        }
      } catch {
        // Fall back to ~/Downloads below.
      }
    }
  }
  return path.resolve(path.join(os.homedir(), 'Downloads'));
}

/**
 * Resolve the persistent local data directory for VIM analyses.
 */
export function resolveDefaultDataDir(): string {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.resolve(path.join(base, 'video-intelligence'));
  }
  if (process.platform === 'darwin') {
    return path.resolve(path.join(os.homedir(), 'Library', 'Application Support', 'video-intelligence'));
  }
  const xdgData = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.resolve(path.join(xdgData, 'video-intelligence'));
}

/**
 * Parse VIDEO_INTELLIGENCE_ALLOWED_DIRS safely on both Windows and POSIX.
 * Splits on commas and platform PATH delimiters without breaking Windows drive colons (`C:\...`).
 */
export function parseAllowedDirs(raw: string | undefined): {
  dirs: string[];
  usingDefaultAllowedDir: boolean;
} {
  if (!raw || !raw.trim()) {
    return {
      dirs: [resolveDefaultDownloadsDir()],
      usingDefaultAllowedDir: true,
    };
  }

  const splitter = process.platform === 'win32' ? /[;,]+/ : /[:,;]+/;
  const dirs = raw
    .split(splitter)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => path.resolve(expandHome(entry)));

  if (dirs.length === 0) {
    return {
      dirs: [resolveDefaultDownloadsDir()],
      usingDefaultAllowedDir: true,
    };
  }

  return {
    dirs: Array.from(new Set(dirs)),
    usingDefaultAllowedDir: false,
  };
}

function parsePositiveInt(raw: string | undefined, fallback: number, min = 1): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

function optionalNonEmpty(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const allowed = parseAllowedDirs(env.VIDEO_INTELLIGENCE_ALLOWED_DIRS);
  const rawDataDir = optionalNonEmpty(env.VIDEO_INTELLIGENCE_DATA_DIR);
  const dataDir = rawDataDir ? path.resolve(expandHome(rawDataDir)) : resolveDefaultDataDir();

  const rawWhisperThreads = optionalNonEmpty(env.VIDEO_INTELLIGENCE_WHISPER_THREADS);
  const whisperThreads = rawWhisperThreads
    ? parsePositiveInt(rawWhisperThreads, 4, 1)
    : undefined;

  return {
    allowedDirs: allowed.dirs,
    usingDefaultAllowedDir: allowed.usingDefaultAllowedDir,
    dataDir,
    maxFileSizeMb: parsePositiveInt(env.VIDEO_INTELLIGENCE_MAX_FILE_SIZE_MB, 2048),
    maxDurationSec: parsePositiveInt(env.VIDEO_INTELLIGENCE_MAX_DURATION_SEC, 3600),
    maxCandidateFrames: parsePositiveInt(env.VIDEO_INTELLIGENCE_MAX_CANDIDATE_FRAMES, 240),
    processTimeoutMs: parsePositiveInt(env.VIDEO_INTELLIGENCE_PROCESS_TIMEOUT_MS, 120_000, 1_000),
    retentionHours: parsePositiveInt(env.VIDEO_INTELLIGENCE_RETENTION_HOURS, 168),
    maxStorageMb: parsePositiveInt(env.VIDEO_INTELLIGENCE_MAX_STORAGE_MB, 2048),
    ffmpegBin: optionalNonEmpty(env.VIDEO_INTELLIGENCE_FFMPEG_BIN),
    ffprobeBin: optionalNonEmpty(env.VIDEO_INTELLIGENCE_FFPROBE_BIN),
    tesseractBin: optionalNonEmpty(env.VIDEO_INTELLIGENCE_TESSERACT_BIN),
    whisperBin: optionalNonEmpty(env.VIDEO_INTELLIGENCE_WHISPER_BIN),
    whisperModelPath: optionalNonEmpty(env.VIDEO_INTELLIGENCE_WHISPER_MODEL),
    whisperThreads,
  };
}
