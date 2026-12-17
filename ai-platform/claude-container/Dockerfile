FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
ENV TZ=UTC

# ubuntu:24.04 leaves LANG unset, so everything here runs in the C locale, where a
# byte above 0x7F is not a character. Typing "привет" at a bash prompt echoes back
# corrupted because readline mangles the leading byte of each multi-byte sequence.
# glibc ships C.UTF-8 built in, so no locales package or locale-gen is needed.
ENV LANG=C.UTF-8
ENV LC_ALL=C.UTF-8

RUN apt-get update && apt-get install -y \
    curl ca-certificates gnupg sudo git vim tmux \
    xz-utils gosu python3 \
    gnome-keyring libsecret-1-0 dbus-x11 \
    && rm -rf /var/lib/apt/lists/*

# Node.js 22
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && \
    apt-get install -y nodejs && \
    rm -rf /var/lib/apt/lists/*

# Claude Code CLI
RUN npm install -g @anthropic-ai/claude-code

# opencode: a second coding agent, so a project is not tied to one model vendor.
# It keeps its own auth per provider (`opencode auth login`) under the XDG dirs
# below, both of which are mounted as volumes in docker-compose.
RUN npm install -g opencode-ai

# Codex CLI (OpenAI): a third coding agent. Auth and sessions live in $CODEX_HOME,
# mounted as a volume in docker-compose.
RUN npm install -g @openai/codex

# Gemini CLI: a fourth coding agent next to Claude Code, opencode and Codex. It
# authenticates with GEMINI_API_KEY (passed in from .env) and keeps its state in
# /home/claude/.gemini, a volume like the rest.
RUN npm install -g @google/gemini-cli

# Antigravity CLI (`agy`): a fifth coding agent. Unlike the four above it is not an
# npm package — Google ships only a shell installer that drops a prebuilt binary in
# the installing user's ~/.local/bin, so the binary is moved to /usr/local/bin to be
# on every user's PATH. Why it is worth a fifth agent: it is the only one besides
# Claude Code with a streaming one-shot mode (`-p --output-format stream-json`) and
# a working resume, and on a Google AI Pro subscription it reaches frontier models
# the API key cannot. Without a subscription it still runs on the free plan's quota.
RUN curl -fsSL https://antigravity.google/cli/install.sh | bash && \
    install -m 755 "$(find /root/.local/bin /usr/local/bin ~/.local/bin -name agy -type f 2>/dev/null | head -1)" /usr/local/bin/agy && \
    agy --version

# /workspace is a bind mount, and a bind mount carries the host's numeric uid/gid
# straight through: a file written here as uid 0 is root-owned on the host too, and
# the host user cannot edit it (WebStorm reports "failed to change read-only status").
# Building `claude` with the host's ids makes ownership line up on both sides.
# ubuntu:24.04 ships its own `ubuntu` user squatting on uid 1000, so it goes first.
ARG HOST_UID=1000
ARG HOST_GID=1000

RUN if id ubuntu >/dev/null 2>&1; then userdel -r ubuntu; fi && \
    if ! getent group ${HOST_GID} >/dev/null; then groupadd -g ${HOST_GID} claude; fi && \
    useradd -m -u ${HOST_UID} -g ${HOST_GID} -s /bin/bash claude && \
    echo "claude:claude" | chpasswd && \
    usermod -aG sudo claude && \
    echo "claude ALL=(ALL) NOPASSWD:ALL" >> /etc/sudoers

# Playwright WebKit with its system libraries, so an agent can check a layout as
# Safari on iPhone renders it. The browser lives outside $HOME, where a rebuild
# would not bring it back. Owned by `claude` so a project pinned to another
# Playwright version can download its own build next to it.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npx -y playwright@1.64.1 install --with-deps webkit && \
    chown -R ${HOST_UID}:${HOST_GID} /ms-playwright && \
    rm -rf /var/lib/apt/lists/* /root/.npm

# Default opencode config with DashScope/Qwen provider. Lives in the image so that
# the first `docker compose up` initialises the empty `opencode-config` volume with it.
RUN mkdir -p /home/claude/.config/opencode
COPY opencode.json /home/claude/.config/opencode/opencode.json
# The same file where the entrypoint can still see it: the line above only seeds an
# empty volume, so an existing install would never learn about a provider or theme
# added later (see scripts/entrypoint.sh).
COPY opencode.json /etc/skel-opencode.json
RUN chown -R ${HOST_UID}:${HOST_GID} /home/claude/.config

# And for Gemini: without a settings file its first run stops on the auth/theme
# picker. Unlike the two above, the file
# is seeded by the entrypoint (see scripts/entrypoint.sh) — .gemini is a volume,
# so a copy made at build time would be hidden by the mount on every start.
COPY gemini-settings.json /etc/skel-gemini-settings.json

# Antigravity keeps its CLI settings under ~/.gemini/antigravity-cli/, i.e. inside
# the same `gemini-home` volume, so it is seeded by the entrypoint for the same
# reason. The seed pre-approves git: in headless mode (`-p`) there is nobody to
# answer an approval prompt, and an action that needs one is silently soft-denied.
COPY antigravity-settings.json /etc/skel-antigravity-settings.json

# Same trick for Codex: seeds the empty `codex-home` volume on first start.
RUN mkdir -p /home/claude/.codex
COPY codex-config.toml /home/claude/.codex/config.toml
RUN chown -R ${HOST_UID}:${HOST_GID} /home/claude/.codex

# Общий конфиг tmux: в нём живут все сессии агентов и шелла (см. комментарии в файле).
COPY tmux.conf /etc/tmux.conf

COPY scripts/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENV HOME=/home/claude

# Claude Code splits its state in two: the config dir (.credentials.json,
# settings.json, sessions) and $HOME/.claude.json (onboarding flag, account).
# Only the first sat on the claude-auth volume, so a rebuild wiped .claude.json
# and the CLI re-ran its first-run login wizard. Pointing the config dir at the
# volume puts both files inside it. docker exec inherits this from the image
# config, so the tmux server started by the backend picks it up too.
ENV CLAUDE_CONFIG_DIR=/home/claude/.claude

# Codex keeps auth.json, config.toml and its session logs in one directory. It is
# the default location, but naming it explicitly makes the volume mount obvious
# and carries into `docker exec`, hence into the tmux server the backend starts.
ENV CODEX_HOME=/home/claude/.codex

# The Antigravity binary lives in /usr/local/bin, which belongs to root, so its
# self-updater could not replace it anyway — and an agent that rewrites itself
# behind the image's back is not what a reproducible build wants.
ENV AGY_CLI_DISABLE_AUTO_UPDATE=true

# A fixed session-bus address, because `docker exec` inherits the image environment
# and nothing else: the entrypoint starts the bus here so that every later shell —
# the tmux server the backend spawns included — can reach the keyring `agy` logs in to.
ENV DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/agy-dbus

ENTRYPOINT ["/entrypoint.sh"]
