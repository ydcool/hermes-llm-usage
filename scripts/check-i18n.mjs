#!/usr/bin/env node
/**
 * i18n sanity check for desktop/plugin.js:
 *   1. `MESSAGES.en` and `MESSAGES.zh` define the exact same key set
 *   2. every key referenced via t('...') / tr('...') exists in both bundles
 *   3. no user-visible Chinese string lives outside the MESSAGES literal
 *      (comments and search `keywords` arrays are exempt)
 *
 * Run: node scripts/check-i18n.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const file = path.join(root, 'desktop', 'plugin.js')
const src = fs.readFileSync(file, 'utf8')

const start = src.indexOf('const MESSAGES = {')
const end = src.indexOf('\nlet pluginCtx = null')
if (start < 0 || end < 0) {
  console.error('MESSAGES literal not found in desktop/plugin.js')
  process.exit(1)
}
const literal = src.slice(start + 'const MESSAGES = '.length, end).trim().replace(/;$/, '')
const MESSAGES = new Function(`return (${literal})`)()

const flatten = (obj, prefix = '') =>
  Object.entries(obj).flatMap(([k, v]) =>
    v && typeof v === 'object' ? flatten(v, `${prefix}${k}.`) : [`${prefix}${k}`]
  )

const en = flatten(MESSAGES.en)
const zh = flatten(MESSAGES.zh)
const enSet = new Set(en)
const zhSet = new Set(zh)
const missingInZh = en.filter(k => !zhSet.has(k))
const missingInEn = zh.filter(k => !enSet.has(k))

const used = [
  ...new Set([...src.matchAll(/\b(?:t|tr)\(\s*'([a-zA-Z0-9_.]+)'/g)].map(m => m[1]))
]
const unknown = used.filter(k => !enSet.has(k) || !zhSet.has(k))

const outside = src.slice(0, start) + src.slice(end)
const leftovers = []
outside.split('\n').forEach((line, i) => {
  if (!/[\u4e00-\u9fff]/.test(line)) return
  const trimmed = line.trim()
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return
  if (trimmed.startsWith('keywords:')) return
  leftovers.push(`${i + 1}: ${trimmed.slice(0, 100)}`)
})

let failed = false
const report = (label, items) => {
  if (items.length) {
    failed = true
    console.error(`✗ ${label}: ${items.join(', ')}`)
  } else {
    console.log(`✓ ${label}`)
  }
}

console.log(`keys: en=${en.length} zh=${zh.length} used=${used.length}`)
report('en/zh key sets match', [...missingInZh, ...missingInEn])
report('all t()/tr() keys defined', unknown)
report('no hard-coded Chinese outside MESSAGES', leftovers)

if (failed) process.exit(1)
console.log('i18n OK')
