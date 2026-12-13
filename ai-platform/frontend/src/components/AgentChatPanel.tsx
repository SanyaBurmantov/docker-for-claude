import { useEffect, useRef, useState } from 'react'
import AutoGrowTextarea from './AutoGrowTextarea'
import Markdown from './Markdown'
import MicButton, { appendTo } from './MicButton'
import { useLanguage } from '../i18n'
import type { AgentChatMessage, AgentId } from '../services/api'

interface Props {
  messages: AgentChatMessage[]
  error: string
  /** Кому уедет реплика человека: у каждого агента своя сессия, «просто сессии» нет. */
  agent: AgentId
  agentLabel: string
  onSend: (text: string, agent: AgentId) => void
  onClose: () => void
}

/**
 * Переписка агентов глазами человека: он её читает и вставляет свои реплики. Сама
 * лента — `useAgentChat`; здесь только вид, как у `ChatDrawer` относительно `useChat`.
 */
export default function AgentChatPanel({ messages, error, agent, agentLabel, onSend, onClose }: Props) {
  const { t } = useLanguage()
  const [text, setText] = useState('')
  const feedRef = useRef<HTMLDivElement>(null)

  // Новая реплика приходит снизу — иначе разговор уезжает из виду
  useEffect(() => {
    const feed = feedRef.current
    if (feed) feed.scrollTop = feed.scrollHeight
  }, [messages.length])

  function submit() {
    if (!text.trim()) return
    onSend(text, agent)
    setText('')
  }

  return (
    <div className="agent-chat">
      <div className="agent-chat-header">
        <span className="agent-chat-title">{t('agentChat.title')}</span>
        <button className="icon-btn" onClick={onClose} title={t('agentChat.hide')}>
          ✕
        </button>
      </div>

      <div className="agent-chat-feed" ref={feedRef}>
        {messages.length === 0 && <div className="agent-chat-empty">{t('agentChat.empty')}</div>}
        {messages.map((m) => (
          <div key={m.id} className={`agent-chat-msg agent-chat-${m.from === 'user' ? 'user' : 'agent'}`}>
            <span className="agent-chat-from">{m.from}</span>
            {/* Агенты отвечают markdown'ом, реплика человека — то, что он набрал */}
            {m.from === 'user' ? <div className="agent-chat-text">{m.text}</div> : <Markdown text={m.text} />}
          </div>
        ))}
      </div>

      {error && <div className="agent-chat-error">{error}</div>}

      <div className="agent-chat-composer">
        <AutoGrowTextarea
          className="agent-chat-input"
          placeholder={t('agentChat.placeholder', { agent: agentLabel })}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <div className="agent-chat-actions">
          <MicButton onText={appendTo(setText)} title={t('agentChat.dictate')} />
          <button className="btn btn-primary btn-sm" onClick={submit} disabled={!text.trim()}>
            {t('agentChat.send')}
          </button>
        </div>
      </div>
    </div>
  )
}
