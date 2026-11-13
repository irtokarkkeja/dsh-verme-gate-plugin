/**
 * Правило excludeServers: MCP-серверы, которые плагин не монтирует никогда.
 * Запуск: node --test test/server-filter.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_EXCLUDED_SERVERS, normalizeExcluded, splitExcluded } from '../lib/server-filter.js'

test("по умолчанию не тянем workspace MCP (в DSH файлы нативные)", () => {
  assert.deepEqual(DEFAULT_EXCLUDED_SERVERS, ["workspace"])
  assert.deepEqual(normalizeExcluded(undefined), ["workspace"])
})

test("нормализация списка: пустые и повторы выкидываются, строки обрезаются", () => {
  assert.deepEqual(normalizeExcluded([" workspace ", "", "workspace", "codesearch"]), ["workspace", "codesearch"])
  assert.deepEqual(normalizeExcluded([]), [])
  assert.deepEqual(normalizeExcluded([1, null, "ch"]), ["ch"])
})

test("фильтр реестра: исключённые не попадают в монтирование, остальные сохраняют порядок", () => {
  const { kept, removed } = splitExcluded(["workspace", "sql", "wfm", "codesearch"], ["workspace"])
  assert.deepEqual(kept, ["sql", "wfm", "codesearch"])
  assert.deepEqual(removed, ["workspace"])
  assert.deepEqual(splitExcluded(["sql"], ["workspace"]), { kept: ["sql"], removed: [] })
})
