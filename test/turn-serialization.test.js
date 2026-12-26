/**
 * test/turn-serialization.test.js — 同一条线的轮次必须串行（2026-12-04 真机）。
 *
 * 事故现场：一条合并转发要处理 22 张图（≈14s），这期间主人又发了一句；
 * 第二个轮次抢在第一个之前把 prompt 交给模型 → 她先回「还是空的」，
 * 过一会儿又回「看完了…」——两句自相矛盾，顺序也乱。
 *
 * 这里锁：两条消息几乎同时进来时，第二个 prompt 必须等第一个跑完。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { bootKernel, emitRaw, waitFor, privateEvent } from './helpers.mjs'

test('同一条线：前一轮没跑完，下一轮不许插队', async (t) => {
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false } } } })
  t.after(() => h.dispose())

  const order = []
  h.ctx.setPromptHandler(async () => {
    const n = order.length
    order.push(`start${n}`)
    await new Promise((r) => setTimeout(r, 250))
    order.push(`end${n}`)
  })

  // 故意不等第一条跑完就丢第二条（真实场景：转发还在处理，人又发了一句）
  const p1 = emitRaw(h.kernel, privateEvent({ text: '第一条', messageId: 9001 }))
  await new Promise((r) => setTimeout(r, 30))
  const p2 = emitRaw(h.kernel, privateEvent({ text: '第二条', messageId: 9002 }))
  await Promise.all([p1, p2])
  await waitFor(() => order.length >= 4, { label: '两轮跑完' })

  assert.equal(order.length, 4, `应该正好两轮，实际：${order.join(',')}`)
  // 串行 = 严格 start/end 交替；并发会变成 start,start,end,end
  assert.deepEqual(order.map((x) => (x.startsWith('start') ? 's' : 'e')), ['s', 'e', 's', 'e'],
    `轮次不能交叉，实际：${order.join(',')}`)
})
