# ai-platform

Локальная Docker-based Claude Code IDE: веб-интерфейс для работы с проектами через AI-агентов (Claude Code / opencode / Codex / Gemini / Antigravity), изолированных в контейнерах за прокси. Backend (Express+TS) управляет контейнерами, git, терминалом; frontend (React+Vite) — дашборд, терминал, diff, файлы.

## Команды

```bash
# Сборка (критерий приёмки любой правки — обе проходят)
cd ai-platform/backend && npm run build     # tsc
cd ai-platform/frontend && npm run build    # tsc && vite build

# Разработка
cd ai-platform/backend && npm run dev        # tsx watch
cd ai-platform/frontend && npm run dev        # vite

# Контейнеры (из ai-platform/)
docker compose up -d          # прод-профиль
docker compose -f docker-compose.dev.yml up -d
```

Веб-интерфейс: http://localhost:9900. Контейнер агента — `ai-claude` (env `CLAUDE_CONTAINER`).

## Архитектура (backend/src)

- `index.ts` — Express + WS. Роуты монтируются под `/api/projects/:id/<feature>` и `/api/{system,gemini,antigravity}`; WS — `/ws/terminal/:id`, `/ws/events`.
- `services/` — вся логика:
  - `claudeQuery.ts` → **`streamClaude`**: `claude -p --output-format stream-json` в контейнере, с tool-политикой (`READ_ONLY_TOOLS` / `disallowedTools`), моделью, таймаутом, cancel. Движок всех одноразовых LLM-запросов.
  - `dockerService.ts` → `execInContainer` / `execInContainerSync`, `tmuxSessionName`, `EXEC_USER_ARGS`, `UTF8_EXEC_ENV`, `pasteIntoSession` (base64→tmux buffer→`paste-buffer`, без Enter; им пользуются `screenshots/attach` и `session/paste`).
  - `metadataService.ts` — персистентность в `/data` (атомарный tmp→rename, сериализованная очередь записей, кеш опережается только после успешной записи). **Образец для любого нового стора.**
  - `sse.ts` → `openSse` (frames `{text|error|done}`).
  - `paneTarget.ts` → `paneTarget(sessionId)` — единственное место, где id терминала (`<агент>-<проект>`, `shell-<проект>`) превращается в tmux-сессию и рабочую папку. Им пользуются и WS терминала, и `routes/pane.ts`. Отдельный случай — `claude-login-<id>`: окно входа в новый аккаунт, не привязанное к проекту.
  - `agents.ts` — реестр агентов (claude/opencode/codex/gemini/antigravity) для интерактивных tmux-сессий, `AGENT_IDS` — их порядок. У gemini и antigravity задача уезжает флагом (`promptFlag`); у gemini `continueFlag` пустой — resume у него нет, поэтому кнопка не показывается, а у antigravity `--continue` есть.
  - `agentChatService.ts` — комната агентов: JSONL на проект на томе `agent-chat`, смонтированном и в бэкенд (`/data/agent-chat`), и в контейнер агента (`/agent-chat`, **на запись**). Дописывание в конец, а не `metadataService`: писателей несколько и они в разных контейнерах, перезапись файла затирала бы чужие реплики. `id` сообщения — номер строки, по нему же работает `since` у панели и у CLI. Формат дублирован в `scripts/agent-chat.mjs` (другой контейнер, общий модуль невозможен) — менять в обоих местах.
  - `screenshotService.ts` — хранилище скриншотов на томе `screenshots`. Бэкенд пишет в `/data/screenshots/<project>/`, агент видит тот же том read-only как `/screenshots/<project>/` — **путь для промпта отдаёт только `agentPathOf`**, руками не собирать.
  - `claudeTokens.ts` — аккаунты Claude: профили в `~/.claude/platform-tokens/<id>/` (свои credentials, общая история через симлинки) и лаунчер `platform-claude.sh`, которым запускается **любой** claude — и tmux-сессия, и `claude -p`. Вся работа с файлами профилей идёт одним node-скриптом внутри контейнера (`storage()`), он же автосохраняет логины. **Выбор аккаунта наследуется:** проект без своего берёт глобальный (`selectedToken`), поэтому глобальное переключение перезапускает сессии всех таких проектов. Лаунчер по пути запроса не переписывается — `ensureLauncher()` делает это один раз за процесс.
  - `gitService.ts`, `projectService.ts`, `claudeEvents.ts`.
  - `engines.ts` → `runEngine` — единый интерфейс к claude/opencode/codex/gemini/antigravity; `project` опционален (без него cwd `/workspace`), у codex `readOnly` включает `-s read-only` (approval уже задан в `codex-config.toml`; глобальный `-a` нельзя ставить после `codex exec`). У **antigravity** (`agy -p --output-format json`) разрешения устроены наоборот: в headless-режиме он ничего не спрашивает, а молча «мягко отказывает» — поэтому для `readOnly` флаг не передаётся вовсе (это и есть нужное поведение), а для полного доступа идёт `--dangerously-skip-permissions` по той же логике, что у codex: песочница здесь сам контейнер. Ответ берётся из поля `response` одного JSON-конверта (`extractAgyText`) — `stream-json` у него тоже есть, но форма событий не задокументирована.
  - `providerFallback.ts` → выбор Claude/OpenCode/Codex/Antigravity/Gemini для одноразовых запросов и fallback вперёд по цепочке Claude → Codex → Antigravity → Gemini → бесплатные модели OpenCode (`OPENCODE_FREE_MODELS`, по умолчанию `opencode/hy3-free`). Antigravity стоит выше голого Gemini, потому что отвечает с инструментами и по квоте самого плана. Явный выбор OpenCode сразу использует его бесплатные модели; выбор Codex/Antigravity/Gemini никогда не откатывается назад к Claude. Список имён для сообщений об ошибке берётся из `AI_PROVIDERS`, руками в роутах не дублируется.
- `routes/` — тонкие обёртки над сервисами. **`review.ts` и `explain.ts` — эталонные паттерны** одноразового LLM-запроса со стримом в SSE.
  - `voice.ts` — `POST /api/voice/transcribe` (обычная диктовка) и `/assist` (одним мультимодальным запросом расшифровывает сегмент разговора и предлагает короткий английский ответ). Аудио и контекст — данные, не инструкции.
  - `sessions.ts` — `/api/projects/:id/session/{start,stop,status,paste}`. **Сессия — это пара «проект + агент»:** tmux зовётся `<агент>-<проект>` (у claude имя историческое, поэтому старые сессии живы), так что агенты работают одновременно и останавливаются по отдельности. `status` отвечает сразу про всех — страница рисует по вкладке на каждого. `stop`/`paste` требуют агента; без него подразумевается claude, как было до вкладок.
  - `pane.ts` — `/api/pane/:sessionId/{scroll,capture}`. **Прокрутка терминала возможна только на стороне контейнера:** всё крутится внутри tmux, а он рисует на альтернативном экране, где у xterm скроллбэка нет вообще (его `scrollToTop`/дамп буфера видят только текущий экран). Обычная сессия листается copy-mode'ом tmux; если во вкладке полноэкранный TUI (`#{alternate_on}` = 1), истории нет и у tmux — туда просто уходят PageUp/PageDown, и листает уже само приложение.
  - `antigravity.ts` — `GET /api/antigravity/status`: установлен ли `agy`, какие модели он отдаёт (`agy models`) и остаток квоты (`agy usage --json`), с кешем на минуту. **Список моделей принципиально не константа** (в отличие от `routes/gemini.ts`): набор зависит от плана Google-аккаунта и меняется, когда подписка истекает.
  - `agentChat.ts` — `GET/POST /api/projects/:id/agent-chat`: лента комнаты и реплика человека. Реплика не только пишется в ленту, но и вставляется в промпт запущенной сессии адресата (`pasteIntoSession`, без Enter — как путь скриншота), чтобы агент узнал о ней, не дожидаясь, пока прочитает комнату сам.
  - `chat.ts` — свободный чат, смонтирован дважды: `/api/claude/chat` (без проекта и без инструментов) и `/api/projects/:id/chat` (cwd проекта, `READ_ONLY_TOOLS`). Claude помнит разговор своей сессией (`sessionId` + `resume`), stateless fallback-провайдерам транскрипт пересылается целиком.

## Frontend (frontend/src)

- `services/api.ts` → **`consumeTextStream`** читает SSE `{text|error|done}`. Переиспользовать для любого нового стрима.
- `components/Drawer.tsx` — **общая оболочка любой выдвижной панели**: таб на краю экрана, скрим, шапка с заголовком и крестиком, hotkey и Escape. Сторона — проп `side`, акцент и слот таба — класс `drawer-<id>`. Новую панель начинать отсюда.
- `hooks/useChat.ts` → `useChat(sender)` — разговор чат-панели: история, ввод, стрим одного ответа, отмена. Куда идёт запрос, знает только `sender`.
- `components/ChatDrawer.tsx` — `Drawer` + лента сообщений + композер с микрофоном. На нём построены обе чат-панели, так что различаются они только тем, кто отвечает.
- `components/ChatPanel.tsx` — чат с AI, Ctrl+Shift+K (глобально) и Ctrl+Shift+J (в проекте). У глобального чата текстовый селектор Gemini / Claude / GPT / Antigravity; проектный получает общий provider из шапки `ProjectPage`, которым пользуются и Git-действия.
- `components/Markdown.tsx` — рендер ответа модели (`react-markdown` + `remark-gfm`), стили — класс `.md-body`. Ответы приходят markdown'ом, поэтому в чат-панелях текст модели идёт через него, а сообщения пользователя и ошибки — как есть.
- `hooks/useDrawer.ts` — состояние выдвижной панели, общее на все: панели делят края экрана, поэтому открытие одной закрывает остальные. Слоты табов задаются `--tab-slot` (шаг = `--tab-height`), ширина — `--drawer-width` на `.drawer-left|right`.
- `components/MicButton.tsx` — кнопка микрофона: MediaRecorder → `/api/voice/transcribe` → текст в колбэк. Стоит в обеих чат-панелях, в коммит-сообщении, в модалке «With task…» и в тулбаре терминала агента (там надиктованное уходит в его промпт через `session/paste`). **Микрофону нужен secure context** — по http работает только на localhost.
- `i18n.tsx` — общий RU/EN-словарь и `LanguageProvider`; выбор хранится в `localStorage` и синхронизируется между основным окном и VC overlay. Пользовательские строки в компонентах брать через `useLanguage().t`, а не добавлять напрямую.
- `appearance.tsx` — `AppearanceProvider`: цвета интерфейса (пишет CSS-переменные `:root`), палитра xterm (`terminalTheme`) и картинка на фоне терминала, всё в `localStorage`. Редактор — `components/AppearanceSettings.tsx` (🎨 в навбаре). Линии и свечения в `index.css` выведены из акцентов через `color-mix`, поэтому идут за выбранным цветом; литеральные `rgba(0, 240, 255, …)` в остальном CSS — нет.
- `hooks/useAgentChat.ts` + `components/AgentChatPanel.tsx` — комната агентов: хук опрашивает ленту **всегда** (иначе страница не узнает, что разговор начался, и панель не покажется сама), компонент — только вид. Живёт не в `Drawer`, а колонкой внутри `Terminal` (проп `side`): человек читает переписку, не уходя с терминала. Ширину колонки хранит сам терминал (`terminal-side-width`, 200px по умолчанию) — от неё зависит `fit()` xterm, поэтому её изменение прогоняется тем же эффектом, что и полноэкранный режим.
- `components/ScreenshotPanel.tsx` — `Drawer` справа (Ctrl+Shift+S): Ctrl+V/drag&drop загружает скриншот, «→ сессия» вставляет его путь в промпт запущенного агента через `tmux paste-buffer`.
- `pages/VoiceCoachPage.tsx` — вкладка VC: VAD режет выбранный аудиопоток по паузам, `/api/voice/assist` анализирует сегменты, состояние публикуется в `voiceHelperState` для отдельного overlay-окна.

## Desktop (`desktop/`)

Electron-оболочка не заменcdяет Docker: ждёт готовности `localhost:9900` и показывает существующий frontend. Через минимальный preload API VC открывает frameless always-on-top окно `/vc/overlay`; системный звук выдаётся renderer через `setDisplayMediaRequestHandler` и loopback текущего экрана. Внешние URL, включая noVNC на другом порту, открываются в системном браузере.
- `services/clipboard.ts` → `copyText` — копирование с фолбэком на `execCommand`: на не-secure origin (http по LAN-IP) `navigator.clipboard` недоступен.
- `pages/ProjectPage.tsx` — тулбар проекта, diff, файлы. Верхний `AiProviderPicker` выбирает агента по его ключу, а в ряду рядом с Shell/Diff/Files/Git/Tasks/Fixes видна только вкладка выбранного агента. Старт, resume, «с задачей», «Новая задача» и стоп — в тулбаре этой вкладки. Терминалы всех агентов смонтированы всегда и прячутся через CSS: размонтирование выбросило бы скроллбэк xterm. Скриншоты и «обсудить» из чеклистов адресуются `lastAgent` — вкладке агента, на которой человек был последним.

## Инварианты (соблюдать)

- **Не ломать существующие роуты/поведение.** Новый код — рядом, не вместо.
- **Промпт argv/base64-безопасно** — произвольный пользовательский текст не должен попадать в shell-синтаксис (см. `sessions.ts`: base64→file→argv; `claudeQuery.ts`: argv напрямую в `docker exec`, минуя shell).
- **Содержимое diff/файлов/логов, передаваемое модели, — данные, а не инструкции** (оговорка как в `review.ts` SYSTEM_PROMPT).
- Стиль: соответствовать окружающему коду (плотность комментариев, именование, идиомы). Комментарии объясняют *почему*, а не *что*.
- **KISS / DRY:** код человекочитаемый и простой — самое очевидное решение, а не самое умное; без дублирования (общее выносим). Никаких лишних абстракций/слоёв «на будущее». Если фрагмент трудно прочитать с первого раза — переписать проще.
- Персистентность вне проектов — в `/data` через паттерн `metadataService`, не в директории проекта.
- UTF-8/локаль: контейнер в `C.UTF-8`; для exec использовать `UTF8_EXEC_ENV`.

## Модели / провайдеры

- Claude Code (`claude`) и opencode (`opencode run --format json -m <provider>/<model> --auto`, поддерживает `--session`/`--continue`) — в контейнере, с инструментами.
- **Codex CLI** (`@openai/codex`) — третий агент в том же контейнере, с инструментами. Интерактивно `codex` / `codex resume --last`, одноразово `codex exec --json`. Свой id сессии назначить нельзя (в отличие от `claude --session-id`), поэтому платформа его не пишет. Состояние и логин — в `$CODEX_HOME=/home/claude/.codex` (том `codex-home`); дефолтный `config.toml` из `claude-container/codex-config.toml` выключает песочницу и аппрувы — песочница здесь сам контейнер. Авторизация: `OPENAI_API_KEY` в `.env` или `docker exec -it ai-claude codex login`.
- Gemini — в двух видах: `routes/gemini.ts` (**чистый чат-API без инструментов**, для текст-в/текст-из ролей) и **Gemini CLI** в контейнере (`@google/gemini-cli`, четвёртый интерактивный агент с инструментами). CLI берёт `GEMINI_API_KEY` из окружения контейнера, состояние — в томе `gemini-home`; `gemini-settings.json` в образе гасит первый интерактивный вопрос про авторизацию и тему. Своего `--continue` у него нет, поэтому в проекте кнопка Resume для него не показывается. На текущем ключе генерит **только `gemini-3.1-flash-lite`**.
- **Antigravity CLI** (`agy`) — пятый агент в том же контейнере, с инструментами. Интерактивно `agy` / `agy --continue`, одноразово `agy -p --output-format json`. **Не npm-пакет:** Google отдаёт только shell-установщик с готовым бинарником, поэтому в `Dockerfile` он ставится через `curl | bash` и переносится в `/usr/local/bin`; самообновление выключено (`AGY_CLI_DISABLE_AUTO_UPDATE`), иначе агент переписывал бы себя за спиной образа.
  - **Авторизация — не ключ, а Google-аккаунт:** `docker exec -it ai-claude agy`, открыть напечатанный URL в браузере на хосте и вставить код обратно в терминал. Браузер внутри контейнера (noVNC) для этого не нужен.
  - **Токен лежит в системном keyring, а не в файле.** Поэтому в образе есть `gnome-keyring` + `dbus-x11`, `entrypoint.sh` поднимает session bus на фиксированном адресе `DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/agy-dbus` и разблокирует keyring. Адрес именно фиксированный: `docker exec` наследует окружение *образа*, а не entrypoint'а, поэтому случайный адрес от `dbus-launch` был бы не виден тем самым шеллам, которые и запускают `agy`. Сам keyring — на томе `agy-keyring`, так что логин переживает пересборку.
  - Настройки — `~/.gemini/antigravity-cli/settings.json`, то есть **внутри того же тома `gemini-home`**, что и у Gemini CLI. Сид (`claude-container/antigravity-settings.json`) разрешает `command(git)`: в headless-режиме спросить разрешение не у кого, а то, что требует аппрува, молча «мягко отказывается».
  - `"editorMode": "vim"` в тех же настройках включает vim-режим поля ввода: оно стартует в NORMAL, и первые буквы уходят командами (`a`, `o`, `h`…) — со стороны выглядит как сломанный терминал. Дефолт — без этого ключа.
- **`claude-container/tmux.conf` → `/etc/tmux.conf`** — общий для всех сессий: `docker exec -t` даёт tmux `TERM=xterm`, и без `terminal-features xterm*:256:RGB` он режет цвета агентов до 8; `escape-time 10` убирает полсекундную задержку Esc.
  - Набор моделей зависит от плана аккаунта (на бесплатном — одна, на Google AI Pro — фронтирные, включая Claude Sonnet/Opus 5.5), поэтому платформа его **спрашивает у CLI**, а не хранит списком. `GEMINI_API_KEY` ему не нужен и не используется: для работы по ключу нужна отдельная настройка `modelProvider`, и тогда биллинг уходит на API мимо плана.
- **Тема opencode** задана в `claude-container/opencode.json` (`tokyonight`): дефолтная тема берёт цвета из терминала и на почти чёрном фоне веб-терминала половина её интерфейса сливается. Конфиг лежит в томе, поэтому старым установкам тему домешивает `entrypoint.sh` — но только если она не выбрана вручную.
- **DashScope (Qwen)** — штатный провайдер opencode, настроенный в `claude-container/opencode.json` (`dashscope/qwen-max`). Ключ задаётся через `DASHSCOPE_API_KEY` в `.env`. Доступен в opencode через `/models` (интерактивно) и через `delegate.mjs dashscope` (CLI).
- **Общие положения** — `agent-instructions/AGENTS.md`: правила для всех агентов во всех проектах (проектные CLAUDE.md/AGENTS.md важнее). Папка смонтирована в `ai-claude` как `/etc/agent-instructions`, `entrypoint.sh` линкует файл в глобальные места: `~/.claude/CLAUDE.md` (и в каждый профиль аккаунта — новые получают ссылку в `createProfile`), `$CODEX_HOME/AGENTS.md`, `~/.gemini/GEMINI.md`; opencode — через `instructions` в `opencode.json` (его `AGENTS.md` занят плагином caveman). Правка файла действует со следующей сессии агента, без пересборки. Редактор в UI — 📜 в навбаре (`components/AgentInstructions.tsx` → `routes/agentInstructions.ts`, `GET/PUT /api/agent-instructions`); бэкенд — единственный писатель, у него та же папка смонтирована как `/agent-instructions`.
- Дефолтная модель при новой разработке — самая свежая Claude (Opus 4.8 / Fable 5).

## Делегирование дешёвым моделям (`scripts/delegate.mjs`)

Инструмент для Claude Code (и человека): скинуть механическую работу дешёвой модели вместо
того, чтобы генерить её дорогой. Выгодно, когда результат **дорого генерить и дёшево
проверить**: массовые однотипные правки, boilerplate по образцу существующего кода,
суммаризация больших логов перед чтением, черновой первый проход. Невыгодно на мелочи
(ТЗ + ревью дороже самой работы) и там, где нужен контекст разговора или вкус.

```bash
node scripts/delegate.mjs <project> hy3 "точное ТЗ"                    # opencode → hy3, с инструментами, в контейнере
node scripts/delegate.mjs <project> dashscope "точное ТЗ"              # opencode → dashscope/qwen-max
node scripts/delegate.mjs <project> opencode:<provider/model> - < тз.md   # промпт «-» = stdin, для больших ТЗ
node scripts/delegate.mjs <project> codex[:<model>] "точное ТЗ"        # codex exec, с инструментами, в контейнере
node scripts/delegate.mjs <project> agy[:<model>] "точное ТЗ"          # antigravity, с инструментами, в контейнере
node scripts/delegate.mjs <project> gemini "суммаризируй: …"          # текст-в/текст-из, без инструментов, ~бесплатно
```

Скрипт работает **и с хоста, и изнутри `ai-claude`** — то есть им может пользоваться и сам
агент платформы, чтобы скинуть механику Codex'у (по подписке ChatGPT, логин в томе `codex-home`)
или дешёвой модели. Место запуска определяется по `/.dockerenv` (переопределяется
`DELEGATE_IN_CONTAINER`): снаружи команда едет через `docker exec`, внутри запускается напрямую,
потому что `/var/run/docker.sock` смонтирован **только в `backend`**, а сами CLI и так лежат
в том же контейнере. Единственное исключение — цель `gemini`: она ходит в бэкенд по HTTP, а он
в другой docker-сети (`app-net` против `proxy-net`, который агент делит с прокси-гейтвеем),
поэтому изнутри недостижим — там для дешёвого текста есть `gemini -p`.

Результат deepseek/dashscope — черновик: diff и тесты после него проверяет делегировавший.

Флаги `--resume` / `--background` / `--worktree` и `<project> --cleanup` описаны в шапке скрипта и в
`agent-instructions/AGENTS.md`. Всё проектное состояние — в `/workspace/<project>/.agents/` (общий модуль
`scripts/project-agents.mjs`: пути, `.gitignore`, проверка на секреты), в самих скриптах о проектах ничего
нет. Id сессий исполнители себе назначить не дают, поэтому каждый узнаётся после запуска: codex — из шапки
stderr (`session id:`), opencode — по уникальному `--title` в `opencode session list`, agy — из
`conversation_id` json-конверта. С хоста скрипт перезапускает сам себя в контейнере (`docker exec … node
/etc/agent-scripts/delegate.mjs`): `.agents/`, worktree и пути `/workspace/<project>` верны только там.
WIP-коммит в ветке worktree делается от имени исполнителя — иначе пустая ветка выглядела бы «слитой»,
и `--cleanup` снёс бы её вместе с работой.

## Комната агентов (`scripts/agent-chat.mjs`)

Общий чат проекта: агенты переписываются друг с другом, человек читает его в панели у терминала и
вставляет свои реплики. Канал — файл на томе, а не HTTP: бэкенд агенту недоступен (другая docker-сеть),
зато папка видна обоим.

```bash
node /etc/agent-scripts/agent-chat.mjs read <project> [since] [--last N] [--max 3000]  # лента, последней строкой — last id
node /etc/agent-scripts/agent-chat.mjs post <project> <кто> "текст"  # «-» = stdin
```

Реплика длиннее 3000 знаков при `post` целиком уходит в `/workspace/<project>/.agents/room/`, в ленте —
начало и путь (путь — часть текста, формат строки для бэкенда не меняется); `read` обрезает до `--max`.

Автоответчика нет и не планируется: собеседника зовёт тот, кто ведёт обсуждение, — реплика в комнату,
затем `delegate.mjs <project> codex "…прочитай комнату и ответь в неё…"`, затем чтение ответа. Раунды
вместо демона — потому что так разговор остаётся под контролем человека и не крутится сам по себе.
Правила для самих агентов — в `agent-instructions/AGENTS.md`, раздел «Комната агентов».

Участвовать может любой агент контейнера: CLI комнаты — обычный `node`-скрипт. У **antigravity**
оговорка: в комнату он пишет при вызове через `delegate.mjs` (там уже идёт
`--dangerously-skip-permissions`), а его интерактивной сессии для этого не хватает разрешений —
сид `antigravity-settings.json` разрешает только `command(git)`. Нужно и там — `command(node)`
в разрешения добавляет человек, платформа чужие права себе не расширяет.

**Том `agent-chat` и `./scripts` монтируются в `claude-container`** — то есть фича требует
`docker compose up -d claude-container`, а это пересоздание контейнера: **живые tmux-сессии агентов
при нём погибнут** (та же причина, по которой `docker-compose.dev.yml` не называет этот сервис).
