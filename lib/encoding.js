// VMware can leave .encoding = "GBK" even on modern Windows hosts. Detect
// without replacing invalid sequences. VMDK headers can contain binary data,
// so callers pass only the descriptor field bytes to this decoder.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const gbk = new TextDecoder('gbk', { fatal: true })

export function decodeVmText(bytes) {
  const label = /^\s*\.?encoding\s*=\s*"?([\w-]+)/im.exec(bytes.subarray(0, 1024).toString('latin1'))?.[1]
  if (!/^(gbk|gb2312|cp936|windows-936)$/i.test(label ?? '')) {
    try { return { text: utf8.decode(bytes), encoding: 'utf-8' } } catch { /* legacy files often omit the header */ }
  }
  return { text: gbk.decode(bytes), encoding: 'gbk' }
}

// TextEncoder only writes UTF-8. Build the inverse GBK table once, only if
// a non-ASCII value actually needs to be written to a legacy VMX.
let inverse
function gbkTable() {
  const table = new Map([['€', Buffer.from([0x80])]])
  const decoder = new TextDecoder('gbk')
  for (let high = 0x81; high <= 0xfe; high++) {
    for (let low = 0x40; low <= 0xfe; low++) {
      if (low === 0x7f) continue
      const pair = Buffer.from([high, low])
      const char = decoder.decode(pair)
      if (char !== '\ufffd' && char.length === 1 && !table.has(char)) table.set(char, pair)
    }
  }
  return table
}

export function encodeVmText(text, encoding) {
  if (encoding === 'utf-8' || /^[\x00-\x7f]*$/.test(text)) return Buffer.from(text)
  inverse ??= gbkTable()
  const chunks = []
  for (const part of text.match(/[\x00-\x7f]+|[^\x00-\x7f]/gu) ?? []) {
    const bytes = part.charCodeAt(0) < 128 ? Buffer.from(part) : inverse.get(part)
    if (!bytes) throw new Error('Value cannot be represented in GBK')
    chunks.push(bytes)
  }
  return Buffer.concat(chunks)
}
