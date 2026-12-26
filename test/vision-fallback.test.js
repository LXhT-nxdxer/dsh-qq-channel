/**
 * test/vision-fallback.test.js — 识图多模型兜底 + 自检（2026-12-04）。
 *
 * 真机事故：`deepseek-v4.1-flash-1017` 对图片 **HTTP 200 + 空内容**，
 * 日志看起来"成功"，实际她永远说看不到图。
 * 现在：主模型失败（空内容 / HTTP 错 / 超时）就换 fallbacks 里的下一个；
 * 成功过的模型记成 preferred，下次先试它。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { createVision } from '../kernel/vision.js'
import { tmpDir } from './helpers.mjs'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

function imgFile() {
  const f = path.join(tmpDir('vision'), 'a.png')
  fs.writeFileSync(f, PNG)
  return f
}

/** 按模型名回不同内容；空串模拟"返回空内容"。 */
function stubFetch(byModel, calls) {
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body.model)
    const content = byModel[body.model] ?? ''
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content } }] }),
      text: async () => '',
    }
  }
}

const quietLog = { info() {}, warn() {}, debug() {} }

test('主模型返回空 → 自动换 fallback，并记住它', async () => {
  const calls = []
  const prev = globalThis.fetch
  stubFetch({ 'bad-model': '', 'good-model': '一张可爱的猫图' }, calls)
  try {
    const v = createVision({
      cfg: { baseUrl: 'https://x.invalid/v1', apiKey: 'k', model: 'bad-model', fallbacks: 'good-model' },
      log: quietLog,
    })
    const f = imgFile()
    assert.equal(await v.describeImage(f, '描述'), '一张可爱的猫图')
    assert.deepEqual(calls, ['bad-model', 'good-model'], '第一次：先撞主模型再退到备用')

    calls.length = 0
    assert.equal(await v.describeImage(f, '换个提示词'), '一张可爱的猫图')
    assert.deepEqual(calls, ['good-model'], '第二次：直接走成功过的那个，不再先撞坏的')
  } finally { globalThis.fetch = prev }
})

test('全部模型都空 → 返回 null（聊天不哑）', async () => {
  const prev = globalThis.fetch
  stubFetch({ a: '', b: '' }, [])
  try {
    const v = createVision({ cfg: { baseUrl: 'https://x.invalid/v1', apiKey: 'k', model: 'a', fallbacks: ['b'] }, log: quietLog })
    assert.equal(await v.describeImage(imgFile(), '描述'), null)
  } finally { globalThis.fetch = prev }
})

test('自检：有模型能回 → ok，并报出用的是谁', async () => {
  const prev = globalThis.fetch
  stubFetch({ 'bad-model': '', 'good-model': '能看见' }, [])
  try {
    const v = createVision({ cfg: { baseUrl: 'https://x.invalid/v1', apiKey: 'k', model: 'bad-model', fallbacks: 'good-model' }, log: quietLog })
    const r = await v.selfTest()
    assert.equal(r.ok, true)
    assert.equal(r.model, 'good-model')
  } finally { globalThis.fetch = prev }
})

test('自检：全部失败 → ok=false 且带原因', async () => {
  const prev = globalThis.fetch
  stubFetch({ a: '' }, [])
  try {
    const v = createVision({ cfg: { baseUrl: 'https://x.invalid/v1', apiKey: 'k', model: 'a' }, log: quietLog })
    const r = await v.selfTest()
    assert.equal(r.ok, false)
    assert.match(String(r.error), /没返回内容/)
  } finally { globalThis.fetch = prev }
})

test('没配 key → 直接返回 null / 自检给出"未配置"', async () => {
  const v = createVision({ cfg: { baseUrl: '', apiKey: '' }, log: quietLog })
  assert.equal(await v.describeImage(imgFile(), 'x'), null)
  const r = await v.selfTest()
  assert.equal(r.ok, false)
  assert.match(String(r.error), /未配置/)
})
