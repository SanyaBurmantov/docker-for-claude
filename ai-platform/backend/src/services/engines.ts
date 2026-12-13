import { spawn } from 'child_process';
import { streamClaude } from './claudeQuery';
import { streamGemini } from './geminiQuery';
import { EXEC_USER_ARGS, UTF8_EXEC_ENV } from './dockerService';

export type EngineId = 'claude' | 'opencode' | 'codex' | 'gemini' | 'antigravity';
export interface ExecutorRef {
  engine: EngineId;
  model: string;
}
export type Role = 'manager' | 'analyst' | 'executor' | 'tester' | 'reviewer';

/**
 * Unified interface every one-shot engine query goes through, so callers never
 * branch on engine — only `runEngine` does.
 */
export interface EngineQuery {
  /** Project to run in; omitted for chat with no project context (cwd stays `/workspace`). */
  project?: string;
  prompt: string;
  systemPrompt: string;
  engine: ExecutorRef;
  /** Loop role, for callers that have one; `runEngine` itself does not branch on it. */
  role?: Role;
  allowedTools?: string;
  disallowedTools?: string;
  /** Codex and Antigravity: run without write access instead of the default full access. */
  readOnly?: boolean;
  sessionId?: string | null;
  /** True once `sessionId` already names a conversation this loop started earlier. */
  resumeSession?: boolean;
  timeoutMs: number;
}

export interface EngineHandlers {
  onText(t: string): void;
  onError(m: string): void;
  onDone(): void;
}

const CONTAINER_NAME = process.env.CLAUDE_CONTAINER || 'ai-claude';

/**
 * `opencode run --format json` dumps raw internal events with no schema
 * documented anywhere in this repo — only a note that the command itself was
 * exercised by hand and works. This walks every parsed line for a plausible
 * text field and keeps the LAST one found, on the assumption that later
 * events supersede earlier ones (a growing transcript or a delta either way).
 * Needs checking against a real run before leaning on it beyond the cheap/
 * trivial executor slot it's used for today.
 */
function firstStringField(obj: unknown, keys: string[], depth = 0): string | null {
  if (depth > 4 || !obj || typeof obj !== 'object') return null;
  const rec = obj as Record<string, unknown>;
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim()) return v;
  }
  // The field may live under a schema-specific wrapper such as Codex's
  // `item`. Walk every value, while still only accepting the text-like keys
  // above as the result.
  for (const value of Object.values(rec)) {
    const nested = firstStringField(value, keys, depth + 1);
    if (nested) return nested;
  }
  return null;
}

const OPENCODE_TEXT_KEYS = ['text', 'content', 'message', 'delta', 'output'];

/** Codex `exec --json` prints the same shape of thing: one JSON event per line. */
export function extractJsonlText(stdout: string): string {
  const candidates: string[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const text = firstStringField(obj, OPENCODE_TEXT_KEYS);
    if (text) candidates.push(text);
  }
  // Nothing parsed as JSON — the CLI may have printed plain text instead.
  if (!candidates.length) return stdout.trim();
  return candidates[candidates.length - 1];
}

/**
 * Runs one of the container CLIs to completion and reports its last text event.
 * Neither opencode nor codex streams into our SSE frames — the whole answer
 * arrives at once when the process exits.
 */
function runContainerCli(
  bin: string,
  args: string[],
  q: EngineQuery,
  h: EngineHandlers,
  extraDockerArgs: string[] = [],
  extract: (stdout: string) => string = extractJsonlText
): () => void {
  const child = spawn('docker', [
    'exec',
    ...EXEC_USER_ARGS,
    '-w',
    q.project ? `/workspace/${q.project}` : '/workspace',
    ...UTF8_EXEC_ENV,
    ...extraDockerArgs,
    CONTAINER_NAME,
    bin,
    ...args,
  ]);

  let settled = false;
  const settle = (fn: () => void) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    fn();
  };
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    settle(() => h.onError(`${bin} не ответил за ${Math.round(q.timeoutMs / 1000)}с`));
  }, q.timeoutMs);

  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', (c: Buffer) => stdout.push(c));
  child.stderr.on('data', (c: Buffer) => stderr.push(c));

  child.on('error', (err: Error) => {
    settle(() => h.onError(`Cannot reach the Claude container: ${err.message}`));
  });

  child.on('close', (code: number | null) => {
    if (code !== 0) {
      const detail = Buffer.concat(stderr).toString('utf-8').trim();
      settle(() => h.onError(detail.slice(0, 500) || `${bin} exited with code ${code}`));
      return;
    }
    const text = extract(Buffer.concat(stdout).toString('utf-8'));
    settle(() => {
      if (text) h.onText(text);
      h.onDone();
    });
  });

  return () => {
    settled = true;
    clearTimeout(timer);
    child.kill('SIGKILL');
  };
}

export function opencodeRuntimeConfig(q: Pick<EngineQuery, 'readOnly' | 'disallowedTools'>): string | null {
  if (q.disallowedTools) return JSON.stringify({ permission: 'deny' });
  if (!q.readOnly) return null;
  return JSON.stringify({
    permission: {
      '*': 'deny',
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      lsp: 'allow',
    },
  });
}

/** No `--append-system-prompt` equivalent is documented for opencode, so the system prompt rides in the message itself. */
function runOpencode(q: EngineQuery, h: EngineHandlers): () => void {
  const fullPrompt = q.systemPrompt ? `${q.systemPrompt}\n\n${q.prompt}` : q.prompt;
  const args = ['run', fullPrompt, '--format', 'json', '-m', q.engine.model, '--auto'];
  if (q.sessionId) args.push('--session', q.sessionId);
  const runtimeConfig = opencodeRuntimeConfig(q);
  const extraDockerArgs = runtimeConfig ? ['-e', `OPENCODE_CONFIG_CONTENT=${runtimeConfig}`] : [];
  return runContainerCli('opencode', args, q, h, extraDockerArgs);
}

/**
 * Codex has no system-prompt flag either, so the prompt is merged the same way.
 * Sandbox off by default: the container already is the sandbox (see `codex-config.toml`),
 * and a one-shot query has nobody to answer an approval prompt. Chat asks for
 * `readOnly` instead — it only talks about the code, so it has no business editing it.
 * `q.sessionId` is ignored — codex names its own sessions and cannot be told an id.
 * An empty model means "whatever `config.toml` says".
 */
export function codexExecArgs(q: Pick<EngineQuery, 'prompt' | 'systemPrompt' | 'engine' | 'readOnly'>): string[] {
  const fullPrompt = q.systemPrompt ? `${q.systemPrompt}\n\n${q.prompt}` : q.prompt;
  return [
    'exec',
    '--json',
    '--skip-git-repo-check',
    ...(q.engine.model ? ['-m', q.engine.model] : []),
    // `--sandbox` belongs to `codex exec`; `-a` is a global Codex flag and is
    // rejected in this position. approval_policy already lives in config.toml.
    ...(q.readOnly ? ['-s', 'read-only'] : ['--dangerously-bypass-approvals-and-sandbox']),
    fullPrompt,
  ];
}

function runCodex(q: EngineQuery, h: EngineHandlers): () => void {
  return runContainerCli('codex', codexExecArgs(q), q, h);
}

/**
 * `agy -p --output-format json` answers with one envelope, documented as carrying
 * `response` (plus `conversation_id`, `status`, `usage`). `stream-json` exists too
 * and would stream like Claude does, but its per-step event shape is not documented,
 * so the whole answer is taken at once — as with opencode and codex.
 */
export function extractAgyText(stdout: string): string {
  try {
    const parsed = JSON.parse(stdout) as { response?: unknown; structured_output?: unknown };
    if (typeof parsed.response === 'string' && parsed.response.trim()) return parsed.response;
    if (parsed.structured_output !== undefined) return JSON.stringify(parsed.structured_output, null, 2);
  } catch {
    // Not one envelope after all — fall through to the line-by-line reader.
  }
  return extractJsonlText(stdout);
}

/**
 * No system-prompt flag is documented, so the prompt is merged as for the two above.
 * `q.sessionId` is ignored: `--conversation <id>` reopens a conversation but nothing
 * assigns an id to a fresh one, so the platform never learns the id it started.
 *
 * Permissions are the inverse of Codex's: headless `agy` cannot ask, and instead
 * silently soft-denies whatever would need approval. For a read-only query that is
 * exactly the wanted behaviour, so nothing is passed. For a full-access one the
 * approvals are skipped, on the same grounds as Codex — the container is the sandbox.
 */
export function agyExecArgs(q: Pick<EngineQuery, 'prompt' | 'systemPrompt' | 'engine' | 'readOnly'>): string[] {
  const fullPrompt = q.systemPrompt ? `${q.systemPrompt}\n\n${q.prompt}` : q.prompt;
  return [
    '-p',
    fullPrompt,
    '--output-format',
    'json',
    ...(q.engine.model ? ['--model', q.engine.model] : []),
    ...(q.readOnly ? [] : ['--dangerously-skip-permissions']),
  ];
}

function runAntigravity(q: EngineQuery, h: EngineHandlers): () => void {
  return runContainerCli('agy', agyExecArgs(q), q, h, [], extractAgyText);
}

export function runEngine(q: EngineQuery, h: EngineHandlers): () => void {
  switch (q.engine.engine) {
    case 'claude':
      return streamClaude(
        {
          projectName: q.project,
          prompt: q.prompt,
          systemPrompt: q.systemPrompt,
          model: q.engine.model,
          timeoutMs: q.timeoutMs,
          allowedTools: q.allowedTools,
          disallowedTools: q.disallowedTools,
          ...(q.sessionId ? { sessionId: q.sessionId, resumeSession: Boolean(q.resumeSession) } : {}),
        },
        h
      );
    case 'opencode':
      return runOpencode(q, h);
    case 'codex':
      return runCodex(q, h);
    case 'gemini':
      // Text-only: no tools, no container — used only for text-in/text-out roles.
      return streamGemini({ prompt: q.prompt, systemPrompt: q.systemPrompt, timeoutMs: q.timeoutMs }, h);
    case 'antigravity':
      return runAntigravity(q, h);
  }
}
