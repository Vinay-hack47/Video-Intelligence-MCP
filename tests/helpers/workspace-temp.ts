import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(THIS_DIR, '..', '..');
export const WORKSPACE_TMP_ROOT = path.join(PROJECT_ROOT, '.tmp-tests');

export async function createWorkspaceTempDir(prefix: string): Promise<string> {
  await fs.mkdir(WORKSPACE_TMP_ROOT, { recursive: true });
  return fs.mkdtemp(path.join(WORKSPACE_TMP_ROOT, `${prefix}-`));
}

export async function removeDirSafe(dirPath: string): Promise<void> {
  await fs.rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
}
