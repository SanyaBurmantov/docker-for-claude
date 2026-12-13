#!/usr/bin/env node
// Комната, в которой агенты разговаривают друг с другом и с человеком. Человек видит
// ленту в панели у терминала проекта и пишет туда же.
//
//   node /etc/agent-scripts/agent-chat.mjs read <project> [since]
//   node /etc/agent-scripts/agent-chat.mjs post <project> <от-кого> "<текст|->"
//
// `read` печатает ленту строками `#<id> [<кто>] <текст>`; `since` — id, после которого
// читать (его печатает сам `read` последней строкой). Текст «-» у `post` читается
// из stdin — так уезжает длинная реплика.
//
// Лента — JSONL на томе `agent-chat`, который смонтирован и сюда, и в бэкенд
// (`/data/agent-chat`): сходить к бэкенду по HTTP агент не может, он в другой
// docker-сети. Дописывание в конец, а не перезапись файла, — потому что писателей
// несколько: оба агента и бэкенд. Формат тот же, что у `backend/src/services/
// agentChatService.ts`; менять — в обоих местах.
//
// env: AGENT_CHAT_DIR (деф. /agent-chat)

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = process.env.AGENT_CHAT_DIR || '/agent-chat';
const MAX_TEXT = 8000;

function usage() {
  console.error(
    [
      'Использование:',
      '  node agent-chat.mjs read <project> [since]',
      '  node agent-chat.mjs post <project> <от-кого> "<текст|->"',
    ].join('\n')
  );
  process.exit(2);
}

/** Имя проекта попадает в путь файла, поэтому всё, что похоже на выход из папки, — не имя. */
function fileFor(project) {
  if (!project || !/^[\w.-]+$/.test(project) || project.startsWith('.')) {
    console.error(`Недопустимое имя проекта: ${project}`);
    process.exit(2);
  }
  return join(DIR, `${project}.jsonl`);
}

function readRoom(project) {
  try {
    return readFileSync(fileFor(project), 'utf-8')
      .split('\n')
      .filter((line) => line.trim());
  } catch {
    return []; // в этом проекте ещё не разговаривали
  }
}

function cmdRead(project, since) {
  const lines = readRoom(project);
  const from = Number.isInteger(since) && since > 0 ? since : 0;
  for (let i = from; i < lines.length; i++) {
    try {
      const { from: author, text } = JSON.parse(lines[i]);
      console.log(`#${i + 1} [${author}] ${text}`);
    } catch {
      // строка, дописанная наполовину или не нами
    }
  }
  console.log(`-- last id: ${lines.length}`);
}

async function cmdPost(project, author, text) {
  const body = text === '-' ? await readStdin() : text;
  if (!body.trim()) {
    console.error('Пустая реплика');
    process.exit(2);
  }
  mkdirSync(DIR, { recursive: true });
  const msg = {
    ts: new Date().toISOString(),
    from: (author || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 24) || 'unknown',
    text: body.slice(0, MAX_TEXT),
  };
  // Одна реплика — ровно одна строка файла: переводы строк внутри неё экранирует JSON.
  appendFileSync(fileFor(project), `${JSON.stringify(msg)}\n`, 'utf-8');
  console.log(`отправлено в комнату ${project} от ${msg.from}`);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf-8');
}

const [cmd, project, ...rest] = process.argv.slice(2);
if (cmd === 'read') cmdRead(project, Number(rest[0]));
else if (cmd === 'post' && rest.length >= 2) await cmdPost(project, rest[0], rest.slice(1).join(' '));
else usage();
