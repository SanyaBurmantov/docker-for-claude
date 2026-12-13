import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Terminal as XTerm } from 'xterm'
import { FitAddon } from 'xterm-addon-fit'
import { WebLinksAddon } from 'xterm-addon-web-links'
import { SearchAddon } from 'xterm-addon-search'
import { useWebSocket } from '../hooks/useWebSocket'
import { capturePane, getTmuxBuffer, scrollPane } from '../services/api'
import { copyText } from '../services/clipboard'
import { useLanguage } from '../i18n'
import { terminalTheme, useAppearance } from '../appearance'
import 'xterm/css/xterm.css'

/** Пределы ширины боковой колонки: уже — не читается, шире — терминалу нечем дышать. */
const SIDE_MIN = 120
const SIDE_MAX = 800

/** Подсветка всех совпадений + отметки на overview ruler; цвета — в тон стандартной теме терминала. */
const SEARCH_OPTIONS = {
  decorations: {
    matchBackground: '#1d4a63',
    matchOverviewRuler: '#00f0ff',
    activeMatchBackground: '#00f0ff',
    activeMatchBorder: '#7ff8ff',
    activeMatchColorOverviewRuler: '#ff2ec4',
  },
}

interface TerminalProps {
  sessionId: string | null
  /** Project name — needed to pull the tmux paste buffer (Claude's mouse-mode
   *  selection lands there, not in xterm's own selection). */
  projectId?: string
  /** The parent keeps this mounted across tab switches and hides it with CSS; `fit()` needs
   *  a re-run once it's visible again since it can't measure a `display:none` container. */
  visible?: boolean
  /** Rendered at the left of the toolbar row — lets the parent put its own controls
   *  (e.g. "Новая задача") on the same line as the font/search controls. */
  toolbarExtra?: ReactNode
  /** Показывается только в полноэкранном режиме — оверлей перекрывает страницу, и без этого
   *  верхнее меню проекта становится недоступным. */
  fullscreenExtra?: ReactNode
  /** Чей это терминал — вкладок теперь по одной на агента, и подпись у каждой своя. */
  label?: string
  searchExtra?: ReactNode
  /** Колонка справа от терминала во всю его высоту — там живёт комната агентов.
   *  Ширину тянет человек, поэтому её хранит сам терминал: от неё зависит `fit()`. */
  side?: ReactNode
}

export default function Terminal({
  sessionId,
  projectId,
  visible = true,
  toolbarExtra,
  fullscreenExtra,
  label = 'Claude AI',
  searchExtra,
  side,
}: TerminalProps) {
  const { t } = useLanguage()
  const { appearance } = useAppearance()
  const containerRef = useRef<HTMLDivElement>(null)
  const xtermRef = useRef<XTerm | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const searchAddonRef = useRef<SearchAddon | null>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [searchQuery, setSearchQuery] = useState('')
  // «3 / 17» рядом с полем поиска; resultIndex === -1 — совпадений больше highlightLimit
  const [searchResults, setSearchResults] = useState({ index: -1, count: 0 })
  const [fullscreen, setFullscreen] = useState(false)
  // Прокручен ли вид в самый низ — от этого зависит плавающая кнопка «вниз»
  const [atBottom, setAtBottom] = useState(true)
  // Clipboard bridge: on a non-secure origin (http via LAN IP) the browser blocks
  // the clipboard API, so terminal copy can't reach the OS buffer. Selected text
  // is mirrored here instead — a real textarea the user can copy from natively.
  const [clip, setClip] = useState('')
  const [fontSize, setFontSize] = useState(() => {
    const saved = Number(localStorage.getItem('terminal-font-size'))
    return saved >= 8 && saved <= 24 ? saved : 13
  })
  const [sideWidth, setSideWidth] = useState(() => {
    const saved = Number(localStorage.getItem('terminal-side-width'))
    return saved >= SIDE_MIN && saved <= SIDE_MAX ? saved : 200
  })

  const { send, sendResize, isConnected } = useWebSocket(sessionId, (data) => {
    xtermRef.current?.write(data)
  })

  const sendResizeRef = useRef(sendResize)
  sendResizeRef.current = sendResize

  useEffect(() => {
    if (!containerRef.current) return

    const term = new XTerm({
      theme: terminalTheme(appearance),
      cursorBlink: true,
      fontSize,
      fontFamily: "'JetBrains Mono', 'Consolas', 'Monaco', 'Courier New', monospace",
      allowTransparency: true,
      scrollback: 10000,
    })

    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    fitAddonRef.current = fitAddon

    // Clickable URLs (Claude's OAuth links) and Ctrl+F search over the scrollback
    term.loadAddon(new WebLinksAddon())
    const searchAddon = new SearchAddon()
    term.loadAddon(searchAddon)
    searchAddonRef.current = searchAddon

    searchAddon.onDidChangeResults(({ resultIndex, resultCount }) =>
      setSearchResults({ index: resultIndex, count: resultCount })
    )

    const syncAtBottom = () => {
      const buf = term.buffer.active
      setAtBottom(buf.viewportY >= buf.baseY)
    }
    term.onScroll(syncAtBottom)
    // Новый вывод не двигает вид, если пользователь ушёл вверх, — состояние надо пересчитать
    term.onWriteParsed(syncAtBottom)

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true
      if (e.ctrlKey && !e.shiftKey && e.key === 'f') {
        searchInputRef.current?.focus()
        return false
      }
      // Ctrl+Shift+C/V — the terminal copy/paste convention (plain Ctrl+C is SIGINT).
      if (e.ctrlKey && e.shiftKey && (e.key === 'C' || e.key === 'c')) {
        copyText(term.getSelection())
        return false
      }
      if (e.ctrlKey && e.shiftKey && (e.key === 'V' || e.key === 'v')) {
        navigator.clipboard?.readText?.().then((t) => t && term.paste(t)).catch(() => {})
        return false
      }
      return true
    })

    // Mirror any drag-selection into the bridge field below; a plain click clears
    // the selection, so keep the last non-empty text until copied or cleared.
    // Only the non-focus-stealing async clipboard is attempted here — the
    // execCopy fallback would call ta.select() on every drag event, yanking the
    // selection out of the terminal before it finishes. On insecure origins
    // (where async clipboard is unavailable) the field + button is the path.
    term.onSelectionChange(() => {
      const sel = term.getSelection()
      if (!sel) return
      setClip(sel)
      navigator.clipboard?.writeText?.(sel).catch(() => {})
    })

    term.open(containerRef.current)
    term.onData((data) => {
      send(data)
    })
    term.onResize(({ cols, rows }) => {
      sendResizeRef.current(cols, rows)
    })

    setTimeout(() => fitAddon.fit(), 50)
    term.write(`${t('terminal.title', { label })}\r\n`)
    if (!sessionId) {
      term.write(`\x1b[33m${t('terminal.notStartedMessage')}\x1b[0m\r\n`)
    }

    xtermRef.current = term

    const handleResize = () => fitAddon.fit()
    window.addEventListener('resize', handleResize)

    return () => {
      window.removeEventListener('resize', handleResize)
      term.dispose()
      xtermRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!xtermRef.current) return
    xtermRef.current.clear()
    if (!sessionId) {
      xtermRef.current.write(`\x1b[33m${t('terminal.notStartedMessage')}\x1b[0m\r\n`)
    } else if (isConnected) {
      xtermRef.current.write(`\x1b[32m${t('terminal.connected', { label })}\x1b[0m\r\n`)
      // Sync the server-side pty with the actual terminal size
      fitAddonRef.current?.fit()
      const term = xtermRef.current
      sendResizeRef.current(term.cols, term.rows)
    }
  }, [sessionId, isConnected, label, t])

  useEffect(() => {
    fitAddonRef.current?.fit()
  }, [sessionId])

  useEffect(() => {
    if (!visible) return
    fitAddonRef.current?.fit()
    const term = xtermRef.current
    if (term) sendResizeRef.current(term.cols, term.rows)
  }, [visible])

  // Смена размера контейнера — CSS уже применён к моменту эффекта, можно мерить
  useEffect(() => {
    fitAddonRef.current?.fit()
    const term = xtermRef.current
    if (term) sendResizeRef.current(term.cols, term.rows)
  }, [fullscreen])

  useEffect(() => {
    localStorage.setItem('terminal-side-width', String(sideWidth))
    fitAddonRef.current?.fit()
    const term = xtermRef.current
    if (term) sendResizeRef.current(term.cols, term.rows)
  }, [sideWidth, side])

  useEffect(() => {
    const term = xtermRef.current
    if (!term) return
    term.options.fontSize = fontSize
    fitAddonRef.current?.fit()
    localStorage.setItem('terminal-font-size', String(fontSize))
  }, [fontSize])

  useEffect(() => {
    if (xtermRef.current) xtermRef.current.options.theme = terminalTheme(appearance)
  }, [appearance])

  async function pullTmuxBuffer() {
    if (!projectId) return
    try {
      const { text } = await getTmuxBuffer(projectId)
      setClip(text)
    } catch (err) {
      setClip(t('terminal.bufferFailed', { error: String(err) }))
    }
  }

  function runSearch(backwards: boolean) {
    if (!searchQuery) return
    if (backwards) {
      searchAddonRef.current?.findPrevious(searchQuery, SEARCH_OPTIONS)
    } else {
      searchAddonRef.current?.findNext(searchQuery, SEARCH_OPTIONS)
    }
  }

  /**
   * Кнопки прокрутки. Внутри панели работает tmux, а он рисует на альтернативном
   * экране: у xterm там нет ни строчки скроллбэка, поэтому его собственные
   * scrollToTop/scrollToBottom ничего не двигают. Прокручивает copy-mode tmux.
   */
  async function scroll(direction: 'up' | 'down' | 'top' | 'bottom') {
    if (!sessionId) return
    try {
      await scrollPane(sessionId, direction)
    } catch {
      // Сессии может уже не быть (в панели остался обычный shell) — тогда крутим xterm
      if (direction === 'top') xtermRef.current?.scrollToTop()
      if (direction === 'bottom') xtermRef.current?.scrollToBottom()
    }
  }

  /** Весь вывод панели текстом — тоже из tmux, xterm видит только текущий экран. */
  async function pullCapture() {
    if (!sessionId) {
      dumpBuffer()
      return
    }
    try {
      const text = await capturePane(sessionId)
      if (text.trim()) setClip(text)
      else dumpBuffer()
    } catch {
      dumpBuffer()
    }
  }

  /** Запасной вариант: то, что видел сам xterm (без tmux-сессии это всё, что есть). */
  function dumpBuffer() {
    const term = xtermRef.current
    if (!term) return
    const buf = term.buffer.active
    const lines: string[] = []
    for (let i = 0; i < buf.length; i++) {
      lines.push(buf.getLine(i)?.translateToString(true) ?? '')
    }
    // Хвост из пустых строк ниже курсора только мешает
    while (lines.length && !lines[lines.length - 1]) lines.pop()
    setClip(lines.join('\n'))
  }

  /** Тянем разделитель: ширина считается от правого края ряда, а не по смещению курсора,
   *  иначе панель уезжает от разделителя после первого же промаха на пиксель. */
  function startSideResize(e: React.MouseEvent) {
    e.preventDefault()
    const row = e.currentTarget.parentElement
    if (!row) return
    const right = row.getBoundingClientRect().right
    const onMove = (ev: MouseEvent) =>
      setSideWidth(Math.min(SIDE_MAX, Math.max(SIDE_MIN, right - ev.clientX)))
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  return (
    <div className={fullscreen ? 'terminal-wrap terminal-wrap-fullscreen' : 'terminal-wrap'}>
      {fullscreen && fullscreenExtra}
      <div className="terminal-toolbar">
        <div className="terminal-toolbar-left">
          {toolbarExtra}
          {searchExtra}
        </div>
        <div className="terminal-toolbar-right">
          <div className="terminal-font-controls">
            <button
              className="icon-btn"
              title={t('terminal.smallerFont')}
              onClick={() => setFontSize((s) => Math.max(8, s - 1))}
            >
              A−
            </button>
            <button
              className="icon-btn"
              title={t('terminal.largerFont')}
              onClick={() => setFontSize((s) => Math.min(24, s + 1))}
            >
              A＋
            </button>
          </div>
          <div className="terminal-scroll-controls">
            <button
              className="icon-btn"
              title={t('terminal.scrollTop')}
              onClick={() => scroll('top')}
            >
              ↑
            </button>
            <button className="icon-btn" title={t('terminal.pageUp')} onClick={() => scroll('up')}>
              ⇞
            </button>
            <button className="icon-btn" title={t('terminal.pageDown')} onClick={() => scroll('down')}>
              ⇟
            </button>
            <button
              className="icon-btn"
              title={t('terminal.scrollBottom')}
              onClick={() => scroll('bottom')}
            >
              ↓
            </button>
            <button
              className="icon-btn"
              title={fullscreen ? t('terminal.collapse') : t('terminal.fullscreen')}
              onClick={() => setFullscreen((f) => !f)}
            >
              {fullscreen ? '⤡' : '⤢'}
            </button>
          </div>
          <div className="terminal-search-box">
            <input
              ref={searchInputRef}
              type="text"
              className="terminal-search"
              placeholder={t('terminal.search')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') runSearch(e.shiftKey)
                if (e.key === 'Escape') {
                  setSearchQuery('')
                  searchAddonRef.current?.clearDecorations()
                  setSearchResults({ index: -1, count: 0 })
                  xtermRef.current?.focus()
                }
              }}
            />
            {searchQuery && (
              <span className="terminal-search-count">
                {searchResults.count === 0
                  ? t('terminal.none')
                  : searchResults.index < 0
                    ? `>${searchResults.count}`
                    : `${searchResults.index + 1} / ${searchResults.count}`}
              </span>
            )}
          </div>
        </div>
      </div>
      <div className="terminal-body">
        <div className="terminal-main">
          <div className="terminal-container" ref={containerRef}>
            {!sessionId && (
              <div className="terminal-placeholder">
                {t('terminal.notStarted')}
              </div>
            )}
            {!atBottom && (
              <button
                className="terminal-jump-bottom"
                title={t('terminal.jumpBottomTitle')}
                onClick={() => scroll('bottom')}
              >
                {t('terminal.jumpBottom')}
              </button>
            )}
          </div>

          <div className="terminal-clip">
            <textarea
              className="terminal-clip-field"
              placeholder={t('terminal.clipPlaceholder')}
              value={clip}
              onChange={(e) => setClip(e.target.value)}
            />
            <div className="terminal-clip-actions">
              {projectId && (
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={pullTmuxBuffer}
                  title={t('terminal.tmuxBufferTitle')}
                >
                  {t('terminal.tmuxBuffer')}
                </button>
              )}
              <button
                className="btn btn-secondary btn-sm"
                onClick={pullCapture}
                title={t('terminal.allOutputTitle')}
              >
                {t('terminal.allOutput')}
              </button>
              <button className="btn btn-secondary btn-sm" onClick={() => copyText(clip)} disabled={!clip}>
                {t('common.copy')}
              </button>
              <button className="btn btn-secondary btn-sm" onClick={() => setClip('')} disabled={!clip}>
                {t('common.clear')}
              </button>
            </div>
          </div>
        </div>

        {/* Комната агентов: колонка во всю высоту терминала вместе с полем выделения,
            ширину между ними двигает человек. */}
        {side && (
          <>
            <div
              className="terminal-side-resizer"
              onMouseDown={startSideResize}
              title={t('agentChat.resize')}
            />
            <div className="terminal-side" style={{ width: sideWidth }}>
              {side}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
