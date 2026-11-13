/**
 * Поведенческие тесты фильтра MCP-тулзов пресета.
 *
 * Заменяют прежние «regex по тексту index.js»: те проверяли наличие подстроки и оставались
 * зелёными при полностью выключенном фильтре. Здесь вызывается настоящий код модуля.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import { loadSnapshot } from '../lib/preset-snapshot.js'
import {
  HASH_LENGTH,
  MAX_PUBLIC_NAME_LENGTH,
  createPresetFilter,
  createPresetFilters,
  deniedByPreset,
  deniedForAnyPreset,
  globToRegExp,
  PRESET_RESOURCE_TOOLS,
  presetResourceDenied,
  publicToolName,
  snapshotAllowedNames,
} from '../lib/preset-mcp-filter.js'

/** Живые имена из реестра лабы (97 имён, сняты с /api/state) — эталон схемы шлюза. */
const LIVE = [
  'mcp__sql__sql-list_databases',
  'mcp__sql__sql-execute_select',
  'mcp__wfm__wfm-wfm_call',
  'mcp__redmine__redmine-redmine_search',
  'mcp__evateam__evateam-evateam_get_document',
  'mcp__github__github-get_me',
  'mcp__exa__exa-web_search_exa',
  'mcp__sandbox__sandbox-bash',
]

test('имя тулза на шлюзе — <сервер>-<имя как в LibreChat>, префикс не отрезается', () => {
  // Проверено на 97 живых именах: у wfm/redmine/evateam/coderunner LibreChat-имя уже с префиксом
  // сервера, у sql/github/codesearch — без. Шлюз в обоих случаях подставляет имя как есть.
  assert.equal(publicToolName('wfm', 'wfm-wfm_call'), 'mcp__wfm__wfm-wfm_call')
  assert.equal(publicToolName('sql', 'sql-execute_select'), 'mcp__sql__sql-execute_select')
  assert.equal(publicToolName('redmine', 'redmine-redmine_search'), 'mcp__redmine__redmine-redmine_search')
})

test('снимок разрешает ровно те имена, что смонтированы, и ничего лишнего', () => {
  const snapshot = {
    sql: ['list_databases', 'execute_select'],
    wfm: ['wfm_call'],
    redmine: ['redmine_search'],
    evateam: ['evateam_get_document'],
  }
  const names = snapshotAllowedNames(snapshot)
  for (const live of ['mcp__sql__sql-list_databases', 'mcp__sql__sql-execute_select',
    'mcp__wfm__wfm-wfm_call', 'mcp__redmine__redmine-redmine_search',
    'mcp__evateam__evateam-evateam_get_document']) {
    assert.equal(names.has(live), true, 'должно разрешаться: ' + live)
  }
  // Мёртвых двойников нет: ровно столько имён, сколько строк в снимке.
  assert.equal(names.size, 5)
  assert.equal(names.has('mcp__wfm__wfm-call'), false)
})

test('длинное имя уходит в хеш и всё равно разрешается', () => {
  const long = 'x'.repeat(MAX_PUBLIC_NAME_LENGTH + 10)
  const name = publicToolName('srv', 'srv-' + long)
  assert.equal(name.length, MAX_PUBLIC_NAME_LENGTH)
  assert.equal(name.endsWith(name.slice(-HASH_LENGTH)), true)
  const filter = createPresetFilter({ presetId: 'p', snapshot: { srv: [long] } })
  assert.equal(filter.allows(name), true)
})

test('фильтр скрывает всё, чего нет в снимке (главная регрессия 0.4.0)', () => {
  const filter = createPresetFilter({ presetId: 'wfm-setup', snapshot: { sql: ['list_databases'] } })
  assert.equal(filter.allows('mcp__sql__sql-list_databases'), true)
  for (const hidden of ['mcp__github__github-get_me', 'mcp__exa__exa-web_search_exa', 'mcp__sandbox__sandbox-bash']) {
    assert.equal(filter.allows(hidden), false, 'должно скрываться: ' + hidden)
  }
})

test('шаблоны конфига перекрывают снимок целиком', () => {
  const filter = createPresetFilter({
    presetId: 'wfm-setup',
    snapshot: { sql: ['list_databases'] },
    patterns: ['mcp__codesearch__*'],
  })
  assert.equal(filter.source, 'config')
  assert.equal(filter.allows('mcp__codesearch__callers'), true)
  assert.equal(filter.allows('mcp__sql__sql-list_databases'), false, 'снимок при непустых шаблонах не действует')
  assert.equal(globToRegExp('mcp__a-b').test('mcp__a-b'), true)
  assert.equal(globToRegExp('mcp__a-b').test('mcp__a-b-c'), false, 'звёздочки нет — совпадение целиком')
})

test('фильтры пресетов независимы: чужой пресет не получает наш список', () => {
  const filters = createPresetFilters({
    snapshots: { 'wfm-setup': { sql: ['list_databases'] } },
    config: { analyst: ['mcp__redmine__*'] },
  })
  const names = ['mcp__sql__sql-list_databases', 'mcp__redmine__redmine-redmine_search', 'mcp__github__github-get_me']
  assert.deepEqual(deniedByPreset(filters, 'wfm-setup', names), [
    'mcp__redmine__redmine-redmine_search',
    'mcp__github__github-get_me',
  ])
  assert.deepEqual(deniedByPreset(filters, 'analyst', names), [
    'mcp__sql__sql-list_databases',
    'mcp__github__github-get_me',
  ])
  assert.deepEqual(deniedByPreset(filters, 'standard', names), [], 'пресета нет в таблице — фильтра нет')
  assert.deepEqual(deniedByPreset(filters, '', names), [])
})

test('описание для /api/state считает по реестру, а не по вере', () => {
  const filter = createPresetFilter({ presetId: 'wfm-setup', snapshot: { sql: ['list_databases'] } })
  const described = filter.describe(LIVE)
  assert.equal(described.preset, 'wfm-setup')
  assert.equal(described.source, 'snapshot')
  assert.equal(described.snapshotTools, 1)
  assert.equal(described.matched, 1)
  assert.deepEqual(described.matchedSample, ['mcp__sql__sql-list_databases'])
})

test('имена тулзов в промпте пресета соответствуют схеме шлюза <сервер>-<тулз>', async () => {
  // Регрессия 0.4.0: в промпте стояло mcp__sqlwrite__execute_dml (без префикса сервера), и модель
  // звала тулз, которого в DSH не бывает. Схема шлюза — всегда <сервер>-<имя как в LibreChat>.
  const prompt = await readFile(new URL('../prompts/wfm-config-assistant.md', import.meta.url), 'utf8')
  const found = [...prompt.matchAll(/mcp__([A-Za-z0-9_-]+)__([A-Za-z0-9_-]+)/g)]
    .map((match) => ({ server: match[1], raw: match[2] }))
  assert.ok(found.length >= 8, 'в промпте должны быть имена тулзов, найдено: ' + found.length)
  for (const { server, raw } of found) {
    assert.equal(raw.startsWith(server + '-'), true, 'имя тулза без префикса сервера: ' + server + '__' + raw)
  }
})

test('снимок из репозитория сходится с allowlist ом LibreChat-агента', async (t) => {
  let source
  try {
    source = JSON.parse(await readFile(new URL('../../../deploy/stack/mongo/agents/ассистент-настройки-wfm.json', import.meta.url), 'utf8'))
  } catch {
    t.skip('экспорт LibreChat-агента вне монорепо — сверка пропущена (пакет опубликован отдельно)')
    return
  }
  const tools = (source.tools ?? []).filter((tool) => typeof tool === 'string' && !tool.startsWith('sys__server__sys_mcp_'))
  const snapshot = JSON.parse(await readFile(new URL('../lib/preset-mcp-allowlist.json', import.meta.url), 'utf8'))
  const filters = createPresetFilters({ snapshots: { 'wfm-setup': snapshot } })
  const filter = filters.get('wfm-setup')
  assert.equal(filter.snapshotTools, tools.length, 'снимок должен содержать все MCP-тулзы агента')
  const allowed = snapshotAllowedNames(snapshot)
  const expected = tools.map((tool) => {
    const cut = tool.lastIndexOf('_mcp_')
    const server = tool.slice(cut + '_mcp_'.length)
    return publicToolName(server, server + '-' + tool.slice(0, cut))
  })
  assert.deepEqual([...allowed].sort(), [...new Set(expected)].sort())
})

test('дрейф снимка виден: имена, которых нет в реестре, считаются отдельно', () => {
  const filter = createPresetFilter({ presetId: 'p', snapshot: { sql: ['list_databases', 'usages'], codesearch: ['usages'] } })
  const described = filter.describe(['mcp__sql__sql-list_databases', 'mcp__codesearch__codesearch-callers'])
  assert.equal(described.snapshotTools, 3)
  assert.equal(described.matched, 1)
  assert.equal(described.unmatched, 2)
  assert.deepEqual(described.unmatchedSample, ['mcp__codesearch__codesearch-usages', 'mcp__sql__sql-usages'])
})

test('resource-тулзы шлюза запрещаются вдобавок к фильтру, но только зарегистрированные', () => {
  const registered = ['read_mcp_resource', 'list_mcp_resources', 'bash', 'mcp__sql__sql-list_databases']
  assert.deepEqual(presetResourceDenied(registered), ['list_mcp_resources', 'read_mcp_resource'])
  assert.deepEqual(presetResourceDenied(['bash']), [], 'незарегистрированные имена restrict не примет')
  assert.equal(PRESET_RESOURCE_TOOLS.includes('read_mcp_resource'), true)
})
test('объединение фильтров: имя скрыто, если его не разрешает ни один пресет', () => {
  const filters = new Map([
    ['a', createPresetFilter({ presetId: 'a', patterns: ['mcp__sql__*'] })],
    ['b', createPresetFilter({ presetId: 'b', patterns: ['mcp__wfm__*'] })],
  ])
  const names = ['mcp__sql__sql-list_databases', 'mcp__wfm__wfm-wfm_call', 'mcp__github__github-search']
  assert.deepEqual(deniedForAnyPreset(filters, names), ['mcp__github__github-search'])
})

test('снимок не читается: пустой фильтр и текст ошибки вместо падения импорта', () => {
  const loaded = loadSnapshot({ presetId: 'p', read: () => { throw new Error('ENOENT: нет файла') } })
  assert.deepEqual(loaded.snapshot, {})
  assert.match(loaded.errors[0], /не прочитан: ENOENT/)
})

test('снимок битый: ошибка разбора, а не исключение', () => {
  const loaded = loadSnapshot({ presetId: 'p', read: () => '{oops' })
  assert.deepEqual(loaded.snapshot, {})
  assert.match(loaded.errors[0], /не разобран как JSON/)
})

test('снимок с пустым списком серверов: понятная ошибка про скрытые тулзы', () => {
  const loaded = loadSnapshot({ presetId: 'p', read: () => '{}' })
  assert.deepEqual(loaded.snapshot, {})
  assert.match(loaded.errors[0], /пуст: скрыты все MCP-тулзы/)
})

test('снимок с невалидными записями: мусор отброшен, остальное сохранено', () => {
  const loaded = loadSnapshot({ presetId: 'p', read: () => JSON.stringify({ sql: ['a', 42], bad: 7 }) })
  assert.deepEqual(loaded.snapshot, { sql: ['a'] })
  assert.equal(loaded.errors.length, 1)
})