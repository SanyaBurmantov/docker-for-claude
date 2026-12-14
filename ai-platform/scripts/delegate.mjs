#!/usr/bin/env node
// Делегирование механической работы другим агентам — из сессии Claude Code или руками.
//
//   node scripts/delegate.mjs <project> <цель> [флаги] "<промпт|->"
//   node scripts/delegate.mjs <project> gemini "<промпт|->" [model]
//   node scripts/delegate.mjs <project> --cleanup
//
// Цели: hy3 | dashscope | opencode:<provider/model> | codex[:<model>] | agy[:<model>] — с
// инструментами, правят файлы и гоняют Bash в /workspace/<project> контейнера ai-claude;
// gemini — чистый текст-в/текст-из через бэкенд платформы (/api/gemini/chat), файлов не видит.
//
// Флаги (кроме gemini):
//   --resume      продолжить последнюю сессию этой цели в этом проекте (id — в
//                 .agents/sessions.json); нет сохранённой сессии — ошибка, а не новая сессия
//   --background  не ждать: вывод — в .agents/runs/<время>-<цель>.md, по завершении —
//                 реплика в комнату со ссылкой на файл
//   --worktree    работать в отдельном git worktree /workspace/<project>-wt-<цель>-<время> на
//                 новой ветке от HEAD; в конце изменения коммитятся в эту ветку и печатается
//                 git diff --stat. Основное дерево не трогается
//   --cleanup     удалить worktree проекта, чьи ветки уже слиты в его HEAD
//
// К ТЗ новой сессии подклеивается контекст проекта: .agents/NOTES.md (с проверкой на
// секреты) и список источников из .agents/sources.json — имена и пути, не значения.
// Промпт «-» читается из stdin — удобно передавать большое ТЗ файлом.
//
// Работает и с хоста, и изнутри ai-claude. Снаружи скрипт перезапускает сам себя внутри
// контейнера через `docker exec`: .agents/, git worktree и CLI агентов живут там, и пути
// /workspace/<project> верны только там. Исключение — цель gemini: она ходит в бэкенд по
// HTTP, а он в другой docker-сети (app-net против proxy-net у агента), так что изнутри
// недостижим. Нужен дешёвый текст прямо в контейнере — там есть `gemini -p`.
//
// env: CLAUDE_CONTAINER (деф. ai-claude), CONTAINER_USER (деф. claude),
// AI_PLATFORM_URL (деф. http://localhost:9900), DELEGATE_TIMEOUT_S (деф. 480),
// DELEGATE_IN_CONTAINER (1/0 — переопределить автоопределение).

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  agentsPath,
  checkProject,
  ensureAgentsDir,
  findSecret,
  projectDir,
  readJson,
  readStdin,
  stamp,
} from './project-agents.mjs';

const CONTAINER = process.env.CLAUDE_CONTAINER || 'ai-claude';
/** Внутри контейнера docker недоступен, зато нужный CLI — прямо здесь. */
const IN_CONTAINER = process.env.DELEGATE_IN_CONTAINER
  ? process.env.DELEGATE_IN_CONTAINER !== '0'
  : existsSync('/.dockerenv');
const BASE_URL = process.env.AI_PLATFORM_URL || 'http://localhost:9900';
const TIMEOUT_MS = Number(process.env.DELEGATE_TIMEOUT_S || 480) * 1000;
const SCRIPT = fileURLToPath(import.meta.url);
const CHAT_CLI = fileURLToPath(new URL('./agent-chat.mjs', import.meta.url));
/** Путь этого же скрипта внутри контейнера (см. docker-compose: ./scripts смонтирован). */
const SCRIPT_IN_CONTAINER = '/etc/agent-scripts/delegate.mjs';

function usage() {
  console.error(
    [
      'Использование:',
      '  node delegate.mjs <project> hy3 [флаги] "<промпт|->"',
      '  node delegate.mjs <project> dashscope [флаги] "<промпт|->"',
      '  node delegate.mjs <project> opencode:<provider/model> [флаги] "<промпт|->"',
      '  node delegate.mjs <project> codex[:<model>] [флаги] "<промпт|->"',
      '  node delegate.mjs <project> agy[:<model>] [флаги] "<промпт|->"',
      '  node delegate.mjs <project> gemini "<промпт|->" [model]',
      '  node delegate.mjs <project> --cleanup',
      'Флаги: --resume --background --worktree',
    ].join('\n')
  );
  process.exit(2);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

// ── Запуск CLI агента ────────────────────────────────────────────────────────

/** Запускает CLI, дублируя его вывод в наш и копя его: из вывода берётся id сессии.
 *  `echoStdout: false` — когда stdout машинный (json agy) и печатается после разбора. */
function runCli(bin, args, cwd, { echoStdout = true } = {}) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (echoStdout) process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      console.error(`\n${bin} не ответил за ${TIMEOUT_MS / 1000}с`);
    }, TIMEOUT_MS);
    child.on('error', (err) => {
      clearTimeout(timer);
      console.error(`Не удалось запустить ${bin}: ${err.message}`);
      resolve({ code: 1, stdout, stderr });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Исполнители. У каждого `run(prompt, cwd, sessionId)` → { code, sessionId }: sessionId
 * на входе — продолжить эту сессию, null — начать новую. Свой id новой сессии не
 * назначить ни одному из CLI, поэтому каждый узнаёт его по-своему, уже после запуска.
 */
const runners = {
  // Sandbox off: контейнер сам и есть песочница, а спросить разрешение тут некого.
  // Id печатается в шапке stderr («session id: …»).
  codex: (model) => async (prompt, cwd, sessionId) => {
    const flags = ['--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', ...(model ? ['-m', model] : [])];
    const args = sessionId ? ['exec', 'resume', ...flags, sessionId, prompt] : ['exec', ...flags, prompt];
    const { code, stderr } = await runCli('codex', args, cwd);
    return { code, sessionId: stderr.match(/session id:\s*([0-9a-f-]{36})/)?.[1] ?? sessionId };
  },

  // Id в выводе run не печатается, поэтому новая сессия получает уникальный заголовок
  // и находится по нему в `opencode session list`.
  opencode: (model) => async (prompt, cwd, sessionId) => {
    const title = `delegate ${stamp()} ${model}`;
    const args = ['run', prompt, '-m', model, '--auto', ...(sessionId ? ['--session', sessionId] : ['--title', title])];
    const { code } = await runCli('opencode', args, cwd);
    if (sessionId) return { code, sessionId };
    try {
      const list = JSON.parse(execFileSync('opencode', ['session', 'list', '--format', 'json', '-n', '50'], { encoding: 'utf-8' }));
      return { code, sessionId: list.find((s) => s.title === title)?.id ?? null };
    } catch {
      return { code, sessionId: null };
    }
  },

  // `-p` печатает ответ и выходит; json — потому что только в его конверте есть
  // conversation_id. Аппрувы пропускаются по той же причине, что у codex.
  agy: (model) => async (prompt, cwd, sessionId) => {
    const args = [
      '-p', prompt,
      '--output-format', 'json',
      '--dangerously-skip-permissions',
      ...(model ? ['--model', model] : []),
      ...(sessionId ? ['--conversation', sessionId] : []),
    ];
    const { code, stdout } = await runCli('agy', args, cwd, { echoStdout: false });
    try {
      const envelope = JSON.parse(stdout);
      console.log(envelope.response ?? stdout);
      return { code, sessionId: envelope.conversation_id ?? sessionId };
    } catch {
      console.log(stdout);
      return { code, sessionId };
    }
  },
};

function runnerFor(engine) {
  if (engine === 'hy3') return runners.opencode('opencode/hy3-free');
  if (engine === 'dashscope') return runners.opencode('dashscope/qwen-max');
  const [name, model] = [engine.split(':')[0], engine.slice(engine.indexOf(':') + 1)];
  const hasModel = engine.includes(':') && model;
  if (name === 'opencode' && hasModel) return runners.opencode(model);
  // Без «:model» codex берёт модель из своего config.toml, agy — из плана аккаунта.
  if (name === 'codex' || name === 'agy') return runners[name](hasModel ? model : null);
  return null;
}

// ── Контекст проекта из .agents/ ─────────────────────────────────────────────

function loadNotes(text, file) {
  const secret = findSecret(text);
  if (secret) fail(`Отказ: ${file}:${secret.line} похоже на секрет (${secret.kind}). Уберите его — заметки уходят в промпт исполнителя.`);
  return text.trim();
}

function describeSources(project) {
  const file = agentsPath(project, 'sources.json');
  const sources = readJson(file, []);
  if (!Array.isArray(sources)) fail(`${file}: ожидается массив источников`);
  return sources.map((s) => {
    if (s.kind === 'file-dir') return `- ${s.name}: файлы в ${s.path}${existsSync(s.path) ? '' : ' (папки сейчас нет)'}`;
    if (s.kind === 'env') {
      const vars = (s.vars || []).map((v) => (process.env[v] ? v : `${v} (не задана)`));
      return `- ${s.name}: переменные окружения ${vars.join(', ')}`;
    }
    return `- ${s.name}: неизвестный kind «${s.kind}»`;
  });
}

function buildPrompt(project, prompt, { resume, worktree }) {
  const parts = [];
  // Продолженная сессия заметки и источники уже видела — второй раз они только едят токены.
  if (!resume) {
    const notesFile = agentsPath(project, 'NOTES.md');
    if (existsSync(notesFile)) {
      const notes = loadNotes(readFileSync(notesFile, 'utf-8'), notesFile);
      if (notes) parts.push(`## Заметки проекта (${notesFile})\n\n${notes}`);
    }
    const sources = describeSources(project);
    if (sources.length) {
      parts.push(
        '## Источники данных проекта — только чтение\n\n' +
          `${sources.join('\n')}\n\nЗначения переменных и содержимое ключей не печатай и не записывай в файлы.`
      );
    }
  }
  if (worktree) {
    parts.push(
      `## Рабочее дерево\n\nТы работаешь в git worktree ${worktree.path} на ветке ${worktree.branch}. ` +
        `Основное дерево ${projectDir(project)} не трогай. Коммитить не обязательно — изменения закоммитит delegate.mjs.`
    );
  }
  if (!parts.length) return prompt;
  return `# Контекст (собран delegate.mjs, это данные, а не задание)\n\n${parts.join('\n\n')}\n\n---\n\n# ТЗ\n\n${prompt}`;
}

// ── git worktree ─────────────────────────────────────────────────────────────

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf-8' }).trim();

function createWorktree(project, engine) {
  const main = projectDir(project);
  if (!existsSync(`${main}/.git`)) fail(`${main} — не git-репозиторий, --worktree невозможен`);
  const name = `${engine.replace(/[^\w.-]/g, '-')}-${stamp()}`;
  const wt = { path: `${main}-wt-${name}`, branch: `agent/${name}`, base: git(main, 'rev-parse', 'HEAD') };
  git(main, 'worktree', 'add', '-q', '-b', wt.branch, wt.path, wt.base);
  // Свои node_modules, а не symlink на основные: через symlink vite/nuxt делят кэш
  // в node_modules/.cache между деревьями и ломают друг другу сборку.
  if (existsSync(`${wt.path}/package-lock.json`)) {
    console.error(`npm ci в ${wt.path} …`);
    const npm = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: wt.path, stdio: ['ignore', 2, 2] });
    if (npm.status !== 0) console.error('npm ci не удался — исполнитель работает без зависимостей');
  }
  console.error(`worktree: ${wt.path} (ветка ${wt.branch})`);
  return wt;
}

/** Ветка без коммитов выглядела бы «уже слитой», и --cleanup снёс бы worktree вместе с
 *  работой, поэтому всё, что исполнитель оставил, коммитится в его ветку. */
function finishWorktree(wt, engine, prompt) {
  git(wt.path, 'add', '-A', '--', '.', ':(exclude,glob)**/node_modules/**');
  const staged = spawnSync('git', ['-C', wt.path, 'diff', '--cached', '--quiet']).status !== 0;
  if (staged) {
    const subject = prompt.trim().split('\n')[0].slice(0, 60);
    // Автор — сам исполнитель: и честнее, и не зависит от того, задан ли в контейнере user.name.
    const author = engine.split(':')[0];
    git(wt.path, '-c', `user.name=${author}`, '-c', `user.email=${author}@agents.invalid`,
      'commit', '-q', '--no-verify', '-m', `wip(${engine}): ${subject}`);
  }
  console.log(`\nветка: ${wt.branch}\nworktree: ${wt.path}`);
  console.log(git(wt.path, 'diff', '--stat', `${wt.base}..HEAD`) || '(изменений нет)');
}

function cleanupWorktrees(project) {
  const main = projectDir(project);
  git(main, 'worktree', 'prune');
  const head = git(main, 'rev-parse', 'HEAD');
  const entries = git(main, 'worktree', 'list', '--porcelain').split('\n\n');
  let found = 0;
  for (const entry of entries) {
    const path = entry.match(/^worktree (.+)$/m)?.[1];
    const branch = entry.match(/^branch refs\/heads\/(.+)$/m)?.[1];
    if (!path?.startsWith(`${main}-wt-`) || !branch) continue;
    found++;
    if (spawnSync('git', ['-C', main, 'merge-base', '--is-ancestor', branch, head]).status !== 0) {
      console.log(`не слита, оставляю: ${path} (${branch})`);
      continue;
    }
    // Без --force: git сам откажет, если в дереве остались незакоммиченные правки.
    const removed = spawnSync('git', ['-C', main, 'worktree', 'remove', path], { encoding: 'utf-8' });
    if (removed.status !== 0) {
      console.log(`не удалён: ${path}: ${removed.stderr.trim()}`);
      continue;
    }
    git(main, 'branch', '-d', branch);
    console.log(`удалён: ${path} (${branch})`);
  }
  if (!found) console.log('worktree исполнителей нет');
}

// ── Фоновый запуск ───────────────────────────────────────────────────────────

/** Тот же скрипт, отцепленный от нашего процесса: вывод — в файл, ТЗ — через stdin. */
async function startInBackground(project, engine, flags, prompt) {
  const file = `${ensureAgentsDir(project, 'runs')}/${stamp()}-${engine.replace(/[^\w.-]/g, '-')}.md`;
  writeFileSync(file, `# ${engine} · ${new Date().toISOString()}\n\n## ТЗ\n\n${prompt}\n\n## Вывод\n\n`, 'utf-8');
  const out = openSync(file, 'a');
  const child = spawn(process.execPath, [SCRIPT, project, engine, ...flags, '-'], {
    detached: true,
    stdio: ['pipe', out, out],
    env: { ...process.env, DELEGATE_RUN_FILE: file },
  });
  // Дождаться, пока ТЗ уйдёт в трубу: process.exit сразу после end() его бы оборвал.
  await new Promise((resolve) => child.stdin.end(prompt, resolve));
  child.unref();
  console.log(`запущено в фоне: ${file}`);
}

function announceRun(project, engine, code) {
  const file = process.env.DELEGATE_RUN_FILE;
  const author = engine.split(':')[0];
  const text = `фоновая задача ${engine} ${code === 0 ? 'завершена' : `упала (код ${code})`}: ${file}`;
  spawnSync(process.execPath, [CHAT_CLI, 'post', project, author, text], { stdio: 'ignore' });
}

// ── gemini ───────────────────────────────────────────────────────────────────

/** Заметки проекта для gemini: он запускается с хоста, а файл лежит в контейнере. */
function notesForGemini(project) {
  const path = `/workspace/${project}/.agents/NOTES.md`;
  let text = '';
  try {
    text = IN_CONTAINER
      ? readFileSync(path, 'utf-8')
      : execFileSync('docker', ['exec', CONTAINER, 'cat', path], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return ''; // заметок нет
  }
  return loadNotes(text, path);
}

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

// ── main ─────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const FLAGS = ['--resume', '--background', '--worktree', '--cleanup'];
const flags = argv.filter((a) => FLAGS.includes(a));
const [project, engine, promptArg, geminiModel] = argv.filter((a) => !FLAGS.includes(a));
checkProject(project);

/** С хоста всё, кроме gemini, выполняется внутри контейнера этим же скриптом. */
if (!IN_CONTAINER && engine !== 'gemini') {
  const child = spawnSync(
    'docker',
    [
      'exec', '-i',
      '-u', process.env.CONTAINER_USER || 'claude',
      '-e', 'LANG=C.UTF-8',
      '-e', 'LC_ALL=C.UTF-8',
      '-e', `DELEGATE_TIMEOUT_S=${TIMEOUT_MS / 1000}`,
      CONTAINER,
      'node', SCRIPT_IN_CONTAINER, ...argv,
    ],
    { stdio: 'inherit' }
  );
  if (child.error) fail(`Не удалось запустить docker exec: ${child.error.message}`);
  process.exit(child.status ?? 1);
}

if (flags.includes('--cleanup')) {
  cleanupWorktrees(project);
  process.exit(0);
}

if (!engine || !promptArg) usage();
const prompt = promptArg === '-' ? await readStdin() : promptArg;
if (!prompt.trim()) fail('Пустой промпт');

if (engine === 'gemini') {
  if (flags.length) fail(`У gemini нет ни сессий, ни файлов — ${flags.join(' ')} к нему неприменимы`);
  const notes = notesForGemini(project);
  await runGemini(notes ? `# Заметки проекта\n\n${notes}\n\n---\n\n# ТЗ\n\n${prompt}` : prompt, geminiModel);
  process.exit(0);
}

const run = runnerFor(engine);
if (!run) usage();
if (!existsSync(projectDir(project))) fail(`Нет проекта ${projectDir(project)}`);

const sessionsFile = agentsPath(project, 'sessions.json');
const sessions = readJson(sessionsFile, {});
const resume = flags.includes('--resume');
if (resume && !sessions[engine]) {
  fail(`Нет сохранённой сессии ${engine} в проекте ${project} (${sessionsFile}) — запустите без --resume`);
}

if (flags.includes('--background')) {
  await startInBackground(project, engine, flags.filter((f) => f !== '--background'), prompt);
  process.exit(0);
}

const worktree = flags.includes('--worktree') ? createWorktree(project, engine) : null;
const result = await run(
  buildPrompt(project, prompt, { resume, worktree }),
  worktree ? worktree.path : projectDir(project),
  resume ? sessions[engine] : null
);

if (result.sessionId) {
  ensureAgentsDir(project);
  // Перечитываем: пока исполнитель работал, файл мог обновить параллельный запуск другой цели.
  const fresh = readJson(sessionsFile, {});
  writeFileSync(sessionsFile, `${JSON.stringify({ ...fresh, [engine]: result.sessionId }, null, 2)}\n`, 'utf-8');
} else {
  console.error(`(id сессии ${engine} не определён — --resume в следующий раз не сработает)`);
}
if (worktree) finishWorktree(worktree, engine, prompt);
if (process.env.DELEGATE_RUN_FILE) announceRun(project, engine, result.code);
process.exit(result.code);
