import fs from 'fs/promises';
import path from 'path';

/**
 * Комната, в которой агенты разговаривают друг с другом и с человеком: Claude Code
 * зовёт Codex обсудить задачу, человек читает их переписку в панели у терминала и
 * вставляет свою реплику.
 *
 * Хранилище — один JSONL на проект, дописываемый в конец. Паттерн `metadataService`
 * (tmp→rename) здесь не годится именно потому, что писателей несколько и они в разных
 * контейнерах: бэкенд пишет реплики человека, агенты — свои, каждый своим процессом.
 * Перезапись файла целиком затирала бы чужие строки, а `O_APPEND` одной короткой
 * строкой — нет. По той же причине это **отдельный том, смонтированный дважды**
 * (как `screenshots`): агент не может сходить к бэкенду по HTTP — он в другой
 * docker-сети, — зато видит ту же папку. Формат читает и пишет ещё и
 * `scripts/agent-chat.mjs` внутри контейнера агента; менять его — в обоих местах.
 */
const DATA_DIR = process.env.DATA_DIR || '/data';
const STORE_DIR = path.join(DATA_DIR, 'agent-chat');

/** Где та же папка видна агенту (см. docker-compose) — путь для его команд. */
const AGENT_DIR = process.env.AGENT_CHAT_DIR || '/agent-chat';

/** Длиннее одной реплики в чате не бывает; обрезка защищает файл от вставленного лога. */
const MAX_TEXT = 8000;

export interface ChatMessage {
  /** Номер строки в файле, 1-based: дописывание в конец не двигает прежние, поэтому
   *  по нему же работает `since` и у панели, и у агента. */
  id: number;
  ts: string;
  /** Кто написал: `user` — человек, иначе имя агента (`claude`, `codex`, `agy`…). */
  from: string;
  text: string;
}

export function roomPathOf(project: string): string {
  return `${AGENT_DIR}/${project}.jsonl`;
}

function fileFor(project: string): string {
  return path.join(STORE_DIR, `${project}.jsonl`);
}

/** Имя автора попадает в UI и в ленту, поэтому из него остаётся только то, что
 *  годится в идентификатор — остальное стало бы мусором в чужих строках. */
function safeFrom(from: string): string {
  const clean = from.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 24);
  return clean || 'unknown';
}

export async function append(project: string, from: string, text: string): Promise<ChatMessage> {
  await fs.mkdir(STORE_DIR, { recursive: true });
  const msg = {
    ts: new Date().toISOString(),
    from: safeFrom(from),
    // Переводы строк внутри реплики сохраняются JSON-экранированием, так что одна
    // реплика — всегда ровно одна строка файла.
    text: text.slice(0, MAX_TEXT),
  };
  await fs.appendFile(fileFor(project), `${JSON.stringify(msg)}\n`, 'utf-8');
  // id известен только после чтения: между mkdir и append мог дописать кто-то ещё.
  const { messages } = await read(project);
  return messages[messages.length - 1] ?? { id: 1, ...msg };
}

export async function read(project: string, since = 0): Promise<{ messages: ChatMessage[]; lastId: number }> {
  let raw: string;
  try {
    raw = await fs.readFile(fileFor(project), 'utf-8');
  } catch {
    return { messages: [], lastId: 0 }; // в этом проекте ещё не разговаривали
  }

  const lines = raw.split('\n').filter((l) => l.trim());
  const messages: ChatMessage[] = [];
  lines.forEach((line, i) => {
    if (i < since) return;
    try {
      const parsed = JSON.parse(line) as Omit<ChatMessage, 'id'>;
      messages.push({ id: i + 1, ts: parsed.ts, from: parsed.from, text: parsed.text });
    } catch {
      // строка, дописанная наполовину или не нами — лента важнее одной реплики
    }
  });
  return { messages, lastId: lines.length };
}

/** Удаление проекта не должно оставлять его переписку на томе. */
export async function removeAll(project: string): Promise<void> {
  await fs.rm(fileFor(project), { force: true }).catch(() => {});
}
