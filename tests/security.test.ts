import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadRuntimeConfig, parseAllowedDirs } from '../src/config/runtime-config.js';
import { sanitizeErrorMessage, validateVideoPath } from '../src/security/path-validation.js';
import { runProcess } from '../src/security/process-runner.js';
import { VimError } from '../src/types/errors.js';
import { createWorkspaceTempDir, removeDirSafe } from './helpers/workspace-temp.js';

describe('security: path validation and safe process runner', () => {
  let rootDir: string;
  let allowedDir: string;
  let outsideDir: string;
  let validFile: string;
  let outsideFile: string;

  beforeAll(async () => {
    rootDir = await createWorkspaceTempDir('security-test');
    allowedDir = path.join(rootDir, 'allowed');
    outsideDir = path.join(rootDir, 'outside');
    await fs.mkdir(allowedDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    validFile = path.join(allowedDir, 'sample.mp4');
    outsideFile = path.join(outsideDir, 'secret.mp4');
    await fs.writeFile(validFile, Buffer.from('0000ftypmp42'));
    await fs.writeFile(outsideFile, Buffer.from('0000ftypmp42'));
  });

  afterAll(async () => {
    await removeDirSafe(rootDir);
  });

  it('defaults allowedDirs to Downloads when VIDEO_INTELLIGENCE_ALLOWED_DIRS is unset', () => {
    const parsed = parseAllowedDirs(undefined);
    expect(parsed.usingDefaultAllowedDir).toBe(true);
    expect(parsed.dirs.length).toBe(1);
    expect(parsed.dirs[0]!.toLowerCase()).toContain('download');

    const cfg = loadRuntimeConfig({} as NodeJS.ProcessEnv);
    expect(cfg.usingDefaultAllowedDir).toBe(true);
  });

  it('parses configured allowed directories without breaking Windows drive letters', () => {
    const raw =
      process.platform === 'win32'
        ? `${allowedDir};${outsideDir}`
        : `${allowedDir}:${outsideDir}`;
    const parsed = parseAllowedDirs(raw);
    expect(parsed.usingDefaultAllowedDir).toBe(false);
    expect(parsed.dirs).toEqual([path.resolve(allowedDir), path.resolve(outsideDir)]);
  });

  it('accepts a valid file inside allowedDirs and rejects directory traversal', async () => {
    const cfg = {
      allowedDirs: [allowedDir],
      usingDefaultAllowedDir: false,
      maxFileSizeMb: 50,
    };

    const ok = await validateVideoPath(validFile, cfg);
    expect(ok.canonicalPath).toBe(await fs.realpath(validFile));

    const traversal = path.join(allowedDir, '..', 'outside', 'secret.mp4');
    await expect(validateVideoPath(traversal, cfg)).rejects.toMatchObject({
      code: 'PATH_VALIDATION_ERROR',
    });
  });

  it('includes configuration guidance when rejecting paths under the default Downloads rule', async () => {
    await expect(
      validateVideoPath(outsideFile, {
        allowedDirs: [allowedDir],
        usingDefaultAllowedDir: true,
        maxFileSizeMb: 50,
      }),
    ).rejects.toMatchObject({
      code: 'PATH_VALIDATION_ERROR',
      message: expect.stringContaining('VIDEO_INTELLIGENCE_ALLOWED_DIRS'),
    });
  });

  it('rejects remote URLs, file:// URIs, null bytes, empty strings, and directories', async () => {
    const cfg = {
      allowedDirs: [allowedDir],
      usingDefaultAllowedDir: false,
      maxFileSizeMb: 50,
    };

    await expect(validateVideoPath('https://example.com/v.mp4', cfg)).rejects.toMatchObject({
      code: 'PATH_VALIDATION_ERROR',
    });
    await expect(validateVideoPath('file:///etc/passwd', cfg)).rejects.toMatchObject({
      code: 'PATH_VALIDATION_ERROR',
    });
    await expect(validateVideoPath(`${validFile}\0.mp4`, cfg)).rejects.toMatchObject({
      code: 'PATH_VALIDATION_ERROR',
    });
    await expect(validateVideoPath('   ', cfg)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(validateVideoPath(allowedDir, cfg)).rejects.toMatchObject({
      code: 'PATH_VALIDATION_ERROR',
    });
  });

  it('enforces max file size limits and rejects 0-byte files', async () => {
    const emptyFile = path.join(allowedDir, 'empty.mp4');
    const largeFile = path.join(allowedDir, 'large.mp4');
    await fs.writeFile(emptyFile, Buffer.alloc(0));
    await fs.writeFile(largeFile, Buffer.alloc(2 * 1024 * 1024, 1));

    await expect(
      validateVideoPath(emptyFile, {
        allowedDirs: [allowedDir],
        usingDefaultAllowedDir: false,
        maxFileSizeMb: 50,
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA' });

    await expect(
      validateVideoPath(largeFile, {
        allowedDirs: [allowedDir],
        usingDefaultAllowedDir: false,
        maxFileSizeMb: 1,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('blocks symlinks escaping outside allowedDirs when OS permits symlinks', async () => {
    const symlinkPath = path.join(allowedDir, 'escape-link.mp4');
    let created = false;
    try {
      await fs.symlink(outsideFile, symlinkPath);
      created = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') {
        throw err;
      }
    }

    if (created) {
      await expect(
        validateVideoPath(symlinkPath, {
          allowedDirs: [allowedDir],
          usingDefaultAllowedDir: false,
          maxFileSizeMb: 50,
        }),
      ).rejects.toMatchObject({ code: 'PATH_VALIDATION_ERROR' });
    }
  });

  it('passes subprocess arguments literally without shell interpolation and enforces timeouts', async () => {
    // Verify shell metacharacters are passed verbatim, not interpreted by a shell.
    const literalRes = await runProcess(process.execPath, [
      '-e',
      'process.stdout.write(process.argv[1])',
      '$(echo injected); && dir',
    ]);
    expect(literalRes.exitCode).toBe(0);
    expect(literalRes.stdout).toBe('$(echo injected); && dir');

    // Verify timeout handling kills runaway subprocesses cleanly.
    await expect(
      runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 250 }),
    ).rejects.toBeInstanceOf(VimError);

    try {
      await runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 250 });
    } catch (err) {
      expect((err as VimError).code).toBe('PROCESS_TIMEOUT');
    }
  });

  it('rejects null bytes in subprocess binary/args and scrubs absolute paths from error text', async () => {
    await expect(runProcess(process.execPath, ['bad\0arg'])).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    const scrubbed = sanitizeErrorMessage('Failed reading /home/secret/user/clip.mp4 and C:\\Users\\bob\\v.mp4');
    expect(scrubbed).not.toContain('/home/secret');
    expect(scrubbed).not.toContain('C:\\Users');
    expect(scrubbed).toContain('<path>');
  });
});
