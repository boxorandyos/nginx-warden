import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { NODE_BINARY_PATH, nodeMajor } from './runtime-plan';

const execFileAsync = promisify(execFile);

/** Version reported by the Node binary on disk, or null when it cannot be read. */
export async function readNodeBinaryVersion(binary = NODE_BINARY_PATH): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(binary, ['-v'], { timeout: 5_000 });
    const line = stdout.trim().split(/\s+/)[0] ?? '';
    if (nodeMajor(line) === null) return null;
    return line;
  } catch {
    return null;
  }
}
