#!/usr/bin/env node
// Комната, в которой агенты разговаривают друг с другом и с человеком. Человек видит
// ленту в панели у терминала проекта и пишет туда же.
//
//   node /etc/agent-scripts/agent-chat.mjs read <project> [since] [--last N] [--max CHARS]
//   node /etc/agent-scripts/agent-chat.mjs post <project> <от-кого> "<текст|->"
//
// `read` печатает ленту строками `#<id> [<кто>] <текст>`; `since` — id, после которого
// читать (его печатает сам `read` последней строкой), `--last N` — только N последних.
// Реплика длиннее `--max` (деф. 3000) обрезается со ссылкой на файл с полным текстом:
// агенту, который читает комнату в свой контекст, целая лента аудита (бывало 111 КБ)
// обходится дороже, чем один `cat` нужной реплики. Текст «-» у `post` читается из stdin.
//
// Длинная реплика (больше LONG_POST) у `post` целиком уходит в
// /workspace/<project>/.agents/room/<id>.md, а в ленту — её начало и путь. Формат
// строки ленты от этого не меняется: путь — часть текста, бэкенду знать о нём не надо.
//
// Лента — JSONL на томе `agent-chat`, который смонтирован и сюда, и в бэкенд
// (`/data/agent-chat`): сходить к бэкенду по HTTP агент не может, он в другой
// docker-сети. Дописывание в конец, а не перезапись файла, — потому что писателей
// несколько: оба агента и бэкенд. Формат тот же, что у `backend/src/services/
// agentChatService.ts`; менять — в обоих местах.
//
// env: AGENT_CHAT_DIR (деф. /agent-chat)

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkProject, ensureAgentsDir, readStdin } from './project-agents.mjs';

const DIR = process.env.AGENT_CHAT_DIR || '/agent-chat';
const MAX_TEXT = 8000;
const LONG_POST = 3000;
const DEFAULT_READ_MAX = 3000;

function usage() {
  console.error(
    [
      'Использование:',
      '  node agent-chat.mjs read <project> [since] [--last N] [--max CHARS]',
      '  node agent-chat.mjs post <project> <от-кого> "<текст|->"',
    ].join('\n')
  );
  process.exit(2);
}

const fileFor = (project) => join(DIR, `${checkProject(project)}.jsonl`);

/** Файл с полным текстом реплики. Имя выводится из самой реплики (время + автор), а не из
 *  её номера: номер известен только после дописывания в ленту, а файл нужен до него. */
function fullTextFile(project, msg) {
  return join(ensureAgentsDir(project, 'room'), `${msg.ts.replace(/[:.]/g, '-')}-${msg.from}.md`);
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

function cmdRead(project, { since = 0, last, max = DEFAULT_READ_MAX }) {
  const lines = readRoom(project);
  const from = Math.max(since, last ? lines.length - last : 0);
  for (let i = from; i < lines.length; i++) {
    let msg;
    try {
      msg = JSON.parse(lines[i]);
    } catch {
      continue; // строка, дописанная наполовину или не нами
    }
    let text = msg.text;
    if (text.length > max) {
      // Старые реплики и реплики человека из панели файла не имеют — кладём при чтении.
      const file = fullTextFile(project, msg);
      if (!existsSync(file)) writeFileSync(file, msg.text, 'utf-8');
      text = `${text.slice(0, max)}\n…обрезано, полностью: ${file}`;
    }
    console.log(`#${i + 1} [${msg.from}] ${text}`);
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
    text: body,
  };
  if (body.length > LONG_POST) {
    const file = fullTextFile(project, msg);
    writeFileSync(file, body, 'utf-8');
    const head = body.split('\n').slice(0, 12).join('\n').slice(0, 1000);
    msg.text = `${head}\n…целиком (${body.length} знаков): ${file}`;
  }
  msg.text = msg.text.slice(0, MAX_TEXT);
  // Одна реплика — ровно одна строка файла: переводы строк внутри неё экранирует JSON.
  appendFileSync(fileFor(project), `${JSON.stringify(msg)}\n`, 'utf-8');
  console.log(`отправлено в комнату ${project} от ${msg.from}`);
}

/** `[since] [--last N] [--max CHARS]` в любом порядке; неположительное число — как не заданное. */
function parseReadArgs(args) {
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    const flag = { '--last': 'last', '--max': 'max' }[args[i]];
    const value = Number(flag ? args[++i] : args[i]);
    if (!Number.isInteger(value) || value <= 0) continue;
    opts[flag || 'since'] = value;
  }
  return opts;
}

const [cmd, project, ...rest] = process.argv.slice(2);
if (cmd === 'read') cmdRead(project, parseReadArgs(rest));
else if (cmd === 'post' && rest.length >= 2) await cmdPost(project, rest[0], rest.slice(1).join(' '));
else usage();
