/**
 * test/forward-images.test.js — 合并转发里的图片也要能被"看见"（2026-12-04）。
 *
 * 真机：主人转发一段聊天记录，她回「一堆图全糊着 / 转过来就剩一排占位 / 真看不到」。
 * 根因：`renderForward` 只抽文字，转发里的图段全变成 `[图片]` 占位，从来不进识图管线。
 *
 * 这里锁 `collectForwardImages`：从转发内容里挑出图片源（file/url）、去重、限量。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { collectForwardImages, collectForwardImagesFromItems, renderForward } from '../kernel/format.js'

const img = (file, url = '') => ({ type: 'image', data: { file, url } })
const txt = (text) => ({ type: 'text', data: { text } })

test('从内联 content 里挑出图片（file 优先，带 url 也认）', () => {
  const fwd = {
    content: [
      { sender: { nickname: 'A' }, message: [txt('看这个'), img('a.jpg', 'https://x/a.jpg')] },
      { sender: { nickname: 'B' }, message: [img('b.jpg'), txt('哈哈')] },
    ],
  }
  const list = collectForwardImages(fwd)
  assert.deepEqual(list.map((x) => x.file), ['a.jpg', 'b.jpg'])
  assert.equal(list[0].url, 'https://x/a.jpg')
})

test('去重 + 限量：同一张只算一次，超过 limit 就停', () => {
  const fwd = {
    content: [
      { message: [img('a.jpg'), img('a.jpg')] },
      { message: [img('b.jpg'), img('c.jpg'), img('d.jpg')] },
    ],
  }
  assert.equal(collectForwardImages(fwd, { limit: 2 }).length, 2)
  assert.deepEqual(collectForwardImages(fwd).map((x) => x.file), ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'])
})

test('message 是 CQ 字符串时也能认', () => {
  const fwd = { messages: [{ message: '看看[CQ:image,file=x.gif,url=https://x/x.gif]这张' }] }
  const list = collectForwardImages(fwd)
  assert.equal(list.length, 1)
  assert.equal(list[0].file, 'x.gif')
})

test('纯文字 / 空转发 → 空数组，不炸', () => {
  assert.deepEqual(collectForwardImages({ content: [{ message: [txt('只有字')] }] }), [])
  assert.deepEqual(collectForwardImages(null), [])
  assert.deepEqual(collectForwardImages({}), [])
})

test('对照：renderForward 里图片确实是占位符（这就是要补图的原因）', () => {
  const rendered = renderForward({ content: [{ sender: { nickname: 'A' }, message: [txt('看图'), img('a.jpg')] }] })
  assert.match(rendered, /\[图片\]/, '文字版只剩占位 —— 所以必须另外把图捞出来送识图')
})

// ── 2026-12-04 真机回归：用线上抓到的真实结构 ────────────────────────
import fsx from 'node:fs'
import pathx from 'node:path'
const realFwd = JSON.parse(fsx.readFileSync(pathx.join(import.meta.dirname, 'fixtures', 'forward-real.json'), 'utf8'))

test('真机结构：renderForward 只剩 [图片] 占位（所以要另挑图）', () => {
  const text = renderForward(realFwd)
  assert.match(text, /第一条示例正文/)
  assert.equal((text.match(/\[图片\]/g) || []).length, 2)
})

test('真机结构：collectForwardImages 能挑出 2 张（file+url 都在）', () => {
  const imgs = collectForwardImages(realFwd)
  assert.equal(imgs.length, 2)
  assert.ok(imgs[0].file.endsWith('.png'))
  assert.ok(/^https:\/\//.test(imgs[0].url))
})

test('真机结构：collectForwardImagesFromItems（内核用的那个）也拿到 2 张', () => {
  const imgs = collectForwardImagesFromItems([{ content: realFwd.messages }])
  assert.equal(imgs.length, 2)
})

test('多条转发去重 + 总上限 8', () => {
  const many = Array.from({ length: 6 }, (_, i) => ({
    content: [{ message: [{ type: 'image', data: { file: `x${i}.png`, url: `https://e/${i}` } }] }],
  }))
  assert.equal(collectForwardImagesFromItems(many, { perItem: 4, max: 8 }).length, 6)
  const dup = [{ content: realFwd.messages }, { content: realFwd.messages }]
  assert.equal(collectForwardImagesFromItems(dup).length, 2, '同两张重复出现只算一次')
})
