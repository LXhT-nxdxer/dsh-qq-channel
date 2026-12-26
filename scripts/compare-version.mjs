#!/usr/bin/env node
// 仅读取本地 Git 引用或另一份源码。目录模式只比较发布文件，不扫描实例数据。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const arg = process.argv[2] || 'origin/main'
const dir = path.resolve(arg)
const compareDir = fs.existsSync(dir) && fs.statSync(dir).isDirectory()
const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
const rev = compareDir ? null : git(['rev-parse', '--verify', '--end-of-options', arg + '^{commit}']).trim()
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json')))
const other = JSON.parse(compareDir ? fs.readFileSync(path.join(dir, 'package.json')) : git(['show', rev + ':package.json']))
if (other.name !== pkg.name) throw Error('插件包名不匹配')
const digest = data => createHash('sha256').update(data.toString().replaceAll('\r\n', '\n')).digest('hex')
function files(base, entries) {
  const result = new Map()
  function collect(name) {
    const file = path.resolve(base, name)
    if (!file.startsWith(path.resolve(base) + path.sep) || !fs.existsSync(file)) return
    const st = fs.lstatSync(file)
    if (st.isSymbolicLink()) return
    if (st.isDirectory()) {
      for (const child of fs.readdirSync(file)) collect(name + '/' + child)
    } else if (st.isFile()) result.set(name, digest(fs.readFileSync(file)))
  }
  for (const name of entries) collect(name)
  return result
}
const entries = ['package.json', ...pkg.files]
const local = files(root, entries)
const remote = compareDir ? files(dir, entries) : new Map()
if (rev) {
  const names = git(['ls-tree', '-r', '--name-only', '-z', rev, '--', ...entries]).split('\0').filter(Boolean)
  for (const name of names) remote.set(name, digest(git(['show', rev + ':' + name])))
}
console.log('当前版本', pkg.version, '对照版本', other.version, rev?.slice(0, 8) || dir)
let count = 0
for (const name of new Set([...local.keys(), ...remote.keys()])) {
  if (local.get(name) === remote.get(name)) continue
  count++
  console.log(!local.has(name) ? '仅对照端' : !remote.has(name) ? '仅当前端' : '内容不同', name)
}
console.log('发布文件差异', count)
process.exitCode = count ? 1 : 0
