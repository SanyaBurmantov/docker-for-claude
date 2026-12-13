export interface Project {
  name: string
  path: string
  size: string
  hasGit: boolean
  lastActivity: string | null
  running: boolean
  favorite: boolean
  /** When the project page was last opened here; null if never. */
  lastOpened: string | null
}

export interface ContainerState {
  name: string
  state: string
  status: string
}

export interface SystemStatus {
  containers: ContainerState[]
  externalIp: string | null
  claudeAuth: boolean
  claudeVersion: string
}

export interface ClaudeEvent {
  ts: number
  type: 'notification' | 'stop'
  project: string
}

export type AgentId = 'claude' | 'opencode' | 'codex' | 'gemini' | 'antigravity'
export type AiProvider = AgentId

const AGENT_IDS: readonly AgentId[] = ['claude', 'opencode', 'codex', 'gemini', 'antigravity']

export function isAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && (AGENT_IDS as readonly string[]).includes(value)
}

export interface AgentInfo {
  id: AgentId
  label: string
  version: string
  /** Whether the agent can be handed a task on the command line. */
  supportsPrompt: boolean
  /** Whether the agent can reopen its previous conversation. */
  supportsContinue: boolean
}

export interface StartSessionOptions {
  mode?: 'continue'
  prompt?: string
  agent?: AgentId
}

export const NOVNC_PORT = 9901

export function novncUrl(): string {
  // resize=scale fits the 1920x1080 desktop into the window; reconnect survives container restarts.
  // noVNC will still prompt for the VNC password (VNC_PASSWORD in .env, default "claude").
  return `http://${window.location.hostname}:${NOVNC_PORT}/vnc.html?autoconnect=1&resize=scale&reconnect=1`
}

export interface FileItem {
  name: string
  path: string
  type: 'file' | 'directory'
  children?: FileItem[]
}

const BASE = ''

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${url}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  })
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText)
    throw new Error(`HTTP ${res.status}: ${text}`)
  }
  if (res.status === 204) return undefined as T
  if (res.headers.get('content-type')?.includes('application/json')) {
    return res.json()
  }
  return res.text() as T
}

/** `request` packs the response body into its message; routes that answer with a
 *  sentence for the user are read back out of it instead of a generic failure. */
export function errorMessage(err: unknown, fallback: string): string {
  const body = /\{[\s\S]*\}/.exec(err instanceof Error ? err.message : '')
  if (!body) return fallback
  try {
    const parsed = JSON.parse(body[0]) as { error?: unknown }
    return typeof parsed.error === 'string' && parsed.error ? parsed.error : fallback
  } catch { return fallback }
}

export function fetchProjects(): Promise<Project[]> {
  return request<Project[]>('/api/projects')
}

export function addProject(name: string, gitUrl?: string): Promise<Project> {
  return request<Project>('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name, gitUrl: gitUrl || undefined }),
  })
}

export function fetchSystemStatus(): Promise<SystemStatus> {
  return request<SystemStatus>('/api/system/status')
}

export interface ServerTime {
  /** The server's wall clock at the moment it answered. */
  iso: string
  /** IANA zone of the server, so the header renders its clock and not the viewer's. */
  timeZone: string
}

export function getServerTime(): Promise<ServerTime> {
  return request<ServerTime>('/api/system/time')
}

export function getProject(id: string): Promise<Project> {
  return request<Project>(`/api/projects/${id}`)
}

export function deleteProject(id: string): Promise<void> {
  return request<void>(`/api/projects/${id}`, { method: 'DELETE' })
}

/** Records the project as opened now, which is what the dashboard sorts on. */
export function markProjectOpened(id: string): Promise<{ lastOpened: string }> {
  return request<{ lastOpened: string }>(`/api/projects/${id}/open`, { method: 'POST' })
}

export function setProjectFavorite(id: string, favorite: boolean): Promise<{ favorite: boolean }> {
  return request<{ favorite: boolean }>(`/api/projects/${id}/favorite`, {
    method: 'PUT',
    body: JSON.stringify({ favorite }),
  })
}

/** Agents actually installed in the Claude container, newest status cached server-side. */
export function fetchAgents(): Promise<AgentInfo[]> {
  return request<{ agents: AgentInfo[] }>('/api/system/agents').then((r) => r.agents)
}

export function fetchFiles(id: string): Promise<FileItem[]> {
  return request<FileItem[]>(`/api/projects/${id}/files`)
}

export function fetchFileContent(id: string, path: string): Promise<string> {
  return request<string>(`/api/projects/${id}/files/${encodeURIComponent(path)}`)
}

export function saveFileContent(id: string, path: string, content: string): Promise<void> {
  return request<void>(`/api/projects/${id}/files/${encodeURIComponent(path)}`, {
    method: 'PUT',
    body: JSON.stringify({ content }),
  })
}

/** Общие положения: one instructions file shared by every agent and project. */
export async function fetchAgentInstructions(): Promise<string> {
  return (await request<{ content: string }>('/api/agent-instructions')).content
}

export function saveAgentInstructions(content: string): Promise<void> {
  return request<void>('/api/agent-instructions', { method: 'PUT', body: JSON.stringify({ content }) })
}

/** Checklists live in the project root so Claude can read and edit them too. */
export const TASKS_FILE = 'TASKS.md'
export const FIXES_FILE = 'FIXES.md'

/** Returns null when the project has no such file yet, as opposed to failing. */
export async function fetchChecklistFile(id: string, file: string): Promise<string | null> {
  const res = await fetch(`/api/projects/${id}/files/${encodeURIComponent(file)}`)
  if (res.status === 404) return null
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText)
    throw new Error(`HTTP ${res.status}: ${text}`)
  }
  return res.text()
}

export function saveChecklistFile(id: string, file: string, content: string): Promise<void> {
  return saveFileContent(id, file, content)
}

/** Reports back the agent it actually started, which may differ from the request. */
export function startSession(id: string, opts: StartSessionOptions = {}): Promise<{ sessionId: string; agent: AgentId }> {
  return request<{ sessionId: string; agent: AgentId }>(`/api/projects/${id}/session/start`, {
    method: 'POST',
    body: JSON.stringify(opts),
  })
}

export function stopSession(id: string, agent: AgentId): Promise<void> {
  return request<void>(`/api/projects/${id}/session/stop`, {
    method: 'POST',
    body: JSON.stringify({ agent }),
  })
}

export interface AgentSession {
  agent: AgentId
  /** Terminal id of this agent's tab — what the WebSocket attaches to. */
  sessionId: string
  running: boolean
}

export interface SessionStatus {
  sessions: AgentSession[]
  /** Whether any agent is running in this project. */
  running: boolean
  /** Agent the project was last opened with — the tab the page starts on. */
  lastAgent: AgentId
}

export function getSessionStatus(id: string): Promise<SessionStatus> {
  return request<SessionStatus>(`/api/projects/${id}/session/status`)
}

export function getTmuxBuffer(id: string): Promise<{ text: string }> {
  return request<{ text: string }>(`/api/projects/${id}/session/tmux-buffer`)
}

export function getGitStatus(id: string): Promise<{ text: string; branch: string }> {
  return request<{ status: string[]; branch: string }>(`/api/projects/${id}/git/status`).then((r) => ({
    text: r.status.join('\n'),
    branch: r.branch,
  }))
}

export function getGitDiff(id: string): Promise<string> {
  return request<{ diff: string[] }>(`/api/projects/${id}/git/diff`).then((r) => r.diff.join('\n'))
}

export function gitCommit(id: string, message: string): Promise<void> {
  return request<void>(`/api/projects/${id}/git/commit`, {
    method: 'POST',
    body: JSON.stringify({ message }),
  })
}

export function gitBranch(id: string, name: string): Promise<void> {
  return request<void>(`/api/projects/${id}/git/branch`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  })
}

export function gitRollback(id: string): Promise<void> {
  return request<void>(`/api/projects/${id}/git/rollback`, { method: 'POST' })
}

export function getGitLog(id: string): Promise<string[]> {
  return request<{ log: string[] }>(`/api/projects/${id}/git/log`).then((r) => r.log)
}

export function getGitShow(id: string, hash: string): Promise<string> {
  return request<{ diff: string[] }>(`/api/projects/${id}/git/show/${hash}`).then((r) => r.diff.join('\n'))
}

export function getGitBranches(id: string): Promise<{ branches: string[]; current: string }> {
  return request<{ branches: string[]; current: string }>(`/api/projects/${id}/git/branches`)
}

export function gitCheckout(id: string, name: string): Promise<string> {
  return request<{ output: string }>(`/api/projects/${id}/git/checkout`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  }).then((r) => r.output)
}

export function gitPull(id: string): Promise<string> {
  return request<{ output: string }>(`/api/projects/${id}/git/pull`, { method: 'POST' }).then((r) => r.output)
}

export function gitPush(id: string): Promise<string> {
  return request<{ output: string }>(`/api/projects/${id}/git/push`, { method: 'POST' }).then((r) => r.output)
}

/** Asks the selected provider for a one-line commit message describing the diff. */
export function generateCommitMessage(id: string, provider: AiProvider, signal?: AbortSignal): Promise<string> {
  return request<{ message: string }>(`/api/projects/${id}/commit-message`, {
    method: 'POST',
    body: JSON.stringify({ provider }),
    signal,
  }).then((r) => r.message)
}

export function fetchEvents(): Promise<ClaudeEvent[]> {
  return request<{ events: ClaudeEvent[] }>('/api/system/events').then((r) => r.events)
}

export function updateClaude(): Promise<string> {
  return request<{ version: string }>('/api/system/update-claude', { method: 'POST' }).then((r) => r.version)
}

export function saveGitCredentials(host: string, username: string, token: string): Promise<void> {
  return request<void>('/api/system/git-credentials', {
    method: 'POST',
    body: JSON.stringify({ host, username, token }),
  })
}

export function fetchContainerLogs(name: string): Promise<string> {
  return request<{ logs: string }>(`/api/system/logs/${name}`).then((r) => r.logs)
}

export function restartContainer(name: string): Promise<void> {
  return request<void>(`/api/system/restart/${name}`, { method: 'POST' })
}

export type FsAction = 'create-file' | 'mkdir' | 'rename' | 'delete'

export function fsAction(id: string, action: FsAction, relPath: string, newPath?: string): Promise<void> {
  return request<void>(`/api/projects/${id}/fs`, {
    method: 'POST',
    body: JSON.stringify({ action, path: relPath, newPath }),
  })
}

export function archiveUrl(id: string): string {
  return `/api/projects/${id}/archive`
}

export interface GeminiStatus {
  configured: boolean
  model: string
  models: string[]
  viaProxy: boolean
}

export interface GeminiMessage {
  role: 'user' | 'model'
  text: string
}

export function fetchGeminiStatus(): Promise<GeminiStatus> {
  return request<GeminiStatus>('/api/gemini/status')
}

/** Reads an SSE response of {text|error|done} frames, invoking onText per chunk. */
async function consumeTextStream(res: Response, onText: (chunk: string) => void): Promise<void> {
  if (!res.ok || !res.body) {
    const raw = await res.text().catch(() => res.statusText)
    let message = raw
    try {
      message = JSON.parse(raw).error ?? raw
    } catch {
      // non-JSON error body — show it as-is
    }
    throw new Error(message || `HTTP ${res.status}`)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break

    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''

    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload) continue

      const event = JSON.parse(payload) as { text?: string; error?: string; done?: boolean }
      if (event.error) throw new Error(event.error)
      if (event.text) onText(event.text)
    }
  }
}

/** Streams the reply, invoking onText for each chunk. Resolves when complete. */
export async function streamGeminiChat(
  messages: GeminiMessage[],
  model: string,
  onText: (chunk: string) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await fetch('/api/gemini/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages, model }),
    signal,
  })
  await consumeTextStream(res, onText)
}

export interface ChatStatus {
  model: string
  models: string[]
}

export type ChatEngine = AiProvider

/** Global chat has no project; the project one runs in that project's directory. */
function chatBase(projectId?: string): string {
  return projectId ? `/api/projects/${projectId}/chat` : '/api/claude/chat'
}

export function fetchChatStatus(projectId?: string): Promise<ChatStatus> {
  return request<ChatStatus>(`${chatBase(projectId)}/status`)
}

export interface ChatRequest {
  messages: GeminiMessage[]
  engine: ChatEngine
  model: string
  /** Claude keeps the history in this session; stateless providers re-read the transcript. */
  sessionId: string
  resume: boolean
}

export async function streamChat(
  projectId: string | undefined,
  body: ChatRequest,
  onText: (chunk: string) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await fetch(chatBase(projectId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  await consumeTextStream(res, onText)
}

/** Streams a 2-4 line summary of this project's commits made today. */
export async function streamDayLog(
  id: string,
  provider: AiProvider,
  onText: (chunk: string) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await fetch(`/api/projects/${id}/git/daylog?provider=${encodeURIComponent(provider)}`, { signal })
  await consumeTextStream(res, onText)
}

/** "what" describes the selection alone; "how" lets Claude read the project. */
export type ExplainMode = 'what' | 'how'

export interface ExplainRequest {
  mode: ExplainMode
  code: string
  file?: string
  hunk?: string
  provider?: AiProvider
}

/** Asks the selected provider about a diff selection. */
export async function streamExplain(
  projectId: string,
  body: ExplainRequest,
  onText: (chunk: string) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await fetch(`/api/projects/${projectId}/explain`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  await consumeTextStream(res, onText)
}

/** Streams the selected provider's review. The backend reads the diff itself. */
export async function streamReview(
  projectId: string,
  provider: AiProvider,
  onText: (chunk: string) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await fetch(`/api/projects/${projectId}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider }),
    signal,
  })
  await consumeTextStream(res, onText)
}

export async function uploadFiles(id: string, dir: string, files: File[]): Promise<void> {
  const fd = new FormData()
  files.forEach((f) => fd.append('files', f))
  await postFormData(`/api/projects/${id}/upload?dir=${encodeURIComponent(dir)}`, fd)
}

/** Multipart cannot go through `request`: it sets its own Content-Type with the
 *  boundary, and an explicit JSON header would break the parse on the server. */
async function postFormData<T>(url: string, fd: FormData): Promise<T> {
  const res = await fetch(url, { method: 'POST', body: fd })
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText)
    throw new Error(`HTTP ${res.status}: ${text}`)
  }
  return res.headers.get('content-type')?.includes('application/json')
    ? res.json()
    : (undefined as T)
}

/** Sends a recording to the backend's speech-to-text and returns what was said. */
export async function transcribeAudio(blob: Blob): Promise<string> {
  const fd = new FormData()
  // The extension is cosmetic — the server goes by the mime type the recorder set.
  fd.append('audio', blob, 'voice.webm')
  const { text } = await postFormData<{ text: string }>('/api/voice/transcribe', fd)
  return text.trim()
}

export interface VoiceStatus {
  configured: boolean
  model: string
}

export interface VoiceAssistResult {
  transcript: string
  question: string
  answer: string
}

export function fetchVoiceStatus(): Promise<VoiceStatus> {
  return request<VoiceStatus>('/api/voice/status')
}

/** Transcribes one speech segment and returns a ready-to-say answer when it was a question. */
export async function assistVoice(
  blob: Blob,
  context: string,
  imageBlob?: Blob,
  signal?: AbortSignal
): Promise<VoiceAssistResult> {
  const fd = new FormData()
  fd.append('audio', blob, `conversation.${blob.type.includes('ogg') ? 'ogg' : 'webm'}`)
  if (context) fd.append('context', context)
  if (imageBlob) fd.append('image', imageBlob, 'screen.png')

  const res = await fetch('/api/voice/assist', { method: 'POST', body: fd, signal })
  if (!res.ok) {
    const raw = await res.text().catch(() => res.statusText)
    let message = raw
    try {
      message = JSON.parse(raw).error ?? raw
    } catch {
      // Keep a non-JSON upstream error readable.
    }
    throw new Error(message || `HTTP ${res.status}`)
  }
  return res.json()
}

/** Types text into the running agent's pane, without submitting it. */
export function pasteIntoSession(id: string, text: string, agent: AgentId): Promise<void> {
  return request(`/api/projects/${id}/session/paste`, {
    method: 'POST',
    body: JSON.stringify({ text, agent }),
  })
}

/**
 * Прокрутка терминала. Всё крутится на стороне tmux: он рисует на альтернативном
 * экране, где у xterm нет скроллбэка — его собственной прокрутке двигать нечего.
 */
export function scrollPane(sessionId: string, direction: 'up' | 'down' | 'top' | 'bottom'): Promise<void> {
  return request<void>(`/api/pane/${encodeURIComponent(sessionId)}/scroll`, {
    method: 'POST',
    body: JSON.stringify({ direction }),
  })
}

/** Скроллбэк терминала текстом — по той же причине его знает tmux, а не xterm. */
export function capturePane(sessionId: string): Promise<string> {
  return request<{ text: string }>(`/api/pane/${encodeURIComponent(sessionId)}/capture`).then((r) => r.text)
}

export interface Screenshot {
  name: string
  /** Absolute path inside the agent container — what gets pasted into a prompt. */
  agentPath: string
  size: number
  uploadedAt: string
}

export function fetchScreenshots(id: string): Promise<Screenshot[]> {
  return request<{ screenshots: Screenshot[] }>(`/api/projects/${id}/screenshots`).then(
    (r) => r.screenshots
  )
}

export function uploadScreenshots(id: string, files: File[]): Promise<Screenshot[]> {
  const fd = new FormData()
  files.forEach((f) => fd.append('files', f))
  return postFormData<{ screenshots: Screenshot[] }>(
    `/api/projects/${id}/screenshots`,
    fd
  ).then((r) => r.screenshots)
}

export function deleteScreenshot(id: string, name: string): Promise<void> {
  return request(`/api/projects/${id}/screenshots/${encodeURIComponent(name)}`, {
    method: 'DELETE',
  })
}

/** Types the paths into the running agent's prompt, without submitting. */
export function attachScreenshots(id: string, names: string[], agent: AgentId): Promise<{ paths: string[] }> {
  return request(`/api/projects/${id}/screenshots/attach`, {
    method: 'POST',
    body: JSON.stringify({ names, agent }),
  })
}

export function screenshotUrl(id: string, name: string): string {
  return `/api/projects/${id}/screenshots/${encodeURIComponent(name)}/raw`
}

/** Реплика в комнате агентов: `from` — `user` или имя агента (`claude`, `codex`…). */
export interface AgentChatMessage {
  id: number
  ts: string
  from: string
  text: string
}

/** `since` — id, после которого читать: лента только дописывается, прежние id не едут. */
export function fetchAgentChat(
  id: string,
  since = 0
): Promise<{ messages: AgentChatMessage[]; lastId: number }> {
  return request(`/api/projects/${id}/agent-chat?since=${since}`)
}

/** Пишет реплику человека и вставляет её в промпт запущенной сессии этого агента. */
export function postAgentChat(
  id: string,
  text: string,
  agent: AgentId
): Promise<{ message: AgentChatMessage; notified: boolean }> {
  return request(`/api/projects/${id}/agent-chat`, {
    method: 'POST',
    body: JSON.stringify({ text, agent }),
  })
}

export interface ClaudeToken {
  id: string
  name: string
  /** Email of the signed-in account, when Claude has recorded one. */
  account: string | null
  /** False while a profile is still waiting for its first login. */
  hasLogin: boolean
}
export interface ClaudeTokenList {
  tokens: ClaudeToken[]
  selected: string
  /** The project shows the global account because it has none of its own. */
  inherited: boolean
}
/** Which Claude sessions had to be restarted to pick the account up, by project. */
export interface ClaudeTokenSwitch { selected: string; inherited: boolean; restarted: string[] }

function claudeTokensUrl(projectId?: string): string {
  return `/api/claude/tokens${projectId ? `?project=${encodeURIComponent(projectId)}` : ''}`
}
export function fetchClaudeTokens(projectId?: string): Promise<ClaudeTokenList> {
  return request(claudeTokensUrl(projectId))
}
export function addClaudeToken(name: string, token: string): Promise<{ tokens: ClaudeToken[] }> {
  return request('/api/claude/tokens', { method: 'POST', body: JSON.stringify({ name, token }) })
}
export function renameClaudeToken(id: string, name: string): Promise<{ tokens: ClaudeToken[] }> {
  return request(`/api/claude/tokens/${id}`, { method: 'PATCH', body: JSON.stringify({ name }) })
}
export function deleteClaudeToken(id: string): Promise<{ tokens: ClaudeToken[]; restarted: string[] }> {
  return request(`/api/claude/tokens/${id}`, { method: 'DELETE' })
}
export function saveCurrentClaudeLogin(projectId?: string): Promise<{ tokens: ClaudeToken[] }> {
  const url = `/api/claude/tokens/capture${projectId ? `?project=${encodeURIComponent(projectId)}` : ''}`
  return request(url, { method: 'POST' })
}
/** Opens a terminal session where a credential-less Claude runs its login flow. */
export function startClaudeLogin(name: string): Promise<{ id: string; session: string; tokens: ClaudeToken[] }> {
  return request('/api/claude/tokens/login', { method: 'POST', body: JSON.stringify({ name }) })
}
/** Closes that window; an account that never signed in is dropped with it. */
export function closeClaudeLogin(id: string): Promise<{ tokens: ClaudeToken[] }> {
  return request(`/api/claude/tokens/login/${id}`, { method: 'DELETE' })
}
/** `id` null hands the project back to the global account. */
export function selectClaudeToken(id: string | null, projectId?: string): Promise<ClaudeTokenSwitch> {
  const url = `/api/claude/tokens/selected${projectId ? `?project=${encodeURIComponent(projectId)}` : ''}`
  return request(url, { method: 'PUT', body: JSON.stringify(id === null ? { inherit: true } : { id }) })
}
