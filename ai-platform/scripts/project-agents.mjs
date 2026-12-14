// Папка /workspace/<проект>/.agents/ — всё, что агенты знают о проекте между вызовами:
// id сессий исполнителей, итоги фоновых запусков, длинные реплики комнаты, общие заметки
// и описание источников данных. Песочница общая для всех проектов, поэтому проектное
// живёт здесь, в самом проекте, а не в скриптах. Модуль общий для delegate.mjs,
// agent-chat.mjs, agent-notes.mjs и pull-sources.mjs.
//
// env: WORKSPACE_DIR (деф. /workspace)

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const WORKSPACE = process.env.WORKSPACE_DIR || '/workspace';

/** Имя проекта попадает в пути, поэтому всё, что похоже на выход из папки, — не имя. */
export function checkProject(project) {
  if (!project || !/^[\w.-]+$/.test(project) || project.startsWith('.')) {
    console.error(`Недопустимое имя проекта: ${project}`);
    process.exit(2);
  }
  return project;
}

export const projectDir = (project) => join(WORKSPACE, checkProject(project));

/** Путь внутри .agents/ без создания — для чтения того, чего может и не быть. */
export const agentsPath = (project, ...parts) => join(projectDir(project), '.agents', ...parts);

/**
 * То же, но с созданием папок. При первом создании .agents/ уходит в .gitignore
 * проекта: там лежат id сессий и выгрузки, в репозитории им не место.
 */
export function ensureAgentsDir(project, ...parts) {
  const root = agentsPath(project);
  if (!existsSync(root)) {
    mkdirSync(root, { recursive: true });
    ignoreInGit(projectDir(project));
  }
  const dir = join(root, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function ignoreInGit(dir) {
  if (!existsSync(join(dir, '.git'))) return;
  const file = join(dir, '.gitignore');
  const current = existsSync(file) ? readFileSync(file, 'utf-8') : '';
  if (current.split('\n').some((line) => /^\/?\.agents\/?$/.test(line.trim()))) return;
  const sep = current && !current.endsWith('\n') ? '\n' : '';
  appendFileSync(file, `${sep}.agents/\n`, 'utf-8');
}

/** Метка времени для имён файлов: сортируется как строка и не содержит «:». */
export const stamp = (date = new Date()) => date.toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');

/** JSON из .agents/ или запасное значение, если файла нет. Битый файл — ошибка: молча
 *  потерять, скажем, id сессий хуже, чем остановиться и показать, где сломано. */
export function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch (err) {
    console.error(`Не разобрать ${path}: ${err.message}`);
    process.exit(1);
  }
}

const SECRET_PATTERNS = [
  ['приватный ключ', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['token=/password=…', /\b(token|password|passwd|secret|api[_-]?key)\s*[=:]\s*['"]?[^\s'"]{6,}/i],
  ['ключ sk-/ghp_/AKIA', /\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/],
];

/** Длинный base64 отличаем от git-sha и путей/URL: в нём перемешаны цифры и буквы обоих
 *  регистров, а «/» встречается редко — в пути он через каждые несколько символов. */
function looksLikeBase64Blob(line) {
  return (line.match(/[A-Za-z0-9+/]{40,}={0,2}/g) || []).some(
    (m) =>
      /\d/.test(m) && /[a-z]/.test(m) && /[A-Z]/.test(m) && Math.max(...m.split('/').map((s) => s.length)) >= 32
  );
}

/** Первая строка, похожая на секрет: { line, kind } или null. Значение не возвращаем —
 *  оно уедет в вывод, а смысл проверки как раз в том, чтобы секрет никуда не ушёл. */
export function findSecret(text) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const [kind, re] of SECRET_PATTERNS) {
      if (re.test(lines[i])) return { line: i + 1, kind };
    }
    if (looksLikeBase64Blob(lines[i])) return { line: i + 1, kind: 'длинный base64' };
  }
  return null;
}

export async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf-8');
}
