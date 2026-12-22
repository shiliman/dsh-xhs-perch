// lib/tools.js
/**
 * 工具注册契约层（踩坑修复都在这里）：
 *   · toToolParameters()：把属性简写表编译成标准 JSON Schema
 *     { type:'object', properties:{...}, required?:[], additionalProperties:false }
 *     —— 不编译直接放顶层，`title` 等保留字会让厂商整轮工具清单失败
 *   · losslessJson()：递归去掉 undefined 键，输出可 JSON 往返
 *     —— 带 undefined 会被 DSH 校验拒绝（value is not lossless JSON）
 * ============================================================================
 */

/**
 * 把简写属性表编译成标准 JSON Schema。
 * 简写：{ name: { type, description, required?:true, enum?:[...], default? } }
 * 顶层不认识的键一律忽略（不做透传，防保留字漏进去）。
 */
export function toToolParameters(shorthand = {}) {
  const src = shorthand && typeof shorthand === 'object' ? shorthand : {}
  const properties = {}
  const required = []
  for (const [name, raw] of Object.entries(src)) {
    const spec = raw && typeof raw === 'object' ? raw : { type: 'string' }
    const prop = {}
    if (typeof spec.type === 'string') prop.type = spec.type
    if (typeof spec.description === 'string') prop.description = spec.description
    if (Array.isArray(spec.enum)) prop.enum = [...spec.enum]
    if (Array.isArray(spec.items)) prop.items = { type: 'string' }
    else if (spec.items && typeof spec.items === 'object') prop.items = { ...spec.items }
    else if (spec.type === 'array') prop.items = { type: 'string' }
    if (spec.default !== undefined) prop.default = spec.default
    properties[name] = prop
    if (spec.required === true) required.push(name)
  }
  const schema = {
    type: 'object',
    properties,
    additionalProperties: false,
  }
  if (required.length) schema.required = required
  return schema
}

/** 递归去掉 undefined 键与 undefined 数组元素；保持可 JSON 往返（别名 losslessJson） */
export function lossless(value, depth = 0) {
  if (depth > 12) return null
  if (value === undefined) return null
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value
      .filter((v) => v !== undefined)
      .map((v) => lossless(v, depth + 1))
  }
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue
    out[k] = lossless(v, depth + 1)
  }
  return out
}

export const losslessJson = lossless

/** 校验一个值是否 lossless（JSON.stringify 往返不丢信息、不产生 undefined） */
export function isLossless(value) {
  try {
    const round = JSON.parse(JSON.stringify(lossless(value)))
    return JSON.stringify(round) === JSON.stringify(lossless(value))
  } catch {
    return false
  }
}
