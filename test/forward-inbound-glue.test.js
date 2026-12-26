/**
 * test/forward-inbound-glue.test.js — 真机「合并转发」入站链路（2026-12-04）。
 *
 * 真机上转发段只有 `{ type: 'forward', data: { id } }`，**没有内联 content**
 * （线上抓包确认），所以内核必须去调 get_forward_msg —— 这一段以前没测过，
 * 之前她只看到「一排占位」就是这么来的。
 *
 * 这里用线上抓到的真实结构（fixtures/forward-real.json）当返回，
 * 断言：① 内核真的拿 id 去查了；② 查回来的文字进了 prompt。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { bootKernel, emitRaw, waitFor, stubNapcat, ADMIN_QQ } from './helpers.mjs'

const realFwd = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'forward-real.json'), 'utf8'))

test('真机转发段（只有 id）：内核会调 get_forward_msg，文字进 prompt', async (t) => {
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false } } } })
  t.after(() => h.dispose())
  stubNapcat(h.kernel)

  const calls = []
  h.kernel.napcat.getForwardMsg = async (id) => { calls.push(String(id)); return realFwd }

  const prompts = []
  h.ctx.setPromptHandler(async (req) => {
    prompts.push(String(req.content?.map((b) => b.text || '').join('\n') ?? ''))
  })

  await emitRaw(h.kernel, {
    post_type: 'message',
    message_type: 'private',
    self_id: 999999,
    user_id: ADMIN_QQ,
    message_id: 7301,
    sender: { user_id: ADMIN_QQ, nickname: '主人' },
    message: [
      { type: 'forward', data: { id: 'REAL-FORWARD-ID' } },
      { type: 'text', data: { text: '看看这个' } },
    ],
    raw_message: '看看这个',
  })

  await waitFor(() => prompts.length >= 1, { label: '一轮' })
  assert.deepEqual(calls, ['REAL-FORWARD-ID'], '必须拿真 id 去查，不能因为没内联内容就放弃')
  const text = prompts[0]
  assert.match(text, /合并转发内容/, '转发正文要进 prompt')
  assert.match(text, /第一条示例正文/, '内层第一条文字要能读到')
})

test('图多的时候：全部读完（不再截断成 8 张）', async (t) => {
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false } } } })
  t.after(() => h.dispose())
  stubNapcat(h.kernel)

  // 12 张图的转发（真机那条有 21 张）
  const many = {
    messages: Array.from({ length: 12 }, (_, i) => ({
      sender: { user_id: 10086, nickname: '某人' },
      message: [{ type: 'image', data: { file: `p${i}.png`, url: `https://e.invalid/${i}` } }],
    })),
  }
  h.kernel.napcat.getForwardMsg = async () => many
  const prompts = []
  h.ctx.setPromptHandler(async (req) => { prompts.push(String(req.content?.map((b) => b.text || '').join('\n') ?? '')) })

  await emitRaw(h.kernel, {
    post_type: 'message', message_type: 'private', self_id: 999999,
    user_id: ADMIN_QQ, message_id: 7302,
    sender: { user_id: ADMIN_QQ, nickname: '主人' },
    message: [{ type: 'forward', data: { id: 'BIG-FORWARD' } }, { type: 'text', data: { text: '看这个' } }],
    raw_message: '看这个',
  })
  await waitFor(() => prompts.length >= 1, { label: '一轮' })
  assert.ok(!prompts[0].includes('张图没看'), '不应再出现「还有 N 张没看」的提示')
  assert.equal((prompts[0].match(/\[图片\]/g) || []).length, 12, '12 张图都要出现在正文里')
})
