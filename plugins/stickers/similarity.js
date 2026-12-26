import fs from 'node:fs/promises'
import path from 'node:path'

// 颜色缩略图逐通道比较，局部差异也设限，尽量保留同底图不同文字的表情。
export function similar(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return false
  let total = 0
  for (let i = 0; i < a.length; i++) {
    const diff = Math.abs(a[i] - b[i])
    if (diff > 32) return false
    total += diff
  }
  return total <= 3 * a.length
}

export function createFilter(dir, thumbnail) {
  const cache = new Map()
  return async (bytes, items, batch) => {
    if (!thumbnail || !bytes || bytes.length < 1024 || bytes.length > 2097152) return false
    const sample = await thumbnail(bytes)
    if (!sample) return false
    if (batch.some(other => similar(sample, other))) return true
    const files = new Set(items.map(it => it.file).filter(f => f && path.basename(f) === f))
    for (const f of cache.keys()) if (!files.has(f)) cache.delete(f)
    // 每次只补少量旧图，避免第一次采集阻塞整库。
    let budget = 12
    for (const f of [...files].reverse()) {
      if (!cache.has(f) && budget > 0) {
        budget--
        try {
          const file = path.join(dir, f)
          const stat = await fs.stat(file)
          cache.set(f, stat.size <= 2097152 ? await thumbnail(await fs.readFile(file)) : null)
        } catch { continue }
      }
      if (similar(sample, cache.get(f))) return true
    }
    batch.push(sample)
    return false
  }
}
