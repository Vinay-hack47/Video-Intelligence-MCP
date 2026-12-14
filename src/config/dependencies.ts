import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { DependencyAvailability, DependencyCheckResult } from '../types/analysis.js';
import type { RuntimeConfig } from './runtime-config.js';
import { runProcess } from '../security/process-runner.js';

export type DependencyName = 'ffmpeg' | 'ffprobe' | 'tesseract' | 'whisper_cpp';

const INSTALL_HINTS: Record<DependencyName, Record<'linux' | 'darwin' | 'win32', string>> = {
  ffmpeg: {
    linux: 'sudo apt-get update && sudo apt-get install -y ffmpeg',
    darwin: 'brew install ffmpeg',
    win32: 'winget install Gyan.FFmpeg',
  },
  ffprobe: {
    linux: 'sudo apt-get update && sudo apt-get install -y ffmpeg  (includes ffprobe)',
    darwin: 'brew install ffmpeg  (includes ffprobe)',
    win32: 'winget install Gyan.FFmpeg  (includes ffprobe)',
  },
  tesseract: {
    linux: 'sudo apt-get update && sudo apt-get install -y tesseract-ocr',
    darwin: 'brew install tesseract',
    win32: 'winget install UB-Mannheim.TesseractOCR',
  },
  whisper_cpp: {
    linux:
      'Build whisper.cpp (https://github.com/ggml-org/whisper.cpp) and set VIDEO_INTELLIGENCE_WHISPER_BIN + VIDEO_INTELLIGENCE_WHISPER_MODEL=/path/to/ggml-base.en.bin',
    darwin:
      'brew install whisper-cpp  # then download a ggml model and set VIDEO_INTELLIGENCE_WHISPER_MODEL',
    win32:
      'Install/build whisper.cpp (whisper-cli.exe) and set VIDEO_INTELLIGENCE_WHISPER_BIN + VIDEO_INTELLIGENCE_WHISPER_MODEL',
  },
};

export function getInstallHint(dep: DependencyName, platform: NodeJS.Platform = process.platform): string {
  const key = platform === 'darwin' || platform === 'win32' ? platform : 'linux';
  return INSTALL_HINTS[dep][key];
}

function wellKnownCandidates(name: DependencyName): string[] {
  const exe = process.platform === 'win32' ? '.exe' : '';
  const candidates: string[] = [];

  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFiles86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA || '';
    const wingetLinks = localAppData ? path.join(localAppData, 'Microsoft', 'WinGet', 'Links') : '';
    const wingetPackages = localAppData ? path.join(localAppData, 'Microsoft', 'WinGet', 'Packages') : '';

    if (name === 'ffmpeg' || name === 'ffprobe') {
      if (wingetLinks) candidates.push(path.join(wingetLinks, `${name}.exe`));
      if (wingetPackages && existsSync(wingetPackages)) {
        try {
          for (const pkg of readdirSync(wingetPackages)) {
            if (!pkg.toLowerCase().includes('ffmpeg')) continue;
            const pkgDir = path.join(wingetPackages, pkg);
            for (const sub of readdirSync(pkgDir)) {
              candidates.push(path.join(pkgDir, sub, 'bin', `${name}.exe`));
            }
          }
        } catch {
          // Ignore unreadable WinGet package directory.
        }
      }
    } else if (name === 'tesseract') {
      candidates.push(
        path.join(programFiles, 'Tesseract-OCR', 'tesseract.exe'),
        path.join(programFiles86, 'Tesseract-OCR', 'tesseract.exe'),
      );
    } else if (name === 'whisper_cpp') {
      if (wingetLinks) {
        candidates.push(path.join(wingetLinks, 'whisper-cli.exe'));
      }
    }
  } else if (process.platform === 'darwin') {
    const prefixes = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
    const names = name === 'whisper_cpp' ? ['whisper-cli', 'whisper-cpp'] : [name];
    for (const prefix of prefixes) {
      for (const binName of names) {
        candidates.push(path.join(prefix, binName));
      }
    }
  } else {
    const prefixes = ['/usr/local/bin', '/usr/bin', '/bin'];
    const names = name === 'whisper_cpp' ? ['whisper-cli', 'whisper-cpp', 'whisper'] : [name];
    for (const prefix of prefixes) {
      for (const binName of names) {
        candidates.push(path.join(prefix, binName));
      }
    }
  }

  if (name === 'whisper_cpp') {
    candidates.push(`whisper-cli${exe}`, `whisper-cpp${exe}`);
  } else {
    candidates.push(`${name}${exe}`);
  }

  return candidates;
}

export function resolveExecutableCandidates(
  name: DependencyName,
  explicitBin?: string,
): string[] {
  const result: string[] = [];
  if (explicitBin && explicitBin.trim()) {
    result.push(explicitBin.trim());
  }
  for (const candidate of wellKnownCandidates(name)) {
    const isBareName = !candidate.includes('/') && !candidate.includes('\\');
    if (isBareName || existsSync(candidate)) {
      result.push(candidate);
    }
  }
  return Array.from(new Set(result));
}

async function probeBinary(
  name: DependencyName,
  explicitBin: string | undefined,
  probeArgs: readonly string[],
  acceptNonZeroIfOutput = false,
): Promise<DependencyAvailability> {
  const candidates = resolveExecutableCandidates(name, explicitBin);
  const hint = getInstallHint(name);

  for (const candidate of candidates) {
    try {
      const res = await runProcess(candidate, probeArgs, { timeoutMs: 8_000 });
      const combined = `${res.stdout}\n${res.stderr}`.trim();
      if (res.exitCode === 0 || (acceptNonZeroIfOutput && combined.length > 0)) {
        const firstLine = combined.split(/\r?\n/).find((line) => line.trim().length > 0) ?? 'available';
        return {
          available: true,
          binary_path: candidate,
          version: firstLine.trim().slice(0, 140),
          install_hint: hint,
        };
      }
    } catch {
      // Try next candidate.
    }
  }

  return {
    available: false,
    binary_path: null,
    version: null,
    install_hint: hint,
  };
}

export async function checkDependencies(config: RuntimeConfig): Promise<DependencyCheckResult> {
  const [ffmpeg, ffprobe, tesseract, whisperCpp] = await Promise.all([
    probeBinary('ffmpeg', config.ffmpegBin, ['-version']),
    probeBinary('ffprobe', config.ffprobeBin, ['-version']),
    probeBinary('tesseract', config.tesseractBin, ['--version']),
    probeBinary('whisper_cpp', config.whisperBin, ['--help'], true),
  ]);

  const modelPath = config.whisperModelPath ? path.resolve(config.whisperModelPath) : null;
  const modelConfigured = Boolean(modelPath && existsSync(modelPath));

  return {
    platform: process.platform,
    ffmpeg,
    ffprobe,
    tesseract,
    whisper_cpp: {
      ...whisperCpp,
      model_configured: modelConfigured,
      model_path: modelConfigured ? modelPath : null,
    },
  };
}

export function formatStartupDependencySummary(status: DependencyCheckResult): string[] {
  const lines: string[] = [];
  if (!status.ffmpeg.available) {
    lines.push(`[vim] MISSING required dependency ffmpeg. Install: ${status.ffmpeg.install_hint}`);
  }
  if (!status.ffprobe.available) {
    lines.push(`[vim] MISSING required dependency ffprobe. Install: ${status.ffprobe.install_hint}`);
  }
  if (!status.tesseract.available) {
    lines.push(`[vim] Optional OCR disabled (tesseract not found). Install: ${status.tesseract.install_hint}`);
  }
  if (!status.whisper_cpp.available || !status.whisper_cpp.model_configured) {
    const reason = !status.whisper_cpp.available
      ? 'whisper.cpp CLI not found'
      : 'VIDEO_INTELLIGENCE_WHISPER_MODEL not set or missing';
    lines.push(`[vim] Optional transcription disabled (${reason}). ${status.whisper_cpp.install_hint}`);
  }
  return lines;
}
