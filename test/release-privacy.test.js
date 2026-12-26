import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync, execFileSync } from 'node:child_process'

// 只用虚构数据，检查公开 CI 能阻止泄露但不会把命中值再发到日志里。
test('隐私检查覆盖测试、文件名和注释，错误信息不输出命中内容', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-release-check-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  git('init', '-q')
  fs.mkdirSync(path.join(dir, 'scripts'))
  fs.mkdirSync(path.join(dir, 'test'))
  const script = 'scripts/check-no-secrets.mjs'
  fs.copyFileSync(path.resolve(import.meta.dirname, '..', script), path.join(dir, script))
  fs.writeFileSync(path.join(dir, 'package.json'), '{"files":[]}')
  const name = 'fixture-' + 'identity'
  const number = ['92345', '67891'].join('')
  const email = ['fixture', 'invalid.test'].join('@')
  const sample = path.join(dir, 'test', name + '.js')
  fs.writeFileSync(sample, '// @' + number + '\n// ' + email)
  git('add', '-f', 'test')
  const run = () => spawnSync(process.execPath, [script], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, QQ_BOT_PRIVATE_NAMES: name },
  })
  const result = run()
  assert.equal(result.status, 1)
  const log = result.stdout + result.stderr
  for (const rule of ['qq:bare', 'private-email', 'private-name']) assert.ok(log.includes(rule))
  for (const value of [name, number, email]) assert.ok(!log.includes(value))
  fs.renameSync(sample, path.join(dir, 'test', 'sample.js'))
  fs.writeFileSync(path.join(dir, 'test', 'sample.js'), '// @10001')
  git('add', '-A', 'test')
  assert.equal(run().status, 0)
})
