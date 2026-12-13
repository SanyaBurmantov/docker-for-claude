#!/usr/bin/env node
// Делегирование механической работы дешёвым моделям — из сессии Claude Code или руками.
//
//   node scripts/delegate.mjs <project> hy3 "<промпт|->"
//   node scripts/delegate.mjs <project> dashscope "<промпт|->"
//   node scripts/delegate.mjs <project> opencode:<provider/model> "<промпт|->"
//   node scripts/delegate.mjs <project> codex[:<model>] "<промпт|->"
//   node scripts/delegate.mjs <project> agy[:<model>] "<промпт|->"
//   node scripts/delegate.mjs <project> gemini "<промпт|->" [model]
//
// hy3 / dashscope / opencode:* / codex / agy — tool-capable: правят файлы и гоняют Bash внутри контейнера
// ai-claude, в /workspace/<project>. gemini — чистый текст-в/текст-из через бэкенд
// платформы (/api/gemini/chat), файлов не видит.
//
// Промпт «-» читается из stdin — удобно передавать большое ТЗ файлом.
//
// Работает и с хоста, и изнутри ai-claude — там, где его запускает сам агент платформы,
// чтобы скинуть механику Codex'у (по подписке ChatGPT) или дешёвой модели. Изнутри
// обёртка `docker exec` не используется: сокет докера смонтирован только в backend, а
// сами CLI и так лежат в том же контейнере. Исключение — цель gemini: она ходит в
// бэкенд по HTTP, а он в другой docker-сети (app-net против proxy-net у агента), так
// что изнутри недостижим. Нужен дешёвый текст прямо в контейнере — там есть `gemini -p`.
//
// env: CLAUDE_CONTAINER (деф. ai-claude), CONTAINER_USER (деф. claude),
// AI_PLATFORM_URL (деф. http://localhost:9900), DELEGATE_TIMEOUT_S (деф. 480),
// DELEGATE_IN_CONTAINER (1/0 — переопределить автоопределение).

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const CONTAINER = process.env.CLAUDE_CONTAINER || 'ai-claude';
/** Внутри контейнера docker недоступен, зато нужный CLI — прямо здесь. */
const IN_CONTAINER = process.env.DELEGATE_IN_CONTAINER
  ? process.env.DELEGATE_IN_CONTAINER !== '0'
  : existsSync('/.dockerenv');
const BASE_URL = process.env.AI_PLATFORM_URL || 'http://localhost:9900';
const TIMEOUT_MS = Number(process.env.DELEGATE_TIMEOUT_S || 480) * 1000;

function usage() {
  console.error(
    [
      'Использование:',
    '  node scripts/delegate.mjs <project> hy3 "<промпт|->"',
    '  node scripts/delegate.mjs <project> dashscope "<промпт|->"',
    '  node scripts/delegate.mjs <project> opencode:<provider/model> "<промпт|->"',
    '  node scripts/delegate.mjs <project> codex[:<model>] "<промпт|->"',
    '  node scripts/delegate.mjs <project> agy[:<model>] "<промпт|->"',
    '  node scripts/delegate.mjs <project> gemini "<промпт|->" [model]',
    ].join('\n')
  );
  process.exit(2);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf-8');
}

/** Те же вызовы, что runOpencode/runCodex в backend/src/services/engines.ts, но с
 *  обычным текстовым выводом вместо json: потребитель здесь — человек или Claude Code.
 *  Снаружи команда едет через `docker exec`, изнутри — запускается как есть; локаль и
 *  рабочая папка в обоих случаях те же, поэтому поведение не зависит от места запуска. */
function runAgent(project, bin, args) {
  const cwd = `/workspace/${project}`;
  const stdio = ['ignore', 'inherit', 'inherit'];
  const child = IN_CONTAINER
    ? spawn(bin, args, { stdio, cwd, env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } })
    : spawn(
        'docker',
        [
          'exec',
          '-u', process.env.CONTAINER_USER || 'claude',
          '-e', 'LANG=C.UTF-8',
          '-e', 'LC_ALL=C.UTF-8',
          '-w', cwd,
          CONTAINER,
          bin, ...args,
        ],
        { stdio }
      );
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    console.error(`\n${bin} не ответил за ${TIMEOUT_MS / 1000}с`);
    process.exitCode = 1;
  }, TIMEOUT_MS);
  child.on('error', (err) => {
    clearTimeout(timer);
    console.error(
      IN_CONTAINER
        ? `Не удалось запустить ${bin}: ${err.message}`
        : `Не удалось запустить docker exec: ${err.message}`
    );
    process.exitCode = 1;
  });
  child.on('close', (code) => {
    clearTimeout(timer);
    if (process.exitCode === undefined) process.exitCode = code ?? 1;
  });
}

const runOpencode = (project, prompt, model) =>
  runAgent(project, 'opencode', ['run', prompt, '-m', model, '--auto']);

// Sandbox off: контейнер сам и есть песочница, а спросить разрешение тут некого.
const runCodex = (project, prompt, model) =>
  runAgent(project, 'codex', [
    'exec',
    '--skip-git-repo-check',
    '--dangerously-bypass-approvals-and-sandbox',
    ...(model ? ['-m', model] : []),
    prompt,
  ]);

// `-p` печатает ответ и выходит. Аппрувы пропускаются по той же причине, что у codex.
// Формат текстовый, а не json: здесь ответ читает человек (см. runAgent выше).
const runAgy = (project, prompt, model) =>
  runAgent(project, 'agy', [
    '-p',
    prompt,
    '--dangerously-skip-permissions',
    ...(model ? ['--model', model] : []),
  ]);

/** SSE-кадры бэкенда {text|error|done} — тот же формат, что читает consumeTextStream на фронте. */
async function runGemini(prompt, model) {
  const body = { messages: [{ role: 'user', text: prompt }], ...(model ? { model } : {}) };
  let res;
  try {
    res = await fetch(`${BASE_URL}/api/gemini/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    console.error(`Бэкенд платформы недоступен (${BASE_URL}): ${err.message}`);
    if (IN_CONTAINER) {
      console.error('Изнутри контейнера бэкенд в другой docker-сети. Дешёвый текст тут — `gemini -p "…"`.');
    }
    process.exit(1);
  }
  if (!res.ok || !res.body) {
    console.error(`HTTP ${res.status}: ${(await res.text().catch(() => res.statusText)).slice(0, 500)}`);
    process.exit(1);
  }

  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      let frame;
      try {
        frame = JSON.parse(line.slice(5));
      } catch {
        continue;
      }
      if (frame.text) process.stdout.write(frame.text);
      if (frame.error) {
        console.error(`\ngemini: ${frame.error}`);
        process.exit(1);
      }
    }
  }
  process.stdout.write('\n');
}

const [project, engine, promptArg, geminiModel] = process.argv.slice(2);
if (!project || !engine || !promptArg) usage();
if (!/^[\w.-]+$/.test(project)) {
  console.error(`Недопустимое имя проекта: ${project}`);
  process.exit(2);
}

const prompt = promptArg === '-' ? await readStdin() : promptArg;
if (!prompt.trim()) {
  console.error('Пустой промпт');
  process.exit(2);
}

if (engine === 'gemini') await runGemini(prompt, geminiModel);
else if (engine === 'hy3') runOpencode(project, prompt, 'opencode/hy3-free');
else if (engine === 'dashscope') runOpencode(project, prompt, 'dashscope/qwen-max');
else if (engine.startsWith('opencode:') && engine.length > 'opencode:'.length)
  runOpencode(project, prompt, engine.slice('opencode:'.length));
// Без «:model» codex берёт модель из своего config.toml.
else if (engine === 'codex') runCodex(project, prompt, null);
else if (engine.startsWith('codex:') && engine.length > 'codex:'.length)
  runCodex(project, prompt, engine.slice('codex:'.length));
// Без «:model» agy берёт модель, которую даёт план аккаунта по умолчанию.
else if (engine === 'agy') runAgy(project, prompt, null);
else if (engine.startsWith('agy:') && engine.length > 'agy:'.length)
  runAgy(project, prompt, engine.slice('agy:'.length));
else usage();
