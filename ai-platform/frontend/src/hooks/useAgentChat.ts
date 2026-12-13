import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchAgentChat, postAgentChat, type AgentChatMessage, type AgentId } from '../services/api'

/** Лента только дописывается, поэтому опрос дешёвый: с сервера приезжает лишь хвост. */
const POLL_MS = 2000

/**
 * Комната проекта: что агенты написали друг другу и человеку. Опрашивается всегда,
 * а не только при открытой панели, — иначе страница не узнает, что разговор начался,
 * и панель не покажется сама.
 */
export function useAgentChat(projectId?: string) {
  const [messages, setMessages] = useState<AgentChatMessage[]>([])
  const [error, setError] = useState('')
  const lastIdRef = useRef(0)
  const pollRef = useRef<() => void>(() => {})

  useEffect(() => {
    if (!projectId) return
    let alive = true
    lastIdRef.current = 0
    setMessages([])

    const tick = async () => {
      try {
        const { messages: fresh, lastId } = await fetchAgentChat(projectId, lastIdRef.current)
        if (!alive) return
        // Комнату стёрли (удалённый и заново созданный проект) — ленту надо начать заново
        if (lastId < lastIdRef.current) setMessages(fresh)
        else if (fresh.length) setMessages((prev) => [...prev, ...fresh])
        lastIdRef.current = lastId
      } catch {
        // бэкенд перезапускается — следующий опрос подхватит
      }
    }

    pollRef.current = tick
    tick()
    const timer = setInterval(tick, POLL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [projectId])

  /** Реплика человека: она же вставляется в промпт запущенной сессии этого агента. */
  const send = useCallback(
    async (text: string, agent: AgentId) => {
      if (!projectId || !text.trim()) return
      setError('')
      try {
        await postAgentChat(projectId, text, agent)
        pollRef.current() // не ждать следующего тика: человек смотрит на свою реплику
      } catch (err) {
        setError(String(err))
      }
    },
    [projectId]
  )

  return { messages, error, send }
}
