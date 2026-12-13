import { Router } from 'express';
import { execInContainer } from '../services/dockerService';

const router = Router();
const CONTAINER_NAME = process.env.CLAUDE_CONTAINER || 'ai-claude';

/**
 * Antigravity's model list is deliberately NOT a constant here, unlike the one in
 * `routes/gemini.ts`: which models an account reaches depends on its Google plan
 * (the free plan sees one, a paid Pro plan sees the frontier ones), and a plan can
 * lapse. Asking the CLI keeps the UI honest on whichever plan is in force today.
 */
let cache: { value: AntigravityStatus; ts: number } | null = null;
const CACHE_MS = 60_000;

export interface AntigravityStatus {
  installed: boolean;
  /** Model identifiers `agy models` reports for this account; empty when it is not signed in. */
  models: string[];
  /** Whatever `agy usage --json` reports — the shape is the CLI's, not ours. */
  usage: unknown;
  /** Set when the CLI is installed but refused to answer, e.g. "authentication required". */
  error: string | null;
}

/**
 * `agy models` prints one identifier per line, but also headings and notes around
 * them that are not models. A slug is lowercase, dotted/dashed and never contains
 * spaces, so anything with a space is dropped rather than guessed at.
 */
function parseModels(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[a-z0-9][a-z0-9./-]*$/i.test(line));
}

async function readStatus(): Promise<AntigravityStatus> {
  let version = '';
  try {
    version = (await execInContainer(CONTAINER_NAME, 'agy --version 2>/dev/null || true')).trim();
  } catch {
    // Container down — the same as not installed, as far as the page is concerned.
  }
  if (!version) return { installed: false, models: [], usage: null, error: null };

  // Both commands fail when nobody has signed in yet; stderr carries the reason and
  // is kept, because "authentication required" is exactly what the page should show.
  let models: string[] = [];
  let error: string | null = null;
  try {
    const out = await execInContainer(CONTAINER_NAME, 'agy models 2>&1');
    models = parseModels(out);
    if (!models.length) error = out.trim().slice(0, 300) || null;
  } catch (err) {
    error = String(err).slice(0, 300);
  }

  let usage: unknown = null;
  try {
    usage = JSON.parse(await execInContainer(CONTAINER_NAME, 'agy usage --json 2>/dev/null'));
  } catch {
    // Older builds have no `--json` on usage, and an unauthenticated one has no
    // usage at all. Neither is worth failing the endpoint over.
  }

  return { installed: true, models, usage, error };
}

router.get('/status', async (_req, res) => {
  if (cache && Date.now() - cache.ts < CACHE_MS) {
    res.json(cache.value);
    return;
  }
  const value = await readStatus();
  cache = { value, ts: Date.now() };
  res.json(value);
});

export default router;
