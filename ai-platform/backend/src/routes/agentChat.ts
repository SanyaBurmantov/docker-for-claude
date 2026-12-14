import { Router, type Request, type Response } from 'express';
import { pasteIntoSession, tmuxSessionName } from '../services/dockerService';
import { isValidProjectName } from '../services/projectService';
import { append, read, roomPathOf } from '../services/agentChatService';
import { DEFAULT_AGENT, isAgentId } from '../services/agents';

const router = Router({ mergeParams: true });
const CONTAINER_NAME = process.env.CLAUDE_CONTAINER || 'ai-claude';

/** Путь к CLI комнаты внутри контейнера агента (см. docker-compose: ./scripts смонтирован). */
const AGENT_CLI = '/etc/agent-scripts/agent-chat.mjs';

router.use((req, res, next) => {
  const id = (req.params as Record<string, string>).id;
  if (!id || !isValidProjectName(id)) {
    res.status(400).json({ error: 'Invalid project name' });
    return;
  }
  next();
});

router.get('/', async (req: Request<{ id: string }>, res: Response) => {
  try {
    const since = Number(req.query.since);
    res.json(await read(req.params.id, Number.isInteger(since) && since > 0 ? since : 0));
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

/**
 * Реплика человека в ту же ленту. Агент узнаёт о ней, когда читает комнату сам, но
 * ждать этого не надо: запущенной сессии реплика ещё и вставляется в промпт — тем же
 * способом, что и путь скриншота, то есть без Enter, чтобы человек (или сам агент)
 * дописал вокруг неё что нужно.
 */
router.post('/', async (req: Request<{ id: string }>, res: Response) => {
  try {
    const { text, agent } = (req.body ?? {}) as { text?: unknown; agent?: unknown };
    if (typeof text !== 'string' || !text.trim()) {
      res.status(400).json({ error: 'text is required' });
      return;
    }

    const message = await append(req.params.id, 'user', text.trim());

    // Перевод строки в промпте агента — это Enter, поэтому в подсказку реплика едет
    // одной строкой; полный текст агент всё равно возьмёт из комнаты.
    const target = isAgentId(agent) ? agent : DEFAULT_AGENT;
    const notified = await pasteIntoSession(
      CONTAINER_NAME,
      tmuxSessionName(req.params.id, target),
      `[чат #${message.id}] человек: ${message.text.replace(/\s+/g, ' ')} ` +
        `(комната: node ${AGENT_CLI} read ${req.params.id} --last 20; ответ: node ${AGENT_CLI} post ${req.params.id} <ты> "…") `
    );

    res.json({ message, notified, room: roomPathOf(req.params.id) });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

export default router;
