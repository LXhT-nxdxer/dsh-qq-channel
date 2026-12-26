/**
 * kernel/pacing.js — 回复节奏：**静默合批** + **主动接话**。
 *
 * 一块是时间维度、一块是"要不要自己开口"，都只有内核知道：
 *   · 合批：同群几百毫秒内的多条**被叫**消息并成一​轮（省 token，也更像"等别人说完"）
 *   · 主动接话：没人叫也偶尔接一句。一次"机会"= 最多一轮模型调用；
 *     到点后等一个**合适的时机**（按语境打分），拿不到就放弃这一次，绝不硬凑。
 *     命中后发一条**候选入站**给模型，由模型自己判断接不接（不调发送工具 = 不接）。
 *
 * 纪律：
 *   · 本模块**不发消息**（出站只有 deliver，由内核那一侧负责），也不碰 prompt。
 *   · 参数全部来自实例配置的 `pacing.reply` / `pacing.merge`（控制台可改，热生效）。
 *   · 主动接话轮 `wake.kind='proactive'`，出站强制不 @ 不引用（内核 decorate 钩子硬挡）。
 *   · **默认不启用主动接话**（配置里 `pacing.reply.enabled` 默认 false）：不启用时不装调度定时器、
 *     也不起念；只有显式开启后才 start/apply 起来。
 *
 * 频率口径（控制台/文档只认这一种，别再搞第二套算法）：
 *   相邻两次机会至少间隔 `minGapMs`；同时 3600s ÷ `hourlyMax` 也是间隔下限 →
 *   实际间隔 = max(minGapMs, 3600s/hourlyMax)，所以"每小时最多 N 次"是**硬上限**。
 */

import { sanitizePromptUserText } from './format.js'

const HOUR = 3600000
const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0))
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d)
const log1p = (v) => Math.log1p(Math.max(0, Number(v) || 0))

/** 主动接话默认参数：配置缺键时用它（与 config-store v2 的默认配置对齐，改默认值只改这里） */
export const REPLY_DEFAULTS = {
  enabled: false,            // 默认关：不装调度、不起念
  hourlyMax: 6,              // 每小时最多几次"机会"（0 = 关）
  minGapMs: 480000,          // 两次机会最小间隔（8 分钟）
  coldSilenceMs: 180000,     // 群安静多久算冷场（3 分钟）
  silenceEnabled: true,      // 冷场找话：关 = 只在群里有新消息时才可能接话（不定时找话）
  topicWindowMs: 600000,     // 机会窗口：到点后再等多久的合适时机（10 分钟）
  topicMinMsgs: 3,           // 窗口内至少几条消息才按"话题"挑时机（防单条消息就接）
  sensitivity: 0.45,         // 语境敏感度 0~1（越高越挑"值得接"的时机）
  maxChars: 140,             // 主动接话单条字数上限（提示用；超了照发但记日志）
  groups: [],                // 允许主动接话的群号（数组或 {"群号": true} 对象都认）
  style: {
    splitEnabled: true,
    splitProbability: 0.5,   // 拆条概率（0~1）
    splitMinLen: 12,
    splitDelayMs: 1000,
    stickerEnabled: true,
    stickerProbability: 0.8, // 表情包概率（0~1）
  },
  weights: {                 // 语境权重（MaiBot 日志拟合值；一般不用动，改「语境敏感度」就够了）
    intercept: -1.2005,
    mentionBot: 1.5852,
    atOther: -1.1157,
    hasQuestion: 0.4807,
    placeholderOnly: -1.0281,
    selfRatio: 2.6525,
    recentCount: -0.0367,
    logSecondsSinceBot: 0.0571,
    pendingCount: 0.1012,
  },
}

/** 合批默认参数（与 config-store v2 的默认配置对齐） */
export const MERGE_DEFAULTS = {
  enabled: true,
  windowMs: 1500,         // 冷清时（上一条隔了很久）窗口 —— 单条提问要快
  windowActiveMs: 3000,   // 对话进行中（上一条 ≤ activeGapMs）等更久，收得住连发
  activeGapMs: 15000,     // 距上一条 ≤ 这么多毫秒 = 还在同一个对话里
  maxWaitMs: 6000,        // 硬上限：一群人刷屏时也必须发车
  skipIfSlowMs: 30000,    // 距上一条 > 这么多 = 不是连发，直接回答
}

/** 兴趣分：把一条群消息按权重算成 0~1 的"值得接吗"（纯函数，自检直接用） */
export function scoreFeatures(f = {}, weights = REPLY_DEFAULTS.weights) {
  const w = { ...REPLY_DEFAULTS.weights, ...(weights || {}) }
  const logit = num(w.intercept, -1.2)
    + num(w.mentionBot, 0) * (f.mentionBot ? 1 : 0)
    + num(w.atOther, 0) * (f.atOther ? 1 : 0)
    + num(w.hasQuestion, 0) * (f.hasQuestion ? 1 : 0)
    + num(w.placeholderOnly, 0) * (f.placeholderOnly ? 1 : 0)
    + num(w.selfRatio, 0) * clamp01(f.selfRatio)
    + num(w.recentCount, 0) * Math.max(0, num(f.recentCount, 0))
    + num(w.logSecondsSinceBot, 0) * log1p(f.secondsSinceBot)
    + num(w.pendingCount, 0) * Math.max(0, num(f.pendingCount, 0))
  const p = 1 / (1 + Math.exp(-logit))
  return { score: p, logit }
}

/** 语境敏感度 → 触发门槛：0% = 0.15（几乎来什么接什么）；50% = 0.50；100% = 0.85（很挑） */
export function thresholdForSensitivity(sensitivity) {
  return Math.max(0, Math.min(0.95, 0.15 + 0.7 * clamp01(sensitivity)))
}

/** 把实例配置的 `pacing` 段归一成"每块都齐全"的配置（数组/对象两种群号写法都认） */
function normalize(rawPacing) {
  const p = rawPacing && typeof rawPacing === 'object' ? rawPacing : {}
  const r = p.reply && typeof p.reply === 'object' ? p.reply : {}
  const style = r.style && typeof r.style === 'object' ? r.style : {}
  const weights = r.weights && typeof r.weights === 'object' ? r.weights : {}
  const groups = {}
  if (Array.isArray(r.groups)) {
    for (const g of r.groups) if (String(g || '').trim()) groups[String(g).trim()] = true
  } else if (r.groups && typeof r.groups === 'object') {
    for (const [g, on] of Object.entries(r.groups)) if (on === true) groups[String(g)] = true
  }
  const m = p.merge && typeof p.merge === 'object' ? p.merge : {}
  // 延迟回复（2026-12-04）：不在这里带上的话，Pacing 内部拿不到这段配置，
  // 测试里传 enabled:false 也会被当成默认的 true（实际踩过）。
  const d = p.delayReply && typeof p.delayReply === 'object' ? p.delayReply : {}
  return {
    reply: {
      ...REPLY_DEFAULTS,
      ...Object.fromEntries(Object.entries(r).filter(([k]) => !['style', 'weights', 'groups'].includes(k))),
      style: { ...REPLY_DEFAULTS.style, ...style },
      weights: { ...REPLY_DEFAULTS.weights, ...weights },
      groups,
    },
    merge: { ...MERGE_DEFAULTS, ...m },
    delayReply: { enabled: true, waitMs: 2000, ...d },
  }
}

/**
 * 「这句话说完了吗」——延迟回复用的启发式判断（2026-12-04）。
 *
 * 主人要求：每次读到输入先判断他有没有说完，没说完就再等 2 秒，2 秒内没后续才回。
 * 为什么不调模型判：每条消息多一次模型调用要多 1 秒、结果还不稳定；
 * 判错的代价只是多等 2 秒 / 少等 2 秒，用规则足够。
 *
 * 判据（命中任一 = 没说完）：
 *   · 结尾是句中标点：， , 、 ： : ； ; … —— 或单个破折号
 *   · 结尾停在连接词/引导词上：然后 / 就是 / 因为 / 但 / 所以 / 还有 / 要是 …
 * @param {string} text
 * @param {{punct?: string, words?: string[]}} [opts]
 */
export function looksUnfinished(text, opts = {}) {
  const t = String(text ?? '').replace(/[\s\u200b]+$/g, '')
  if (!t) return false
  const punct = opts.punct || '，,、：:；;…—-'
  if (punct.includes(t.slice(-1))) return true
  const words = Array.isArray(opts.words) ? opts.words : UNFINISHED_WORDS
  return words.some((w) => w && t.endsWith(w))
}

/** 默认的"话还没说完"结尾词（宁可多等 2 秒，也别在他打字时插嘴）。 */
export const UNFINISHED_WORDS = [
  '然后', '就是', '那个', '这个', '因为', '所以', '但是', '不过', '而且', '还有',
  '或者', '要是', '如果', '虽然', '可是', '比如', '其实', '另外', '首先', '其次',
  '我跟你说', '我觉得', '我想说', '问题', '意思', '的话',
]

/** 取一批事件里最后一条非空正文（合批后 last.text 里可能已经拼了 `[昵称]: …`）。 */
function lastTextOf(evs) {
  const list = Array.isArray(evs) ? evs : []
  for (let i = list.length - 1; i >= 0; i--) {
    const t = String(list[i]?.text ?? '').trim()
    if (t) return t
  }
  return ''
}

/**
 * @param {{log?: object, state: object}} deps
 *   state — ChatState（用它的 map / get()，不新开一套会话状态）
 */
export function createPacing({ log = console, state, clock = null }) {
  // clock：自检用（可传函数/对象把"现在"钉住）；运行时一律真实时间
  const nowMs = () => {
    const v = typeof clock === 'function' ? Number(clock()) : (clock && typeof clock.now === 'function' ? Number(clock.now()) : NaN)
    return Number.isFinite(v) ? v : Date.now()
  }
  let cfg = normalize(null)
  let lastLogged = ''
  let timer = null
  let onProactiveTurn = null
  let isBusy = () => false

  // ── 合批 ────────────────────────────────────────────────────
  const pending = new Map()  // chatKey → { evs, firstAt, timer, run }
  // 同一条线的轮次必须串行（2026-12-04 真机）：一条合并转发要处理 22 张图 ≈ 14s，
  // 这期间主人又发了一句，第二个轮次会抢在第一个之前把 prompt 交给模型 ——
  // 结果她先回「还是空的」，过一会儿又回「看完了…」，两句自相矛盾、顺序也乱。
  const running = new Map()  // chatKey → Promise（这条线上一个轮次还在跑）
  const inbound = new Map()  // chatKey → [ts…]（最近 20 条入站，合批判"慢群"用）
  const outbound = new Map() // chatKey → [ts…]（最近 20 条出站，算"自己发言占比"）

  // ── 主动接话 ────────────────────────────────────────────────
  const rings = new Map()    // chatKey → [{ ts, text, mentionBot, atOther, hasQuestion, placeholderOnly, short }]
  // chatKey → { dueAt, windowUntil, fired, missed, lastAt }
  //   lastAt：上一次**真正拿到机会**的时刻（fire / 窗口过期作废），配置热更新重算 dueAt 要用它
  const opp = new Map()
  const fired = []           // 最近主动接话事件 [{ at, chatKey, gid, reason, score, sent }]
  // 已起念、还没交成回合的 chatKey：起念到回合真正注册（activeTurns/pendingTurns）之间有一段
  // 空隙（内核要先拉群上文 100–500ms）。这期间必须算"忙"，否则同一条线会被再抢一次。
  const firing = new Set()
  const MAX_RING = 60
  const RING_TTL = 30 * 60000

  function pushRing(map, key, ts, max = 20) {
    const list = map.get(key) || []
    list.push(ts)
    while (list.length > max) list.shift()
    map.set(key, list)
  }

  /** 当前生效的群集合（Set<群号字符串>） */
  function allowedGroups() {
    return new Set(Object.keys(cfg.reply.groups || {}))
  }

  /** 写一条进"最近群消息环"（只收允许主动接话的群；自检也用它造样本） */
  function remember(ev) {
    const key = String(ev?.chatKey ?? '')
    if (!key || !ev?.isGroup) return
    const gid = String(ev.groupId ?? key.replace(/^group:/, ''))
    if (!allowedGroups().has(gid)) return
    const now = Number(ev.time) > 0 ? Number(ev.time) : nowMs()
    const text = String(ev.text || '')
    const list = rings.get(key) || []
    list.push({
      ts: now,
      text: text.slice(0, 200),
      mentionBot: !!ev.mentionedSelf,
      atOther: /@\d{4,}/.test(text),
      hasQuestion: /[?？]/.test(text),
      placeholderOnly: /^\s*\[(表情包|图片|语音|文件|卡片)/.test(text),
      short: text.replace(/[\s\p{P}\p{S}]/gu, '').length < 4,
    })
    while (list.length > MAX_RING) list.shift()
    while (list.length && now - list[0].ts > RING_TTL) list.shift()
    rings.set(key, list)
  }

  /** 记录一条入站（内核在最前面调；必须在管线之前） */
  function noteInbound(ev) {
    const key = String(ev?.chatKey ?? '')
    if (!key) return
    const ts = Number(ev.time) > 0 ? Number(ev.time) : nowMs()
    const st = state.get(key)
    st.lastInboundAt = ts
    pushRing(inbound, key, ts)
    remember(ev)
  }

  /** 记录一条出站（内核的 afterSend 调；用于"自己发言占比"） */
  function noteOutbound(target) {
    const key = String(target ?? '')
    if (!key) return
    pushRing(outbound, key, nowMs())
  }

  /** 主动接话轮里真的发出了一条 → 记在最近事件上（控制台"最近"里显示已接） */
  function markSent(chatKey) {
    for (let i = fired.length - 1; i >= 0; i -= 1) {
      if (fired[i].chatKey === chatKey && !fired[i].sent && nowMs() - fired[i].at < 10 * 60000) {
        fired[i].sent = true
        return
      }
    }
  }

  function hourIntervalMs() {
    const n = Math.max(0, num(cfg.reply.hourlyMax, 0))
    return n > 0 ? HOUR / n : Infinity
  }

  function opportunityGapMs() {
    return Math.max(num(cfg.reply.minGapMs, 900000), hourIntervalMs())
  }

  /** 某群的"下一次机会"状态（懒创建；开机后第一次随机错开，避免重启瞬间一起开口） */
  function oppOf(chatKey) {
    let o = opp.get(chatKey)
    if (!o) {
      const gap = opportunityGapMs()
      const wait = Number.isFinite(gap) ? gap * (0.4 + Math.random() * 0.6) : Infinity
      o = {
        dueAt: Number.isFinite(wait) ? nowMs() + wait : Infinity,
        windowUntil: 0, fired: 0, missed: 0,
        lastAt: 0, // 从没拿到过机会（热更新时按"首次错开"处理，见 apply）
      }
      opp.set(chatKey, o)
    }
    return o
  }

  /**
   * 这条线现在忙不忙：宿主登记的回合（正在跑 / 已 admission 等 turn/start）
   * **加上**本模块自己"已起念、还没交成回合"的那一段。
   * 后者必须算：起念到内核拿到 turnCtx 之间有拉群上文的 await，
   * 这段空窗里 isBusy 若返回 false，同一条线会连着起两轮（双倍 token，还会顶掉别人的回合）。
   */
  function busy(chatKey) {
    const key = String(chatKey ?? '')
    if (firing.has(key)) return true
    return !!isBusy(key)
  }

  /** 从宿主事件/环算兴趣分（给自检与日志看；也供外部插件调用） */
  function interestFor(ev = {}) {
    const key = String(ev.chatKey ?? '')
    const st = key ? state.get(key) : { lastSendAt: 0 }
    const now = nowMs()
    const list = (rings.get(key) || []).filter((m) => now - m.ts < 5 * 60000)
    const recentOut = (outbound.get(key) || []).filter((t) => now - t < 5 * 60000)
    const total = list.length + recentOut.length
    const features = {
      mentionBot: !!ev.mentionedSelf,
      atOther: /@\d{4,}/.test(String(ev.text ?? '')),
      hasQuestion: /[?？]/.test(String(ev.text ?? '')),
      placeholderOnly: /^\s*\[(表情包|图片|语音|文件|卡片)/.test(String(ev.text ?? '')),
      selfRatio: total > 0 ? recentOut.length / total : 0,
      recentCount: list.length,
      secondsSinceBot: (now - Number(st.lastSendAt || 0)) / 1000,
      pendingCount: busy(key) ? 1 : 0,
    }
    return { ...scoreFeatures(features, cfg.reply.weights), features }
  }

  /** 到点后进入"窗口"；窗口过期 = 这次机会作废（宁可少说，不硬凑） */
  function ensureWindow(chatKey, now) {
    const o = oppOf(chatKey)
    if (now < o.dueAt) return null
    if (!o.windowUntil) o.windowUntil = now + Math.max(60000, num(cfg.reply.topicWindowMs, 600000))
    if (now > o.windowUntil) {
      o.windowUntil = 0
      o.dueAt = now + opportunityGapMs()
      o.lastAt = now // 这次机会用掉了（作废）：下一次按它 + 新间隔重算
      o.missed += 1
      log.info(`[主动接话] ${chatKey} 本次没有合适时机，放弃（下次约 ${Math.round(opportunityGapMs() / 60000)} 分钟后）`)
      return null
    }
    return o
  }

  /** 真正起一轮主动接话：先记账（防止模型/失败反复触发），再交给内核起回合 */
  function fire(chatKey, gid, reason, score) {
    const o = oppOf(chatKey)
    const now = nowMs()
    o.windowUntil = 0
    o.dueAt = now + opportunityGapMs()
    o.lastAt = now
    o.fired += 1
    fired.push({ at: now, chatKey, gid, reason, score: Number(score) || 0, sent: false })
    while (fired.length > 30) fired.shift()
    log.info(`[主动接话] ${chatKey} 起念（${reason === 'silence' ? '冷场找话' : '话题合适'}，兴趣分 ${(Number(score) * 100).toFixed(0)}%）`)
    if (typeof onProactiveTurn !== 'function') return
    // 记账到"回合真正注册"之前：内核那边要先拉群上文（100–500ms）才有 turnCtx，
    // 这段空隙里本群必须算忙（见 busy()），否则同一瞬间的另一次判定会再起一轮。
    firing.add(String(chatKey))
    Promise.resolve()
      .then(() => onProactiveTurn({ chatKey, groupId: gid, reason, score }))
      .catch((e) => log.error(`[主动接话] 起回合失败 ${chatKey}: ${e.stack || e.message}`))
      .finally(() => firing.delete(String(chatKey)))
  }

  /**
   * 一条**没唤醒机器人**的群消息进来后：看看要不要把它捡成"接话时机"。
   * 内核在管线跑完后调（有 wake 的消息不进来，避免被叫时同时主动插话）。
   */
  function consider(ev) {
    if (!cfg.reply.enabled || num(cfg.reply.hourlyMax, 0) <= 0) return
    if (!ev?.isGroup) return
    const key = String(ev.chatKey ?? '')
    if (!key) return
    const gid = String(ev.groupId ?? key.replace(/^group:/, ''))
    if (!allowedGroups().has(gid)) return
    if (busy(key)) return // 这个群正在被叫的一轮里（或主动接话已经在准备），不抢
    const now = nowMs()
    const o = ensureWindow(key, now)
    if (!o) return
    const text = String(ev.text || '').trim()
    // 窗口里至少得有几条消息才按"话题"挑时机：单条孤零零的消息不接（冷场路径另算）
    const recent = (rings.get(key) || []).filter((m) => now - m.ts < Math.max(60000, num(cfg.reply.topicWindowMs, 600000) / 2))
    if (recent.length < Math.max(1, num(cfg.reply.topicMinMsgs, 3))) return
    const last = recent[recent.length - 1]
    // 纯表情/图/太短的：不按话题接（分值也会很低，这里先挡一道省计算）
    if (!text || last?.placeholderOnly || last?.short) return
    const { score, logit } = interestFor(ev)
    const threshold = thresholdForSensitivity(ev._scratch?.groupSensitivity ?? cfg.reply.sensitivity)
    log.debug(`[主动接话] ${key} 兴趣分 ${(score * 100).toFixed(0)}% / 门槛 ${(threshold * 100).toFixed(0)}%（logit ${logit.toFixed(2)}）`)
    if (score >= threshold) fire(key, gid, 'topic', score)
  }

  /** 冷场找话是否开启（关 = 只由入站消息驱动「话题合适时接话」，不再定时找话）。 */
  const silenceOn = () => cfg.reply.silenceEnabled !== false

  /** 冷场：到点了、群又安静够久 → 直接起一轮"找话"（不等消息） */
  function tick() {
    if (!silenceOn()) return
    if (!cfg.reply.enabled || num(cfg.reply.hourlyMax, 0) <= 0 || !onProactiveTurn) return
    const now = nowMs()
    for (const gid of allowedGroups()) {
      const key = `group:${gid}`
      const st = state.get(key)
      const silence = now - Number(st.lastInboundAt || 0)
      if (silence < num(cfg.reply.coldSilenceMs, 300000)) continue
      if (busy(key)) continue
      const o = ensureWindow(key, now)
      if (!o) continue
      o.windowUntil = now // 立即用掉窗口，避免下个 tick 重复
      fire(key, gid, 'silence', 1)
    }
  }

  /**
   * 装好回调并按需启动调度：**主动接话默认关**（`enabled:false`）时只记回调、不装定时器，
   * 免得"关着却每 30s 空跑一次"。配置热改成开启后 apply() 会重新 start。
   */
  function start(opts = {}) {
    if (typeof opts.onProactiveTurn === 'function') onProactiveTurn = opts.onProactiveTurn
    if (typeof opts.isBusy === 'function') isBusy = opts.isBusy
    if (timer) clearInterval(timer)
    timer = null
    if (!proactiveEnabled()) return null
    // 冷场找话关掉时不需要定时器：接话机会只由入站消息触发（topic 路径）
    if (!silenceOn()) return null
    timer = setInterval(() => {
      try { tick() } catch (e) { log.error(`[主动接话] tick 异常: ${e.message}`) }
    }, 30000)
    timer.unref?.()
    return timer
  }

  function stop() {
    if (timer) clearInterval(timer)
    timer = null
    for (const key of [...pending.keys()]) flush(key)
  }

  // ── 静默合批（与旧版同一套语义，别动） ──────────────────────
  /**
   * 把一轮"已唤醒"的提交推迟 windowMs，窗口内的后续唤醒消息并进来。
   * @param {object} ev 已唤醒事件（ev.wake 有值）
   * @param {(ev:object)=>Promise} run 真正执行的入口
   */
  function submit(ev, run) {
    const c = cfg.merge
    // 主动接话轮与入群欢迎轮都是"系统自己发起的轮"，不和群友消息合批（会被延迟/串进普通对话）
    // 2026-11-11：**私聊也合批**。原来这里写死 `!ev.isGroup → 直接发车`，于是主人在私聊
    // 一句一句地把话说完的过程中，她每句都立刻接——"话说到一半就被插嘴"。
    // 现在私聊同样等一小段（默认 1.5s / 对话进行中 3s，上限 6s）；不想要的把 merge.includePrivate 关掉。
    const allowPrivate = c.includePrivate !== false
    if (!c.enabled || (!ev?.isGroup && !allowPrivate) || ev.wake?.kind === 'proactive' || ev.wake?.kind === 'welcome') return runSerial(String(ev?.chatKey), () => run(ev))
    const key = String(ev.chatKey)
    const ring = inbound.get(key) || []
    const prev = ring.length >= 2 ? ring[ring.length - 2] : 0
    const now = Number(ev.time) > 0 ? Number(ev.time) : nowMs()
    const gap = prev > 0 ? now - prev : 0
    if (gap > num(c.skipIfSlowMs, 30000) && !pending.has(key)) return runSerial(key, () => run(ev))

    const slot = pending.get(key) || { evs: [], firstAt: nowMs(), timer: null, run }
    slot.evs.push(ev)
    slot.run = run
    if (slot.timer) clearTimeout(slot.timer)
    const baseWait = gap > 0 && gap <= num(c.activeGapMs, 15000)
      ? num(c.windowActiveMs, 4000)
      : num(c.windowMs, 800)
    // ── 延迟回复（2026-12-04，控制台「聊天」下的独立开关）───────────────
    // 他还在说话（结尾是逗号、或者停在"然后/因为/就是"这类连接词上）→ 再多等一会儿，
    // 期间他补了下半句就并进同一轮；2 秒内没后续就照常回。
    // 判断用启发式而不是再调一次模型：每条消息多一次模型调用要多 1s、还不稳定，
    // 伪判的代价只是多等 2 秒（可接受）。
    const dr = cfg.delayReply || {}
    const unfinished = dr.enabled !== false && looksUnfinished(lastTextOf(slot.evs))
    const extraWait = unfinished ? Math.max(0, Number(dr.waitMs) || 2000) : 0
    if (extraWait > 0) {
      const tail = lastTextOf(slot.evs).slice(-12)
      log.info(`[延迟回复] ${key} 判为还没说完（结尾「${tail}」）→ 多等 ${extraWait}ms`)
    }
    const waited = nowMs() - slot.firstAt
    const cap = num(c.maxWaitMs, 6000) + extraWait
    const wait = Math.max(0, Math.min(baseWait + extraWait, cap - waited))
    slot.timer = setTimeout(() => flush(key), wait)
    slot.timer.unref?.()
    pending.set(key, slot)
    return undefined
  }

  /**
   * 同一条线的轮次串行执行：前一个跑完（含 before-turn 里耗时的转发/识图）再跑下一个。
   * 返回 Promise，调用方可以不管（合批路径）也可以 await。
   */
  function runSerial(key, fn) {
    const k = String(key || '')
    const prev = running.get(k) || Promise.resolve()
    const task = prev
      .then(() => fn())
      .catch((e) => log.error(`[合批] 执行失败 ${k}: ${e.stack || e.message}`))
    running.set(k, task)
    task.finally(() => { if (running.get(k) === task) running.delete(k) })
    return task
  }
  /** 把缓冲里的一批并成一条事件，交给最近一次提交的 run */
  function flush(key) {
    const slot = pending.get(key)
    if (!slot) return
    pending.delete(key)
    if (slot.timer) clearTimeout(slot.timer)
    return runSerial(key, () => mergeAndRun(slot, key))
  }

  function mergeAndRun(slot, key) {
    const evs = slot.evs.filter(e => !e._scratch?.ticket?.recalled)
    const last = evs[evs.length - 1]
    if (!last) return
    if (evs.length > 1) {
      // 群友昵称/正文是用户可控：单行化后拼 `[昵称]: 正文`，一行一条的结构不能被人肉换行拆开。
      // 正文 keepLeadingBracket（它跟在 `[昵称]: ` 后面，不在行首）。
      const head = evs.slice(0, -1)
        .map((e) => `[${sanitizePromptUserText(String(e.sender?.card || e.sender?.name || e.sender?.qq || '?'))}]: ${sanitizePromptUserText(e.text || '', { keepLeadingBracket: true })}`)
        .join('\n')
      last.text = `${head}\n${last.text || ''}`.trim()
      const hints = []
      for (const e of evs) for (const h of (e.hint || [])) if (!hints.includes(h)) hints.push(h)
      last.hint = hints
      const parts = evs.flatMap((e) => (Array.isArray(e.imageParts) ? e.imageParts : []))
      const paths = evs.flatMap((e) => (Array.isArray(e.imagePaths) ? e.imagePaths : []))
      if (parts.length) last.imageParts = parts
      if (paths.length) last.imagePaths = [...new Set(paths)]
      const quoted = evs.map((e) => e._scratch?.quoteText).find(Boolean)
      if (quoted && !last._scratch?.quoteText) last._scratch.quoteText = quoted
      last._scratch.mergedCount = evs.length
      log.info(`[合批] ${key} ${evs.length} 条 → 1 轮（等 ${nowMs() - slot.firstAt}ms）`)
    }
    // 串行：这条线上一个轮次跑完再跑下一个（不再并发抢模型）
    last._scratch ??= {}
    last._scratch.batch = evs.map(e => e._scratch?.ticket).filter(Boolean)
    return slot.run(last)
  }

  /**
   * 按**当前**配置重算已缓存群的"下一次机会"（apply = 配置热更新入口调它）。
   * 只改 dueAt/windowUntil，不动 fired/missed 统计；不知道上一篇历史，所以不做别的猜测。
   */
  function recomputeOpportunities() {
    const gap = opportunityGapMs()
    const now = nowMs()
    for (const o of opp.values()) {
      if (!o) continue
      if (!Number.isFinite(gap)) {
        // 间隔无限大（hourlyMax=0 之类）＝不会有下一次；重新开启时 apply 会再算回来
        o.dueAt = Infinity
        o.windowUntil = 0
        continue
      }
      const lastAt = Number(o.lastAt) || 0
      if (lastAt > 0) {
        o.dueAt = Math.max(now, lastAt + gap)
        // dueAt 被推回未来 = 现在不在窗口里（窗口只在 dueAt 之后才开）
        if (now < o.dueAt) o.windowUntil = 0
      } else if (!Number.isFinite(o.dueAt) || o.dueAt > now + gap) {
        // 还没起过念：保留开机时的随机错开，但别拖得比"现在 + 新间隔"更久
        o.dueAt = now + gap
      }
    }
  }

  // ── 配置 / 状态 ─────────────────────────────────────────────
  function apply(pacingCfg) {
    cfg = normalize(pacingCfg)
    // 群集合变了：清掉不再允许的群的调度状态（防止旧群继续按旧间隔起念）
    const allow = allowedGroups()
    for (const key of [...opp.keys()]) {
      if (!allow.has(key.replace(/^group:/, ''))) opp.delete(key)
    }
    for (const key of [...rings.keys()]) {
      if (!allow.has(key.replace(/^group:/, ''))) rings.delete(key)
    }
    // 开关热更新：开了就装调度，关了就连定时器一起停（不空跑）
    if (proactiveEnabled() && !timer && onProactiveTurn) start()
    else if (!proactiveEnabled() && timer) { clearInterval(timer); timer = null }
    // 间隔热更新：dueAt 是首次用**当时的** opportunityGapMs 算好缓存的，这里必须按新间隔重算，
    // 否则控制台把 60 分钟档改成 10 分钟档后，已缓存的群还要再等一整个旧间隔（面板 nextAt 也是旧值）。
    // 规则：dueAt = max(现在, lastAt + 新间隔) —— lastAt 是上一次真正拿到机会的时刻，
    //       绝不把"下一次"提前到"刚刚"，免得一改配置就立刻插一句。
    //       lastAt=0（还没起过念的群）保留开机时的随机错开，但不得比"现在 + 新间隔"更晚。
    recomputeOpportunities()
    const r = cfg.reply
    // 同一份配置只打一行（启动时 apply + 控制台热改可能重复触发）
    const stamp = JSON.stringify([r, cfg.merge])
    if (stamp === lastLogged) return cfg
    lastLogged = stamp
    try {
      log.info(`节奏：主动接话=${r.enabled && r.hourlyMax > 0 ? '开' : '关'}`
        + `（每小时≤${r.hourlyMax}次，间隔≥${Math.round(opportunityGapMs() / 60000)}分钟，`
        + (silenceOn() ? `冷场≥${Math.round(num(r.coldSilenceMs, 300000) / 60000)}分钟` : '只在群里有新消息时接')
        + `，敏感度${Math.round(clamp01(r.sensitivity) * 100)}%，群${Object.keys(r.groups).join('/') || '（无）'}）`
        + ` 合批=${cfg.merge.enabled ? '开' : '关'}(${num(cfg.merge.windowMs, 800)}/${num(cfg.merge.windowActiveMs, 4000)}ms 冷清/在聊)`)
    } catch { /* 日志失败不影响配置生效 */ }
    return cfg
  }

  /** 主动接话总开关（控制台/内核用；关掉 = 连"要不要插一句"的念头都不起） */
  function proactiveEnabled() {
    return cfg.reply.enabled !== false && num(cfg.reply.hourlyMax, 0) > 0
  }

  /** 允许主动接话的群号列表（给内核开机播种"最后一条消息时间"用） */
  function allowedGroupIds() {
    return [...allowedGroups()]
  }

  /** 控制台状态：本小时用了几次 / 最近几次的去向（"已接 / 没发"） */
  function stats() {
    const now = nowMs()
    const hourAgo = now - HOUR
    const groups = [...allowedGroups()].map((gid) => {
      const key = `group:${gid}`
      const list = fired.filter((e) => e.chatKey === key && e.at > hourAgo)
      const last = [...fired].reverse().find((e) => e.chatKey === key)
      const o = opp.get(key)
      return {
        groupId: gid,
        used: list.length,
        max: Math.max(0, num(cfg.reply.hourlyMax, 0)),
        lastAt: last ? last.at : null,
        lastSent: last ? !!last.sent : null,
        lastReason: last ? last.reason : null,
        lastScore: last ? last.score : null,
        nextAt: o && Number.isFinite(o.dueAt) ? o.dueAt : null,
      }
    })
    return {
      ok: true,
      enabled: proactiveEnabled(),
      hourlyMax: Math.max(0, num(cfg.reply.hourlyMax, 0)),
      minGapMs: opportunityGapMs(),
      sensitivity: clamp01(cfg.reply.sensitivity),
      threshold: thresholdForSensitivity(cfg.reply.sensitivity),
      groups,
      recent: fired.slice(-8).reverse().map((e) => ({
        at: e.at, groupId: e.gid, reason: e.reason, sent: !!e.sent, score: e.score,
      })),
    }
  }

  return {
    apply, start, stop,
    noteInbound, noteOutbound,
    markProactiveSent: markSent,
    submit, flush,
    consider,
    interestFor,
    proactiveEnabled, allowedGroupIds, stats,
    nextOpportunityAt: (chatKey) => {
      const o = opp.get(String(chatKey))
      return o && Number.isFinite(o.dueAt) ? o.dueAt : null
    },
    tickNow: tick,
    get config() { return cfg },
  }
}
