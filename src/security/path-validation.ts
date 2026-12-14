import { promises as fs } from 'node:fs';
import path from 'node:path';
import { VimError } from '../types/errors.js';

export interface PathValidationConfig {
  allowedDirs: readonly string[];
  usingDefaultAllowedDir: boolean;
  maxFileSizeMb: number;
}

export interface ValidatedVideoFile {
  requestedPath: string;
  canonicalPath: string;
  sizeBytes: number;
  mtimeMs: number;
}

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const ABSOLUTE_PATH_RE = /(?:(?<![A-Za-z])[A-Za-z]:[\\/]|(?<![:\w/])\/)[^\s"'`,;)]*[^\s"'`,;).:]/g;

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideAllowedDir(candidatePath: string, allowedDir: string): boolean {
  const candidate = normalizeForCompare(candidatePath);
  const root = normalizeForCompare(allowedDir);
  const rel = path.relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function canonicalizeDirectory(dirPath: string): Promise<string> {
  const resolved = path.resolve(dirPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Validate a local video path against strict security policies:
 * - Rejects URLs and non-local schemes
 * - Rejects null bytes and empty strings
 * - Resolves symlinks via realpath and enforces containment in allowedDirs
 * - Verifies regular file status and max file size limit
 */
export async function validateVideoPath(
  inputPath: string,
  config: PathValidationConfig,
): Promise<ValidatedVideoFile> {
  if (typeof inputPath !== 'string' || !inputPath.trim()) {
    throw new VimError('INVALID_INPUT', 'video_path must be a non-empty local file path.');
  }

  const trimmed = inputPath.trim();
  if (trimmed.includes('\0')) {
    throw new VimError('PATH_VALIDATION_ERROR', 'Invalid video_path: null bytes are not allowed.');
  }

  if (URL_SCHEME_RE.test(trimmed)) {
    throw new VimError(
      'PATH_VALIDATION_ERROR',
      'Remote URLs and URI schemes are not permitted. Provide a local file path inside an allowed directory.',
      {
        hint: 'Download the video into an allowed directory (such as Downloads) or configure VIDEO_INTELLIGENCE_ALLOWED_DIRS.',
      },
    );
  }

  const resolvedInput = path.resolve(trimmed);

  // Check syntactic containment first before probing arbitrary paths outside allowed roots.
  const canonicalAllowedDirs = await Promise.all(config.allowedDirs.map(canonicalizeDirectory));
  const preliminaryAllowed =
    config.allowedDirs.some((dir) => isInsideAllowedDir(resolvedInput, dir)) ||
    canonicalAllowedDirs.some((dir) => isInsideAllowedDir(resolvedInput, dir));

  if (!preliminaryAllowed) {
    throw buildOutOfBoundsError(config);
  }

  let canonicalTarget: string;
  try {
    canonicalTarget = await fs.realpath(resolvedInput);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new VimError('FILE_NOT_FOUND', `Video file not found: ${path.basename(resolvedInput)}`, {
        cause: err,
      });
    }
    throw new VimError(
      'PATH_VALIDATION_ERROR',
      `Unable to access video path (${code ?? 'unknown error'}).`,
      { cause: err },
    );
  }

  // Re-verify containment AFTER symlink resolution to prevent symlink escape attacks.
  const canonicalAllowed = canonicalAllowedDirs.some((dir) =>
    isInsideAllowedDir(canonicalTarget, dir),
  );
  if (!canonicalAllowed) {
    throw buildOutOfBoundsError(config, true);
  }

  const stat = await fs.stat(canonicalTarget);
  if (!stat.isFile()) {
    throw new VimError('PATH_VALIDATION_ERROR', 'video_path must point to a regular file.');
  }

  if (stat.size <= 0) {
    throw new VimError('UNSUPPORTED_MEDIA', 'Video file is empty (0 bytes).');
  }

  const maxBytes = config.maxFileSizeMb * 1024 * 1024;
  if (stat.size > maxBytes) {
    throw new VimError(
      'INVALID_INPUT',
      `Video file size (${(stat.size / (1024 * 1024)).toFixed(1)} MB) exceeds maximum allowed size of ${config.maxFileSizeMb} MB.`,
      {
        hint: 'Adjust VIDEO_INTELLIGENCE_MAX_FILE_SIZE_MB if processing larger files is intentional.',
      },
    );
  }

  return {
    requestedPath: inputPath,
    canonicalPath: canonicalTarget,
    sizeBytes: stat.size,
    mtimeMs: stat.mtimeMs,
  };
}

function buildOutOfBoundsError(config: PathValidationConfig, wasSymlinkCheck = false): VimError {
  const dirsSummary = config.allowedDirs.join(', ');
  const detail = wasSymlinkCheck
    ? 'Access denied: resolved target (including symlinks) is outside permitted directories.'
    : 'Access denied: video_path is outside permitted directories.';

  const hint = config.usingDefaultAllowedDir
    ? `VIDEO_INTELLIGENCE_ALLOWED_DIRS is not set, so access is restricted to the default Downloads directory (${dirsSummary}). Set VIDEO_INTELLIGENCE_ALLOWED_DIRS to permit other directories.`
    : `Configure VIDEO_INTELLIGENCE_ALLOWED_DIRS (currently: ${dirsSummary}) to permit this location.`;

  return new VimError('PATH_VALIDATION_ERROR', `${detail} ${hint}`, {
    details: {
      using_default_downloads_dir: config.usingDefaultAllowedDir,
      allowed_dirs: config.allowedDirs,
    },
    hint,
  });
}

/**
 * Scrub absolute filesystem paths and condense verbose tool errors for safe output.
 */
export function sanitizeErrorMessage(error: unknown, maxLength = 300): string {
  const raw = error instanceof Error ? error.message : String(error);
  const singleLine = raw
    .replace(/\r?\n+/g, ' ')
    .replace(ABSOLUTE_PATH_RE, '<path>')
    .replace(/\s+/g, ' ')
    .trim();
  if (singleLine.length <= maxLength) return singleLine;
  return `${singleLine.slice(0, maxLength - 1).trimEnd()}…`;
}
