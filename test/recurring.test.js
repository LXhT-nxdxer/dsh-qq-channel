import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { bootKernel, emitRaw, privateEvent, ADMIN_QQ } from './helpers.mjs'
import { collectForwardImages, renderForward } from '../kernel/format.js'
import { runDiagnostics } from '../admin/diagnostics.js'
import { NapCatAdapter } from '../kernel/napcat-adapter.js'

async function boot(t) {
  const h = await bootKernel({ config: {
    pacing: { merge: { enabled: false } },
    pluginConfig: { 'startup-recall': { enabled: true, includePrivate: false, maxChats: 1 }, stickers: { enabled: false } },
  } })
  t.after(() => h.dispose())
  return h
}

test('开机回查使用真实适配器的 id/name 形状，失败、未查的群不推进，重试成功才推进', async t => {
  const h = await boot(t)
  const api = h.kernel.napcat
  api.groupList = async () => [{ id: 12, name: '甲' }, { id: 13, name: '乙' }]
  const run = h.kernel.shared.startupRecallRun
  const file = path.join(h.dataDir, 'state/startup-recall.json')
  const read = () => JSON.parse(fs.readFileSync(file))
  await run()
  assert.ok(read().lastSeenAt['group:12'])
  const old = Date.now() - 60000
  const state = { lastRunAt: old, lastSeenAt: { 'group:12': old, 'group:13': old } }
  fs.writeFileSync(file, JSON.stringify(state))
  api.groupHistory = async () => { throw Error('断线') }
  await run()
  assert.deepEqual(read().lastSeenAt, state.lastSeenAt)
  api.groupHistory = async () => [{ time: old + 1000, message_id: 3, user_id: 42, message: [], raw_message: '[CQ:at,qq=999999] 还在吗' }]
  h.ctx.setPromptHandler(async () => { throw Error('投递失败') })
  await run()
  assert.deepEqual(read().lastSeenAt, state.lastSeenAt)
  h.ctx.setPromptHandler(async () => {})
  assert.equal((await run()).sent, 1)
  assert.ok(read().lastSeenAt['group:12'] > old)
  assert.equal(read().lastSeenAt['group:13'], old)
  assert.equal((await run()).sent, 1)
  assert.equal((await run()).sent, 0)
})

test('历史查询严格模式区分接口错误与正常空列表', async () => {
  const api = new NapCatAdapter({ httpUrl: 'http://127.0.0.1:1' })
  api._post = async () => ({ data: { status: 'failed' } })
  await assert.rejects(api.groupList({ strict: true }))
  await assert.rejects(api.groupHistory(1, 60, { strict: true }))
  await assert.rejects(api.privateHistory(1, 50, { strict: true }))
  assert.deepEqual(await api.groupHistory(1), [])
  api._post = async () => ({ data: { status: 'ok', data: { messages: [] } } })
  assert.deepEqual(await api.groupHistory(1, 60, { strict: true }), [])
})

test('转发内层空数组回退原文，图片占位和取图共用解析', () => {
  const fwd = { messages: [{ message: [], raw_message: '[CQ:image,file=demo.png]说明' }] }
  assert.equal(collectForwardImages(fwd)[0]?.file, 'demo.png')
  assert.match(renderForward(fwd), /\[图片\]说明/)
})

test('前一条还在读取转发时，同一私聊的追问不得抢先提交', async t => {
  const h = await boot(t)
  let unblock, started
  const loading = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  h.kernel.napcat.getForwardMsg = async () => {
    started()
    await gate
    return { messages: [{ message: '前面的转发' }] }
  }
  const ev = privateEvent({ text: '看看转发', messageId: 81 })
  ev.message.unshift({ type: 'forward', data: { id: 'test' } })
  const first = emitRaw(h.kernel, ev)
  await loading
  const second = emitRaw(h.kernel, privateEvent({ text: '看完了吗', messageId: 82 }))
  await new Promise(resolve => setTimeout(resolve, 35))
  unblock()
  await Promise.all([first, second])
  assert.match(h.ctx._prompts[0].content[0].text, /前面的转发/)
  assert.match(h.ctx._prompts[1].content[0].text, /看完了吗/)
})

test('人设卡更新无需换会话，普通消息和后台补回复各带一次，办公会话不注入', async t => {
  const h = await boot(t)
  const file = path.join(h.dataDir, 'workspace', 'persona-anchor.txt')
  fs.writeFileSync(file, '独立人设甲')
  await emitRaw(h.kernel, privateEvent())
  assert.equal(h.ctx._prompts[0].content[0].text.split('独立人设甲').length, 2)
  fs.writeFileSync(file, '独立人设乙')
  const driver = h.kernel.dsh
  await driver.prompt(await driver.ensureSession('private:' + ADMIN_QQ), '补回复')
  assert.match(h.ctx._prompts.at(-1).content[0].text, /独立人设乙/)
  await driver.prompt(await driver.ensureSession('work:' + ADMIN_QQ), '办公')
  assert.doesNotMatch(h.ctx._prompts.at(-1).content[0].text, /独立人设/)
  fs.writeFileSync(file, '')
  await emitRaw(h.kernel, privateEvent({ messageId: 99 }))
  assert.doesNotMatch(h.ctx._prompts.at(-1).content[0].text, /独立人设|每轮自检/)
})

test('普通图和转发图片混发时不会挤掉最后一张，下载失败有明确提示', async t => {
  const h = await boot(t)
  const fetched = []
  h.kernel.napcat.getFile = async f => { fetched.push(f); return null }
  const image = file => ({ type: 'image', data: { file } })
  const ev = privateEvent({ text: '最后一张是什么', messageId: 221 })
  ev.message.push(image('main.png'), { type: 'forward', data: {
    content: Array.from({ length: 12 }, (_, i) => ({ message: [image('part-' + i + '.png')] })),
  } })
  await emitRaw(h.kernel, ev)
  assert.equal(new Set(fetched).size, 13)
  assert.ok(fetched.includes('part-11.png'))
  assert.match(h.ctx._prompts[0].content[0].text, /未下载成功/)
})

test('启动时尚未登录不推进进度，明确引用回复过的消息不再补答', async t => {
  const h = await boot(t)
  const api = h.kernel.napcat
  const run = h.kernel.shared.startupRecallRun
  api.selfId = 0
  assert.ok((await run()).retry)
  api.selfId = 999999
  api.groupList = async () => [{ id: 12 }]
  const old = Date.now() - 60000
  const file = path.join(h.dataDir, 'state/startup-recall.json')
  fs.writeFileSync(file, JSON.stringify({ lastRunAt: old, lastSeenAt: { 'group:12': old } }))
  api.groupHistory = async () => [
    { message_id: 11, user_id: 42, time: old + 1000, message: [{ type: 'at', data: { qq: '999999' } }] },
    { message_id: 12, user_id: 999999, time: old + 2000, message: [{ type: 'reply', data: { id: '11' } }] },
  ]
  assert.equal((await run()).sent, 0)
  assert.equal(h.ctx._prompts.length, 0)
})

test('一键诊断能发现磁盘版本已变化但进程仍使用旧版', async t => {
  const h = await boot(t)
  h.kernel.version = '0.1.0'
  const result = await runDiagnostics({ kernel: h.kernel })
  const runtime = result.checks.find(c => c.id === 'runtime')
  assert.equal(runtime.ok, false)
  assert.match(runtime.detail, /运行版本 0\.1\.0，磁盘版本/)
})
