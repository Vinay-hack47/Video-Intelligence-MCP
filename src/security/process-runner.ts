import { spawn } from 'node:child_process';
import { VimError } from '../types/errors.js';

export interface ProcessRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

export interface ProcessRunOptions {
  cwd?: string;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 4 * 1024 * 1024;
const KILL_GRACE_MS = 2_000;

/**
 * Execute an external binary safely without shell interpolation.
 */
export function runProcess(
  binary: string,
  args: readonly string[],
  options: ProcessRunOptions = {},
): Promise<ProcessRunResult> {
  if (!binary || binary.includes('\0')) {
    return Promise.reject(new VimError('INVALID_INPUT', 'Invalid executable path provided.'));
  }

  for (const arg of args) {
    if (arg.includes('\0')) {
      return Promise.reject(
        new VimError('INVALID_INPUT', 'Null byte detected in subprocess arguments.'),
      );
    }
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;
  const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;

  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;

    const cleanupTimers = () => {
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore if child already exited.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore if child already exited.
        }
      }, KILL_GRACE_MS);
      killTimer.unref();

      if (!settled) {
        settled = true;
        cleanupTimers();
        reject(
          new VimError(
            'PROCESS_TIMEOUT',
            `Subprocess timed out after ${timeoutMs}ms.`,
            {
              details: { binary, timeout_ms: timeoutMs },
              hint: 'Increase VIDEO_INTELLIGENCE_PROCESS_TIMEOUT_MS or use a shorter clip/lower frame budget.',
            },
          ),
        );
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutLen < maxStdoutBytes) {
        const remaining = maxStdoutBytes - stdoutLen;
        if (chunk.length <= remaining) {
          stdoutChunks.push(chunk);
          stdoutLen += chunk.length;
        } else {
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutLen += remaining;
          stdoutTruncated = true;
        }
      } else {
        stdoutTruncated = true;
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrLen < maxStderrBytes) {
        const remaining = maxStderrBytes - stderrLen;
        if (chunk.length <= remaining) {
          stderrChunks.push(chunk);
          stderrLen += chunk.length;
        } else {
          stderrChunks.push(chunk.subarray(0, remaining));
          stderrLen += remaining;
          stderrTruncated = true;
        }
      } else {
        stderrTruncated = true;
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (err.code === 'ENOENT') {
        reject(
          new VimError('DEPENDENCY_MISSING', `Executable not found: ${binary}`, {
            cause: err,
          }),
        );
      } else {
        reject(
          new VimError('PROCESSING_FAILED', `Failed to start executable ${binary}: ${err.message}`, {
            cause: err,
          }),
        );
      }
    });

    child.on('close', (code, signal) => {
      if (settled || timedOut) return;
      settled = true;
      cleanupTimers();

      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');

      if (signal) {
        reject(
          new VimError('PROCESSING_FAILED', `Subprocess ${binary} terminated by signal ${signal}.`, {
            details: { signal },
          }),
        );
        return;
      }

      resolve({
        exitCode: code ?? -1,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
      });
    });
  });
}
