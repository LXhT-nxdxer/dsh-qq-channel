// DSH 默认每条 20 个附件。超过上限时仅合并必要的相邻图片，避免整批被拒绝。
export async function prepareNativeImages(parts, sharp, limit = 20) {
  if (parts.length <= limit) return { parts, hint: '' }
  const output = []
  const layout = []
  const missing = []
  let i = 0
  while (i < parts.length) {
    const count = Math.ceil((parts.length - i) / (limit - output.length))
    const start = i
    const batch = parts.slice(i, i + count)
    i += batch.length
    const panels = []
    const positions = []
    let width = 0
    let top = 0
    if (sharp && count > 1) {
      for (const [j, part] of batch.entries()) {
        try {
          const { data, info } = await sharp(Buffer.from(part.data, 'base64'), { limitInputPixels: 64000000 })
            .rotate().resize({ width: 1536, height: 1536, fit: 'inside', withoutEnlargement: true })
            .flatten({ background: '#fff' }).png().toBuffer({ resolveWithObject: true })
          panels.push({ input: data, top, left: 0 })
          positions.push(start + j + 1)
          top += info.height + 10
          width = Math.max(width, info.width)
        } catch { missing.push(start + j + 1) }
      }
    } else {
      positions.push(start + 1)
      for (let j = 1; j < count; j++) missing.push(start + j + 1)
    }
    if (!positions.length) continue
    if (panels.length > 1) {
      const sheet = await sharp({ create: { width, height: top - 10, channels: 3, background: '#ddd' } })
        .composite(panels).jpeg({ quality: 90 }).toBuffer()
      output.push({ mediaType: 'image/jpeg', data: sheet.toString('base64'), name: 'qq-sheet-' + output.length + '.jpg' })
    } else output.push(parts[positions[0] - 1])
    layout.push(positions.join('+'))
  }
  let hint = '[附件顺序] 按输入图片编号，每个逗号分隔一份附件，+ 表示从上到下拼接：' + layout.join(',')
  if (missing.length) hint += '。未能载入第 ' + missing.join('、') + ' 张，请勿猜测'
  return { parts: output, hint }
}
