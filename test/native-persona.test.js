import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { bootKernel, emitRaw, privateEvent, ADMIN_QQ } from './helpers.mjs'
import { prepareNativeImages } from '../kernel/native-images.js'
import { tidyChat } from '../plugins/persona-voice/style.js'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const part = { data: png, mediaType: 'image/png', name: 'test.png' }
async function boot(t) {
  const h = await bootKernel({ config: {
    vision: { mode: 'native', enabled: true, dropImages: true, baseUrl: 'https://vision.invalid/v1', apiKey: 'test-key' },
    pacing: { merge: { enabled: false }, reply: { style: { splitEnabled: false } } },
    pluginConfig: { stickers: { enabled: false }, humanizer: { delayPerChar: 0, typoPercent: 0 }, 'persona-voice': { kaomojiEvery: 1 } },
  } })
  t.after(() => h.dispose())
  return h
}

test('原生模式忽略旧接口和丢图开关，直发、引用和内联转发都按附件输入', async t => {
  const h = await boot(t)
  assert.equal(h.kernel.status().imageRoute, 'native')
  const file = path.join(h.dataDir, 'demo.png')
  fs.writeFileSync(file, Buffer.from(png, 'base64'))
  const image = { type: 'image', data: { file } }
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('禁止访问第三方') })
  h.kernel.napcat.msgById = async () => ({ sender: { user_id: ADMIN_QQ }, message: [image] })
  for (const [i, seg] of [image, { type: 'reply', data: { id: '300' } },
    { type: 'forward', data: { content: [{ message: [image] }] } }].entries()) {
    const ev = privateEvent({ text: '这是什么', messageId: 100 + i })
    ev.message.push(seg)
    await emitRaw(h.kernel, ev)
    const [body, attachment] = h.ctx._prompts.at(-1).content
    assert.equal(attachment.type, 'image')
    assert.equal(attachment.data, png)
    assert.equal(attachment.mediaType, 'image/png')
    assert.ok(!body.text.includes(h.dataDir))
    assert.doesNotMatch(body.text, /自动识图/)
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('原生打标会话收到图片、不能使用工具，完成后释放', async t => {
  const h = await boot(t)
  h.ctx.sessionController.inspect = async () => ({ events: [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '标签' }] } } }] })
  h.ctx.setPromptHandler(async req => {
    assert.equal(req.content[1].type, 'image')
    const exec = { name: 'mcp__qq__memory_append', agent: { session: { id: req.sessionId } } }
    assert.ok(h.ctx._guards.some(guard => String(guard(exec)).includes('打标')))
    h.ctx.emit('session/event', { id: req.sessionId }, { type: 'turn/end' })
  })
  const r = await h.kernel.dsh.runIsolatedTask({ prompt: '描述表情', imageParts: [part] })
  assert.equal(r.text, '标签')
  assert.equal(h.kernel.visionSessionIds.size, 0)
  assert.equal(h.sent.length, 0)
})

test('超过 20 张时保留先后顺序，缺解码器也不静默漏图', async () => {
  const { parts, hint } = await prepareNativeImages(Array(22).fill(part), null)
  assert.equal(parts.length, 20)
  assert.match(hint, /未能载入第 2、4 张/)
  assert.match(hint, /21,22/)
})

test('长对话每轮更新人设样例，安慰、被夸和原样输出分别处理', async t => {
  const h = await boot(t)
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  const file = path.join(h.dataDir, 'workspace', 'AGENTS.local.md')
  fs.writeFileSync(file, '## 示范对话\n示范甲\n## 权限\n不泄露段落')
  const sid = await h.kernel.dsh.ensureSession('private:' + ADMIN_QQ)
  for (let i = 0; i < 40; i++) await h.kernel.dsh.prompt(sid, '第' + i + '轮')
  for (const req of h.ctx._prompts) {
    assert.equal(req.content[0].text.split('示范甲').length, 2)
    assert.doesNotMatch(req.content[0].text, /不泄露段落/)
  }
  fs.writeFileSync(file, '## 示范对话\n示范乙\n## 权限\n不泄露段落')
  for (const [q, reply, expected] of [
    ['我好累', '我能理解你的感受。', '我在呢 想说说吗'],
    ['你真棒', '谢谢你的认可。', '嘿嘿 被你夸得有点飘啦(//▽//)'],
    ['请原样复述', '我记下了。', '我记下了。'],
  ]) {
    h.ctx.setPromptHandler(async req => {
      await send.execute({ target: 'private:' + ADMIN_QQ, text: reply }, { agent: { session: { id: req.sessionId } } })
    })
    await emitRaw(h.kernel, privateEvent({ text: q, messageId: 900 + h.sent.length }))
    assert.match(h.ctx._prompts.at(-1).content[0].text, /示范乙/)
    assert.equal(h.sent.at(-1).wire, expected)
  }
})

test('去客服套话保留结论，不改写技术内容或引用', () => {
  assert.equal(tidyChat('主人，我刚去查了，明天放假。还有什么可以帮你的吗？'), '明天放假')
  assert.equal(tidyChat('我保证记住。'), '记住啦')
  for (const s of ['“我保证记住。”', '请打开 https://example.invalid/', '我刚去查了，剩余 42GB。']) assert.equal(tidyChat(s), s)
})
