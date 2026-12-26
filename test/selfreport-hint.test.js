/**
 * test/selfreport-hint.test.js — 「别陈述自己」每轮提醒（2026-11-13）。
 *
 * 真机：2080 条里 11 条犯这个（表功 / 承诺 / 解释动机 / 汇报过程）：
 *   「我这次也没催你」「以后我这边不存这种」「我保证记住」「我刚去实测了」
 * 人设里写了规则，但长回合里模型会漂回"助手腔"，所以每轮再补一句短提醒。
 *
 * 这里锁两件事：
 *   ① 默认每轮都带这句提醒（模型能看见）
 *   ② 控制台关掉 selfReportHint 后不再注入（给不想付这点 token 的人留开关）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { bootKernel, emitRaw, waitFor, privateEvent } from './helpers.mjs'

const HINT = '别陈述自己'

async function boot(t, pluginConfig = {}) {
  const h = await bootKernel({
    config: {
      pacing: { merge: { enabled: false } },
      pluginConfig: {
        'persona-voice': { quoteEnforce: false, ...pluginConfig },
      },
    },
  })
  t.after(() => h.dispose())
  const prompts = []
  h.ctx.setPromptHandler(async (req) => {
    prompts.push(String(req.content?.map((b) => b.text || '').join('\n') ?? ''))
  })
  return { h, prompts }
}

test('默认：每轮 prompt 里带「别陈述自己」提醒', async (t) => {
  const { h, prompts } = await boot(t)
  await emitRaw(h.kernel, privateEvent({ text: '在吗', messageId: 8101 }))
  await waitFor(() => prompts.length >= 1, { label: '一轮' })
  assert.ok(prompts[0].includes(HINT), `prompt 应含提醒，实际：${prompts[0].slice(0, 200)}`)
})

test('开关关掉：不再注入这句提醒', async (t) => {
  const { h, prompts } = await boot(t, { selfReportHint: false })
  await emitRaw(h.kernel, privateEvent({ text: '在吗', messageId: 8102 }))
  await waitFor(() => prompts.length >= 1, { label: '一轮' })
  assert.ok(!prompts[0].includes(HINT), '关掉之后不该再出现提醒')
})
