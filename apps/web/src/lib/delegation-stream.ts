import type { DelegationConversation, DelegationStreamUpdate, LiveTurn } from "@hermano/shared"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useState } from "react"
import { conversationKey, useDelegationConversation } from "@/lib/queries"

interface Streamed {
  conversation: DelegationConversation | null
  live: LiveTurn | null
}

/** How long to wait before connecting again after the server refused to. */
const RECONNECT_DELAY_MS = 5_000

const NOTHING: Streamed = { conversation: null, live: null }

function applyUpdate(current: Streamed, { conversation, live }: DelegationStreamUpdate): Streamed {
  return {
    conversation: conversation ?? current.conversation,
    live:
      live === undefined
        ? current.live
        : live && {
            reasoning: (live.append ? (current.live?.reasoning ?? "") : "") + live.reasoning,
            text: (live.append ? (current.live?.text ?? "") : "") + live.text,
            tools: live.tools,
          },
  }
}

/** Whether the page can be seen. */
function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => !document.hidden)
  useEffect(() => {
    const update = () => setVisible(!document.hidden)
    document.addEventListener("visibilitychange", update)
    return () => document.removeEventListener("visibilitychange", update)
  }, [])
  return visible
}

/**
 * A delegation's conversation with the turn that the model is writing, in real
 * time while it runs. Falls back to asking for it regularly when there is no
 * connection. The ID must not change during the life of the component.
 */
export function useLiveDelegation(id: number) {
  const queryClient = useQueryClient()
  const [streamed, setStreamed] = useState(NOTHING)
  const [attempt, setAttempt] = useState(0)
  const connected = streamed.conversation !== null
  const query = useDelegationConversation(id, !connected)
  // While connected, the stream is never behind what a request returned.
  const data = streamed.conversation ?? query.data
  // Browsers only allow a few connections per site, which hidden tabs shouldn't use up.
  const visible = usePageVisible()
  const wanted = visible && data !== undefined && data.delegation.state !== "finished"

  useEffect(() => {
    if (!wanted) return
    const source = new EventSource(`/api/delegations/${id}/events`)
    source.onmessage = (event: MessageEvent<string>) => {
      const update = JSON.parse(event.data) as DelegationStreamUpdate
      if (update.conversation) queryClient.setQueryData(conversationKey(id), update.conversation)
      setStreamed((current) => applyUpdate(current, update))
    }
    let reconnect: number | undefined
    source.onerror = () => {
      setStreamed(NOTHING)
      // The browser connects again by itself, unless the server refused, as a proxy does while the server restarts.
      if (source.readyState === EventSource.CLOSED) reconnect = window.setTimeout(() => setAttempt((n) => n + 1), RECONNECT_DELAY_MS)
    }
    return () => {
      window.clearTimeout(reconnect)
      source.close()
    }
  }, [id, wanted, queryClient, attempt])

  return { data, live: streamed.live, isPending: query.isPending, error: query.error }
}
