/**
 * test/merge-private.test.js — 私聊合批：别在人家话说到一半时插嘴。
 *
 * 真机（2026-11-11）：主人在私聊一句一句地把问题说完，她每句都立刻接过去。
 * 根因：[代码] kernel/pacing.js 的 submit() 写死 `!ev.isGroup → 直接发车`，
 *       合批只对群聊生效，私聊每条消息各起一轮。
 *
 * 现在：merge.includePrivate（默认开）让私聊也进合批；includePrivate=false 恢复旧行为。
 * 这两个方向都要锁住，不然下次有人「顺手简化」又会把私聊踢出去。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { bootKernel, emitRaw, waitFor, privateEvent } from './helpers.mjs'

/** 合批窗口调小，测试才跑得快。 */
const FAST = { enabled: true, windowMs: 180, windowActiveMs: 180, maxWaitMs: 500, skipIfSlowMs: 30000 }

async function boot(t, merge) {
  const h = await bootKernel({ config: { pacing: { merge } } })
  t.after(() => h.dispose())
  const prompts = []
  h.ctx.setPromptHandler(async (req) => {
    prompts.push({ sid: req.sessionId, text: String(req.content?.[0]?.text ?? '') })
  })
  return { h, prompts }
}

/** 连着发三句，间隔小于合批窗口 —— 模拟"一句话一句话地说"。 */
async function sayThreeLines(h) {
  await emitRaw(h.kernel, privateEvent({ text: '我想问你个事', messageId: 7101 }))
  await new Promise((r) => setTimeout(r, 70))
  await emitRaw(h.kernel, privateEvent({ text: '就是那个', messageId: 7102 }))
  await new Promise((r) => setTimeout(r, 70))
  await emitRaw(h.kernel, privateEvent({ text: '算了 没啥', messageId: 7103 }))
}

test('私聊合批：三句连着说 → 只起一轮，且三句都在同一个 prompt 里', async (t) => {
  const { h, prompts } = await boot(t, { ...FAST, includePrivate: true })
  await sayThreeLines(h)
  await waitFor(() => prompts.length >= 1, { label: '第一轮' })
  // 再等一会儿，确认没有第二、第三轮跟出来
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(prompts.length, 1, '三句应该合成一轮，而不是每句都回一次')
  const text = prompts[0].text
  assert.match(text, /我想问你个事/, '第一句要在')
  assert.match(text, /就是那个/, '第二句要在')
  assert.match(text, /算了 没啥/, '第三句要在')
})

test('私聊合批可以关：includePrivate=false 时恢复"每句立刻回"', async (t) => {
  const { h, prompts } = await boot(t, { ...FAST, includePrivate: false })
  await sayThreeLines(h)
  await waitFor(() => prompts.length >= 3, { label: '三轮' })
  assert.ok(prompts.length >= 3, `关掉合批后应该每句一轮，实际 ${prompts.length} 轮`)
})

test('合批总开关关掉 → 群聊/私聊都不等', async (t) => {
  const { h, prompts } = await boot(t, { ...FAST, enabled: false, includePrivate: true })
  await sayThreeLines(h)
  await waitFor(() => prompts.length >= 3, { label: '三轮' })
  assert.ok(prompts.length >= 3, '总开关关了就不该合批')
})
