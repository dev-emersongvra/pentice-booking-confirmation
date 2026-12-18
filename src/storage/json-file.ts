import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, rm } from 'node:fs/promises';

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

export async function loadJson<T>(
  file: string, label: string, empty: T, parse: (value: unknown) => T,
): Promise<T> {
  let contents: string;
  try {
    contents = await readFile(file, 'utf8');
  } catch (error: unknown) {
    if (isNotFound(error)) {
      // readFile also returns ENOENT for a dangling symlink. Only an absent entry can start empty.
      try {
        await lstat(file);
      } catch (entryError: unknown) {
        if (isNotFound(entryError)) return empty;
        throw new Error(`Unable to read ${label} persistence file: ${file}`, { cause: entryError });
      }
    }
    throw new Error(`Unable to read ${label} persistence file: ${file}`, { cause: error });
  }

  try {
    return parse(JSON.parse(contents));
  } catch (error: unknown) {
    throw new Error(`Invalid ${label} persistence file: ${file}`, { cause: error });
  }
}

export async function commitJson(file: string, state: unknown): Promise<void> {
  const tempFile = `${file}.tmp.${randomUUID()}`;
  const handle = await open(tempFile, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(state), 'utf8');
    } finally {
      await handle.close();
    }
    await rename(tempFile, file);
  } catch (error: unknown) {
    await rm(tempFile, { force: true }).catch(() => undefined);
    throw error;
  }
}

export class MutationQueue {
  private tail = Promise.resolve();

  run<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.tail.then(operation);
    this.tail = pending.then(() => undefined, () => undefined);
    return pending;
  }
}
