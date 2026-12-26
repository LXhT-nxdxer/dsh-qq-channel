import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { bootKernel, emitRaw, privateEvent, groupAtEvent, waitFor, GROUP_ID, ADMIN_QQ } from './helpers.mjs'
import { createMetrics, groupProfile, createRecallRegistry } from '../kernel/operations.js'
import { createMemoryStore } from '../plugins/memory/store.js'
import { createFilter, similar } from '../plugins/stickers/similarity.js'

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-release-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function boot(t, merge = false) {
  const h = await bootKernel({ config: {
    pacing: { merge: { enabled: merge, windowMs: 180, windowActiveMs: 180, includePrivate: true } },
    pluginConfig: {
      'persona-voice': { groupProfiles: JSON.stringify({ [GROUP_ID]: { style: '使用简洁书面语', sensitivity: .75 } }) },
      'memory': { enabled: true }, 'stickers': { enabled: false },
    },
  } })
  t.after(() => h.dispose())
  return h
}

test('同号跨群撤回互不干扰，已提交的消息不再接受撤回', () => {
  const r = createRecallRegistry()
  const ticket = r.track({ chatKey: 'group:1', messageId: 10 }, () => {})
  const raw = { post_type: 'notice', notice_type: 'group_recall', message_id: '10' }
  assert.equal(r.recall({ ...raw, group_id: 2 }), false)
  assert.ok(r.recall({ ...raw, group_id: 1 }))
  assert.ok(ticket.recalled)
  assert.equal(r.recall({ ...raw, group_id: 1 }), false)
})

test('私聊合批移除撤回内容，保留后续消息', async t => {
  const h = await boot(t, true)
  await emitRaw(h.kernel, privateEvent({ text: '这条撤回', messageId: 301 }))
  await emitRaw(h.kernel, privateEvent({ text: '这条保留', messageId: 302 }))
  await emitRaw(h.kernel, { post_type: 'notice', notice_type: 'friend_recall', user_id: ADMIN_QQ, message_id: 301 })
  const req = await waitFor(() => h.ctx._prompts[0])
  assert.match(req.content[0].text, /这条保留/)
  assert.doesNotMatch(req.content[0].text, /这条撤回/)
  assert.equal(h.kernel.status().performance.recalled, 1)
})

test('分群风格只进入目标群的提示词，非法配置回退', async t => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent())
  await emitRaw(h.kernel, privateEvent())
  assert.match(h.ctx._prompts[0].content[0].text, /使用简洁书面语/)
  assert.doesNotMatch(h.ctx._prompts[1].content[0].text, /使用简洁书面语/)
  assert.equal(groupProfile('bad', 1), null)
  assert.equal(groupProfile('{"1":{"sensitivity":2}}', 1).sensitivity, 1)
})

test('统计窗口只保留最近百条，忽略负值', () => {
  const m = createMetrics()
  for (let i = -1; i <= 100; i++) m.observe('阶段', i)
  assert.deepEqual(m.snapshot().stages['阶段'], { n: 100, p50: 50, p95: 95 })
})

test('只保留原有命令，不注册新增的私聊管理指令', async t => {
  const h = await boot(t)
  for (const name of ['care', 'memlist', 'memfix', 'memforget', 'qqstats']) assert.equal(h.kernel.commands.has(name), false)
  for (const name of ['help', 'status', 'cancel']) assert.ok(h.kernel.commands.has(name))
})

test('事实纠错、软遗忘和恢复可跨重载且隔离会话', t => {
  const store = createMemoryStore({ file: path.join(temp(t), 'items.json') })
  const key = 'private:1'
  const { item } = store.add('旧信息', { chatKey: key })
  assert.throws(() => store.revise('group:1', item.id, '错线'))
  store.revise(key, item.id, '新信息')
  assert.match(store.buildStableInjection({ chatKey: key }).text, /新信息/)
  store.revise(key, item.id)
  store.reload()
  assert.equal(store.recall('', { chatKey: key }).length, 0)
  assert.equal(store.buildStableInjection({ chatKey: key }).text, '')
  store.revise(key, item.id, '恢复事实')
  assert.equal(store.recall('', { chatKey: key })[0].item.text, '恢复事实')
})

test('相似静态图去重，局部明显差异和无法解码的图保留', async t => {
  const a = Buffer.alloc(2304, 10)
  const b = Buffer.alloc(2304, 12)
  assert.ok(similar(a, b))
  b[8] = 100
  assert.equal(similar(a, b), false)
  const dir = temp(t)
  fs.writeFileSync(path.join(dir, 'a.png'), a)
  const filter = createFilter(dir, async buf => buf)
  assert.ok(await filter(a, [{ file: 'a.png' }], []))
  assert.equal(await filter(b, [{ file: 'a.png' }], []), false)
  assert.equal(await createFilter(dir, null)(a, [], []), false)
})


test('提交超时会清除占位，下一次提交可正常进行', async t => {
  const h = await boot(t)
  const original = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', ms => original(ms === 90000 ? 20 : ms))
  h.ctx.setPromptHandler(() => new Promise(() => {}))
  const alive = setTimeout(() => {}, 3000)
  t.after(() => clearTimeout(alive))
  await emitRaw(h.kernel, privateEvent({ text: '这一条会超时' }))
  assert.equal(h.kernel.status().performance.timeouts, 1)
  assert.equal(h.kernel.pendingTurns.size, 0)
  h.ctx.setPromptHandler(async () => {})
  await emitRaw(h.kernel, privateEvent({ text: '下一条', messageId: 902 }))
  assert.equal(h.kernel.pendingTurns.size, 1)
})

test('群聊撤回整批后不提交模型', async t => {
  const h = await boot(t, true)
  await emitRaw(h.kernel, groupAtEvent({ messageId: 701 }))
  await emitRaw(h.kernel, { post_type: 'notice', notice_type: 'group_recall', group_id: GROUP_ID, message_id: 701 })
  await h.kernel.pacing.flush('group:' + GROUP_ID)
  assert.equal(h.ctx._prompts.length, 0)
  assert.equal(h.kernel.status().performance.recalled, 1)
})
