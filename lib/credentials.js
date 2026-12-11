/**
 * `${credential:NAME}` 模板：语法与官方 MCP 客户端一致，整串或嵌入均可。
 * 值来自宿主可选的 `credentials` 服务（`resolve(ref)`）。零依赖。
 */

const TOKEN = /\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}/g

/** @param {unknown} value @returns {string[]} 字符串里引用的凭证名（去重） */
export function referencedCredentials(value) {
  if (typeof value !== 'string') return []
  return [...new Set([...value.matchAll(TOKEN)].map((match) => match[1]))]
}

/**
 * 替换 value 里所有 `${credential:NAME}`。
 * @param {string} value
 * @param {{ resolve(ref: string): Promise<{ value: string } | undefined> } | undefined} credentials
 * @param {string} where 配置路径，用于报错
 * @returns {Promise<string>}
 * @throws {Error} 缺 credentials 服务，或 ref 未配置；报错带 ref 名，不带任何值
 */
export async function resolveTemplates(value, credentials, where) {
  if (typeof value !== 'string' || !value.includes('${credential:')) return value
  const names = referencedCredentials(value)
  if (credentials === undefined || credentials === null) {
    throw new Error(`${where}: credential templates require a credentials provider (${names.join(', ')})`)
  }
  const values = new Map()
  for (const name of names) {
    const resolved = await credentials.resolve(name)
    if (resolved === undefined || resolved === null || resolved.value === '' || resolved.value === undefined) {
      throw new Error(`${where}: credential "${name}" is not configured`)
    }
    values.set(name, resolved.value)
  }
  return value.replace(TOKEN, (_all, name) => values.get(name))
}
