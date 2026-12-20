// Shared CSP sandbox server bootstrap for both E2E harnesses
// (test-playwright.mjs and test-playwright-webkit.mjs). The startup path —
// reuse-or-spawn, health check, wait — is identical across suites; keeping it
// in one module means a port/health-route change lands once instead of being
// mirrored by hand (a one-sided edit would leave one suite silently
// exercising a stale startup path).
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BASE_URL = 'http://localhost:3000';
const SERVER_PATH = path.join(__dirname, 'server.mjs');

async function isServerUp() {
  try {
    // Bounded probe: a listener that accepts connections but never responds
    // must not hang the harness — the catch maps the timeout to "not up",
    // so the wait loop fails fast (and startServerIfAbsent kills the child).
    const res = await fetch(`${BASE_URL}/`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForServer(timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isServerUp()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('CSP sandbox server did not start in time');
}

/**
 * Reuse a running sandbox server, or spawn one and wait for it. Returns the
 * child process when spawned (`null` when reusing) so the caller can kill it
 * in its finally block.
 */
export async function startServerIfAbsent() {
  if (await isServerUp()) {
    console.log(`Reusing an already-running CSP sandbox server on :3000`);
    return null;
  }
  console.log('Starting CSP sandbox server...');
  const child = spawn(process.execPath, [SERVER_PATH], { stdio: 'inherit' });
  try {
    await waitForServer();
  } catch (error) {
    // Never leak a spawned-but-unhealthy child: it would hold port 3000 and
    // a later run in the same job would "reuse" the half-started server
    // instead of failing fast. Kill and rethrow (the caller's finally only
    // sees a returned child, so the helper owns this cleanup).
    child.kill();
    throw error;
  }
  return child;
}
