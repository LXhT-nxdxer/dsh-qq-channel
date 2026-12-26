// 仅保存耗时和计数，避免在运行诊断里记录聊天内容。
export function createMetrics() {
  const samples = new Map()
  const counts = { recalled: 0, failures: 0, timeouts: 0 }
  function observe(name, ms) {
    if (!Number.isFinite(ms) || ms < 0) return
    const list = samples.get(name) || []
    list.push(ms)
    if (list.length > 100) list.shift()
    samples.set(name, list)
  }
  function snapshot() {
    const stages = {}
    for (const [name, list] of samples) {
      const sorted = [...list].sort((a, b) => a - b)
      const percentile = p => sorted[Math.ceil(p * list.length) - 1]
      stages[name] = { n: list.length, p50: percentile(.5), p95: percentile(.95) }
    }
    return { ...counts, stages }
  }
  return { counts, observe, snapshot }
}

// 只在本条消息交给 DSH 前保留撤回入口。消息号按会话隔离。
export function createRecallRegistry() {
  const pending = new Map()
  function track(ev, release) {
    const key = ev.chatKey + '/' + ev.messageId
    const ticket = {
      recalled: false,
      finish() {
        if (pending.get(key) === ticket) pending.delete(key)
        release()
      },
    }
    if (ev.messageId != null) pending.set(key, ticket)
    return ticket
  }
  function recall(raw) {
    if (raw?.post_type !== 'notice' || raw.message_id == null) return false
    const chat = raw.notice_type === 'group_recall' ? 'group:' + raw.group_id
      : raw.notice_type === 'friend_recall' ? 'private:' + raw.user_id : ''
    const ticket = pending.get(chat + '/' + raw.message_id)
    if (!ticket) return false
    ticket.recalled = true
    ticket.finish()
    return true
  }
  return { track, recall }
}

export function groupProfile(raw, gid) {
  if (!raw || !gid) return null
  try {
    const profile = JSON.parse(raw)?.[String(gid)]
    if (!profile || typeof profile !== 'object') return null
    const { style, sensitivity } = profile
    return {
      style: typeof style === 'string' ? style.trim().slice(0, 500) : '',
      sensitivity: Number.isFinite(sensitivity) ? Math.max(0, Math.min(1, sensitivity)) : undefined,
    }
  } catch { return null }
}
