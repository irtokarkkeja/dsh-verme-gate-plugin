/**
 * Поведенческие тесты ПРОВОДКИ гейта: что `desiredDenied` реально возвращает в `tools.restrict`.
 *
 * Мутационная проверка 0.4.1 показала дыру: сломанная проводка (убрать resource-deny, убрать
 * fail-closed по реестру, игнорировать `confident`, инверсия «пресет наш») проходила все тесты —
 * модули были покрыты, а их вызовы в гейте нет. Здесь исполняется НАСТОЯЩЕЕ тело функции из
 * index.js (хелпер closure) с подставленными зависимостями, поэтому такая поломка теперь падает.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { closure } from './helpers/closure.mjs'
import { createPresetFilter, createPresetFilters, deniedByPreset, deniedForAnyPreset, presetResourceDenied } from '../lib/preset-mcp-filter.js'

const PRESET_ID = 'wfm-setup'
/** Снимок как в бою: один сервер разрешён, второй (github) — грант есть, но в снимок не входит. */
const SNAPSHOT = { sql: ['list_databases'], wfm: ['wfm_call'] }
const MCP_NAMES = ['mcp__sql__sql-list_databases', 'mcp__wfm__wfm-wfm_call', 'mcp__github__github-search']
const RESOURCE_NAMES = ['list_mcp_resources', 'read_mcp_resource']

/**
 * Собрать `desiredDenied` из index.js с управляемым окружением.
 * @param {object} options - сценарий.
 * @param {string} options.preset - пресет сессии.
 * @param {boolean} options.confident - уверен ли ответ про пресет.
 * @param {string[]} [options.hidden] - прошлый слой запретов.
 * @param {string} [options.registryError] - ошибка чтения реестра.
 * @param {Map<string, object>} [options.filters] - фильтры пресетов.
 * @returns {{denied: string[], gateErrors: Map<string, string>, settled: boolean}} результат.
 */
function runDesiredDenied({ preset, confident, hidden = [], registryError = '', filters }) {
  const state = {
    barriar: false,
    barrier: false,
    knownManagedTools: new Set(),
    gateErrors: new Map(),
    presetUnknownWarned: new Set(),
  }
  let settled = false
  const record = { label: 'agent-1', hidden: new Set(hidden) }
  const presetFilters = filters === undefined
    ? createPresetFilters({ snapshots: { [PRESET_ID]: SNAPSHOT } })
    : filters
  const desiredDenied = closure('desiredDenied', {
    // Как в бою: реестр mcp__-имён resource-тулзы не отдаёт (они вне неймспейса) — они приходят
    // только через registeredResourceTools(). Иначе тест разрешал бы их фильтру пресета и не ловил
    // удаление этого вызова (мутация M6 в матрице).
    globalMcpToolNames: () => [...MCP_NAMES],
    isManagedTool: () => true,
    state,
    registryState: { error: registryError },
    settlePhase: () => { settled = true },
    toolAllowed: () => true,
    presetOf: () => ({ preset, confident }),
    presetFilters,
    deniedByPreset,
    deniedForAnyPreset,
    registeredResourceTools: () => presetResourceDenied([...MCP_NAMES, ...RESOURCE_NAMES]),
    log: () => {},
    journal: () => {},
  })
  return { denied: desiredDenied(record), gateErrors: state.gateErrors, settled }
}

test('сессия пресета: скрыто всё вне снимка плюс resource-тулзы', () => {
  const { denied } = runDesiredDenied({ preset: PRESET_ID, confident: true })
  assert.ok(!denied.includes('mcp__sql__sql-list_databases'), 'тулз из снимка разрешён')
  assert.ok(denied.includes('mcp__github__github-search'), 'грант вне снимка скрыт')
  assert.deepEqual(denied.filter((n) => n.includes('resource')), RESOURCE_NAMES, 'resource-тулзы скрыты')
})

test('обычная сессия профиля: фильтра нет, остаются только запреты по грантам', () => {
  const { denied } = runDesiredDenied({ preset: 'standard', confident: true })
  assert.deepEqual(denied, [], 'все имена разрешены грантами, resource-тулзы не трогаем')
})

test('другой пресет с фильтром из конфига: фильтр применяется, а не игнорируется', () => {
  const filters = createPresetFilters({ config: { analyst: ['mcp__sql__*'] } })
  const { denied } = runDesiredDenied({ preset: 'analyst', confident: true, filters })
  assert.ok(denied.includes('mcp__github__github-search'), 'вне шаблона — скрыто')
  assert.ok(denied.includes('mcp__wfm__wfm-wfm_call'), 'вне шаблона — скрыто')
  assert.ok(denied.includes('read_mcp_resource'), 'resource-тулзы скрыты и у чужого пресета')
  assert.ok(!denied.includes('mcp__sql__sql-list_databases'), 'под шаблоном — разрешено')
})

test('пресет неизвестен: прошлый слой запретов не снимается', () => {
  const previous = ['mcp__github__github-search', 'read_mcp_resource']
  const { denied, gateErrors } = runDesiredDenied({ preset: 'standard', confident: false, hidden: previous })
  assert.deepEqual(denied, previous, 'слой оставлен как есть')
  assert.equal(gateErrors.size, 0, 'это не ошибка, а известная неизвестность')
})

test('пресет неизвестен и прошлого слоя нет: запрет по объединению фильтров, а не пусто', () => {
  const { denied, gateErrors, settled } = runDesiredDenied({ preset: '', confident: false })
  assert.ok(denied.includes('mcp__github__github-search'), 'неизвестность не открывает доступ')
  assert.ok(denied.includes('read_mcp_resource'))
  assert.ok(!denied.includes('mcp__sql__sql-list_databases'), 'имена из снимка остаются')
  assert.equal(gateErrors.size, 1, 'деградация видна в отчёте')
  assert.equal(settled, true, 'фаза пересчитана')
})

test('реестр тулзов не читается: слой держится, ошибка в отчёте', () => {
  const previous = ['mcp__github__github-search']
  const { denied, gateErrors, settled } = runDesiredDenied({ preset: PRESET_ID, confident: true, hidden: previous, registryError: 'boom' })
  assert.deepEqual(denied, previous, 'при отказе реестра запреты не снимаются')
  assert.match([...gateErrors.values()][0], /реестр тулзов недоступен: boom/)
  assert.equal(settled, true)
})
