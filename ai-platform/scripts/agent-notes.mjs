#!/usr/bin/env node
// Общие заметки проекта для всех агентов: /workspace/<проект>/.agents/NOTES.md —
// решения владельца, что не предлагать, текущие замеры. Пишут агенты, читают все;
// delegate.mjs подклеивает файл к ТЗ исполнителя.
//
//   node /etc/agent-scripts/agent-notes.mjs add <project> <от-кого> "<текст|->"
//   node /etc/agent-scripts/agent-notes.mjs check <project>
//
// Своя память ведущего агента остаётся у него; сюда — только общая выжимка, и без
// секретов: файл уходит в промпт любого исполнителя. Поэтому `add` отказывает, если
// текст похож на секрет, а `check` проверяет файл целиком (его могли править и руками).

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { agentsPath, ensureAgentsDir, findSecret, readStdin } from './project-agents.mjs';

function usage() {
  console.error(
    [
      'Использование:',
      '  node agent-notes.mjs add <project> <от-кого> "<текст|->"',
      '  node agent-notes.mjs check <project>',
    ].join('\n')
  );
  process.exit(2);
}

async function cmdAdd(project, author, text) {
  const body = (text === '-' ? await readStdin() : text).trim();
  if (!body) usage();
  const secret = findSecret(body);
  if (secret) {
    console.error(`Отказ: строка ${secret.line} текста похожа на секрет (${secret.kind}). ` +
      'В NOTES.md — только имена переменных окружения.');
    process.exit(1);
  }
  const file = `${ensureAgentsDir(project)}/NOTES.md`;
  const header = existsSync(file) ? '' : '# Заметки проекта для агентов\n';
  const date = new Date().toISOString().slice(0, 10);
  appendFileSync(file, `${header}\n## ${date} · ${author || 'unknown'}\n\n${body}\n`, 'utf-8');
  console.log(`дописано в ${file}`);
}

function cmdCheck(project) {
  const file = agentsPath(project, 'NOTES.md');
  if (!existsSync(file)) return console.log(`${file}: нет файла`);
  const secret = findSecret(readFileSync(file, 'utf-8'));
  if (secret) {
    console.error(`${file}:${secret.line}: похоже на секрет (${secret.kind})`);
    process.exit(1);
  }
  console.log(`${file}: секретов не найдено`);
}

const [cmd, project, ...rest] = process.argv.slice(2);
if (cmd === 'add' && project && rest.length >= 2) await cmdAdd(project, rest[0], rest.slice(1).join(' '));
else if (cmd === 'check' && project) cmdCheck(project);
else usage();
