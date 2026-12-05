/** A small subset of Node's util.inspect/format, enough for console.log in student programs. */

const MAX_ITEMS = 100
const MAX_DEPTH = 2

function inspectValue(v: unknown, depth: number, seen: Set<unknown>, nested: boolean): string {
  switch (typeof v) {
    case 'string': return nested ? `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'` : v
    case 'number': return Object.is(v, -0) ? '-0' : String(v)
    case 'bigint': return `${v}n`
    case 'boolean': case 'undefined': return String(v)
    case 'symbol': return v.toString()
    case 'function': return v.name ? `[Function: ${v.name}]` : '[Function (anonymous)]'
  }
  if (v === null) return 'null'
  if (seen.has(v)) return '[Circular]'
  if (v instanceof Error) return v.stack || `${v.name}: ${v.message}`
  if (v instanceof Date) return isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString()
  if (v instanceof RegExp) return String(v)
  if (depth > MAX_DEPTH) return Array.isArray(v) ? '[Array]' : '[Object]'
  seen.add(v)
  try {
    const inner = (x: unknown) => inspectValue(x, depth + 1, seen, true)
    if (Array.isArray(v)) {
      const items = v.slice(0, MAX_ITEMS).map(inner)
      if (v.length > MAX_ITEMS) items.push(`... ${v.length - MAX_ITEMS} more items`)
      return items.length ? `[ ${items.join(', ')} ]` : '[]'
    }
    if (v instanceof Map) {
      const items = [...v].slice(0, MAX_ITEMS).map(([k, x]) => `${inner(k)} => ${inner(x)}`)
      return `Map(${v.size}) {${items.length ? ` ${items.join(', ')} ` : ''}}`
    }
    if (v instanceof Set) {
      const items = [...v].slice(0, MAX_ITEMS).map(inner)
      return `Set(${v.size}) {${items.length ? ` ${items.join(', ')} ` : ''}}`
    }
    if (ArrayBuffer.isView(v)) return `${v.constructor.name}(${(v as unknown as ArrayLike<unknown>).length}) [ ${Array.from(v as unknown as ArrayLike<unknown>).slice(0, MAX_ITEMS).join(', ')} ]`
    if (v instanceof Promise) return 'Promise { <pending> }'
    const keys = Object.keys(v as object)
    const name = (v as object).constructor && (v as object).constructor !== Object ? `${(v as object).constructor.name} ` : ''
    const items = keys.slice(0, MAX_ITEMS).map((k) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : `'${k}'`}: ${inner((v as Record<string, unknown>)[k])}`)
    if (keys.length > MAX_ITEMS) items.push(`... ${keys.length - MAX_ITEMS} more`)
    return items.length ? `${name}{ ${items.join(', ')} }` : `${name}{}`
  } finally {
    seen.delete(v)
  }
}

export function inspect(v: unknown): string {
  return inspectValue(v, 0, new Set(), true)
}

/** Like util.format: first-argument %s/%d/%i/%f/%j/%o/%O/%% substitutions, then the rest space-separated. */
export function format(args: unknown[]): string {
  if (args.length === 0) return ''
  let rest = args
  let head = ''
  if (typeof args[0] === 'string' && args[0].includes('%')) {
    let i = 1
    head = args[0].replace(/%[sdifjoO%]/g, (m) => {
      if (m === '%%') return '%'
      if (i >= args.length) return m
      const a = args[i++]
      switch (m) {
        case '%s': return typeof a === 'string' ? a : inspectValue(a, 1, new Set(), false)
        case '%d': case '%i': return String(m === '%i' ? parseInt(String(a), 10) : Number(a))
        case '%f': return String(parseFloat(String(a)))
        case '%j': try { return JSON.stringify(a) } catch { return '[Circular]' }
        default: return inspect(a)
      }
    })
    rest = args.slice(i)
    return [head, ...rest.map((a) => inspectValue(a, 0, new Set(), false))].join(' ')
  }
  return rest.map((a) => inspectValue(a, 0, new Set(), false)).join(' ')
}
