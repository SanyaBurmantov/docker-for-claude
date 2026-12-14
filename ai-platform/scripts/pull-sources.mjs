#!/usr/bin/env node
// Выгрузка источников данных проекта по описанию в /workspace/<проект>/.agents/sources.json.
//
//   node /etc/agent-scripts/pull-sources.mjs <project>
//
// Источник с полем `pull` — это папка (`kind: "file-dir"`), которую наполняет команда
// проекта: скрипт создаёт папку и запускает `sh -c "<pull>"` в корне проекта с
// SOURCE_DIR=<path> и DATE=<ГГГГ-ММ-ДД>, а куда и в каком формате писать, решает сама
// команда. Так скрипт ничего не знает ни о проекте, ни о том, откуда данные (ssh, curl,
// API). Секреты команда берёт из переменных окружения и файлов вне репозитория
// (например /secrets/<project>/) — в sources.json только их имена.
//
// Запускать по cron (на хосте — через `docker exec ai-claude node …`) или руками.
// Пример:
//   [{ "name": "prod-logs", "kind": "file-dir", "path": "/data/<project>/logs",
//      "pull": "ssh -i \"$PROD_SSH_KEY_FILE\" deploy@host 'cat /var/log/app.log' > \"$SOURCE_DIR/$DATE.log\"" }]

import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { agentsPath, projectDir, readJson } from './project-agents.mjs';

const project = process.argv[2];
if (!project) {
  console.error('Использование: node pull-sources.mjs <project>');
  process.exit(2);
}

const file = agentsPath(project, 'sources.json');
const sources = readJson(file, []).filter((s) => s.pull);
if (!sources.length) console.log(`${file}: источников с pull нет`);

let failed = 0;
for (const s of sources) {
  if (s.kind !== 'file-dir' || !s.path) {
    console.error(`${s.name}: pull бывает только у kind "file-dir" с path`);
    failed++;
    continue;
  }
  mkdirSync(s.path, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  const res = spawnSync('sh', ['-c', s.pull], {
    cwd: projectDir(project),
    stdio: 'inherit',
    env: { ...process.env, SOURCE_DIR: s.path, DATE: date },
  });
  console.log(`${s.name}: ${res.status === 0 ? 'ok' : `ошибка (код ${res.status})`}`);
  if (res.status !== 0) failed++;
}
process.exit(failed ? 1 : 0);
