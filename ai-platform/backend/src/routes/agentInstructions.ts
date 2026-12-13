import { Router } from 'express';
import fs from 'fs/promises';
import path from 'path';

/**
 * Общие положения: the one instructions file every agent reads in every project
 * (see claude-container/scripts/entrypoint.sh). The agent container mounts the
 * folder read-only; the backend is the only writer.
 */
const DIR = process.env.AGENT_INSTRUCTIONS_DIR || '/agent-instructions';
const FILE = path.join(DIR, 'AGENTS.md');
const MAX_LENGTH = 100_000;

const router = Router();

router.get('/', async (_req, res) => {
  try {
    res.json({ content: await fs.readFile(FILE, 'utf-8') });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return res.json({ content: '' });
    res.status(500).json({ error: (err as Error).message });
  }
});

router.put('/', async (req, res) => {
  const { content } = req.body ?? {};
  if (typeof content !== 'string' || content.length > MAX_LENGTH) {
    return res.status(400).json({ error: 'content must be a string under 100 000 characters' });
  }
  try {
    // Rename over the real file so an agent starting mid-write never reads half of it.
    const tmp = `${FILE}.tmp`;
    await fs.writeFile(tmp, content, 'utf-8');
    await fs.rename(tmp, FILE);
    res.status(204).end();
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

export default router;
