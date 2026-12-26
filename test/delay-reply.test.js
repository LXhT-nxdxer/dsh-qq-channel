/**
 * test/delay-reply.test.js — 延迟回复：他还没说完就先等着（2026-12-04）。
 *
 * 需求原文：「每次读到用户输入的时候，先自行判断有没有说完，没有就先等 2 秒，
 * 要是没收到后面的回复再回消息」。
 *
 * 判断用启发式（`looksUnfinished`）：结尾是逗号/连接词就算没说完。
 * 这里锁三件事：判据、判中后真的多等、关掉后不额外等。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { looksUnfinished } from '../kernel/pacing.js'
import { bootKernel, emitRaw, waitFor, privateEvent } from './helpers.mjs'

test('判据：结尾逗号 / 半截连接词 → 没说完', () => {
  assert.equal(looksUnfinished('我想问你个事，'), true)
  assert.equal(looksUnfinished('就是那个'), true, '停在「那个」上')
  assert.equal(looksUnfinished('因为'), true)
  assert.equal(looksUnfinished('我跟你说'), true)
  assert.equal(looksUnfinished('今天好累…'), true)
})

test('判据：完整句子 / 空串 → 说完了', () => {
  assert.equal(looksUnfinished('在吗'), false)
  assert.equal(looksUnfinished('今天好累啊'), false)
  assert.equal(looksUnfinished('好的'), false)
  assert.equal(looksUnfinished(''), false)
  assert.equal(looksUnfinished(null), false)
})

/** 合批窗口压到 100ms，方便断言"有没有多等"。 */
const FAST_MERGE = { enabled: true, windowMs: 100, windowActiveMs: 100, maxWaitMs: 600, activeGapMs: 15000 }

async function boot(t, delayReply) {
  const h = await bootKernel({ config: { pacing: { merge: FAST_MERGE, delayReply } } })
  t.after(() => h.dispose())
  const stamps = []
  h.ctx.setPromptHandler(async () => { stamps.push(Date.now()) })
  return { h, stamps }
}

test('判中「没说完」→ 多等（150ms 时还没回，之后才回）', async (t) => {
  const { h, stamps } = await boot(t, { enabled: true, waitMs: 300 })
  const t0 = Date.now()
  await emitRaw(h.kernel, privateEvent({ text: '我想问你个事，', messageId: 9101 }))
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(stamps.length, 0, '150ms 时不该已经回（它要再等 300ms）')
  await waitFor(() => stamps.length >= 1, { label: '延迟后的回复' })
  assert.ok(Date.now() - t0 >= 350, `应该等够约 400ms，实际 ${Date.now() - t0}ms`)
})

test('判中「说完了」→ 不多等（只走合批窗口）', async (t) => {
  const { h, stamps } = await boot(t, { enabled: true, waitMs: 3000 })
  const t0 = Date.now()
  await emitRaw(h.kernel, privateEvent({ text: '在吗', messageId: 9102 }))
  await waitFor(() => stamps.length >= 1, { label: '回复' })
  assert.ok(Date.now() - t0 < 1000, `完整句子不该等 3 秒，实际 ${Date.now() - t0}ms`)
})

test('开关关掉 → 半截话也不额外等', async (t) => {
  const { h, stamps } = await boot(t, { enabled: false, waitMs: 3000 })
  const t0 = Date.now()
  await emitRaw(h.kernel, privateEvent({ text: '我想问你个事，', messageId: 9103 }))
  await waitFor(() => stamps.length >= 1, { label: '回复' })
  assert.ok(Date.now() - t0 < 1000, `关掉后不该多等，实际 ${Date.now() - t0}ms`)
})
