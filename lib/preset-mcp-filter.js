/**
 * Фильтр MCP-тулзов, привязанный к пресету: чистая логика без Cordis и без ctx.
 *
 * Зачем отдельный модуль: в 0.4.0 фильтр жил внутри `index.js` и проверялся тестами по regex на
 * текст — восемь смысловых поломок (включая полностью выключенный фильтр) проходили незамеченными.
 * Теперь решение «какие MCP-имена скрыть сессии пресета» — чистая функция этого файла, и её можно
 * проверить поведением, а не наличием подстроки.
 *
 * @module preset-mcp-filter
 */
import { createHash } from 'node:crypto'

/** Длина хвоста-хеша, которым dsh-mcp-client заменяет невалидные/слишком длинные имена. */
export const HASH_LENGTH = 12
/** Максимальная длина model-facing имени тулза. */
export const MAX_PUBLIC_NAME_LENGTH = 64
/** Имя сервера по контракту dsh-mcp-client: `^[A-Za-z0-9_-]{1,32}$`. */
export const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

/**
 * Публичное (model-facing) имя MCP-тулза — тот же алгоритм, что в `dsh-mcp-client`
 * (`PKG/dsh-mcp-client/lib/index.js:85-100`): префикс `mcp__<сервер>__`, нормализация
 * в `[A-Za-z0-9_-]`, при превышении длины или после нормализации — хвост из 12 hex sha256.
 *
 * @param {string} serverName - имя MCP-сервера.
 * @param {string} rawName - имя тулза на стороне шлюза.
 * @returns {string} model-facing имя.
 */
export function publicToolName(serverName, rawName) {
  const joined = 'mcp__' + serverName + '__' + rawName
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (normalized === joined && normalized.length <= MAX_PUBLIC_NAME_LENGTH) return normalized
  const digest = createHash('sha256').update(serverName + '\u0000' + rawName).digest('hex').slice(0, HASH_LENGTH)
  return normalized.slice(0, MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1) + '_' + digest
}

/**
 * Шаблон с `*` → регулярное выражение: сравнение идёт с целым именем, не с подстрокой.
 * @param {string} pattern - шаблон публичного имени.
 * @returns {RegExp} якорное выражение.
 */
export function globToRegExp(pattern) {
  const escaped = String(pattern).split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')
  return new RegExp('^' + escaped + '$')
}

/**
 * Имена, которые снимок LibreChat-агента разрешает пресету.
 *
 * Снимок хранит `{сервер: [имя тулза как в LibreChat]}`, а имя на шлюзе — `<сервер>-<имя тулза>`
 * (проверено на 97 живых именах: `wfm-wfm_call` при LibreChat-`wfm_call`, `sql-execute_select` при
 * `execute_select`). То есть префикс сервера шлюз НЕ отрезает: имя тулза подставляется как есть.
 *
 * @param {Record<string, string[]>} snapshot - снимок allowlist'а.
 * @returns {Set<string>} публичные имена.
 */
export function snapshotAllowedNames(snapshot) {
  const names = new Set()
  for (const [serverName, tools] of Object.entries(snapshot || {})) {
    if (!Array.isArray(tools) || !SERVER_NAME_PATTERN.test(serverName)) continue
    for (const tool of tools) {
      const raw = String(tool)
      if (raw === '') continue
      names.add(publicToolName(serverName, serverName + '-' + raw))
    }
  }
  return names
}

/**
 * Фильтр одного пресета: либо шаблоны из конфига, либо снимок allowlist'а.
 * @param {object} options - параметры.
 * @param {string} options.presetId - id пресета (для отчёта).
 * @param {Record<string, string[]>} [options.snapshot] - снимок allowlist'а этого пресета.
 * @param {string[]} [options.patterns] - шаблоны из конфига (перекрывают снимок).
 * @returns {object} фильтр с методами `allows()` и `describe()`.
 */
export function createPresetFilter({ presetId, snapshot, patterns }) {
  const list = Array.isArray(patterns) ? patterns.map(String).filter((item) => item.trim() !== '') : []
  const matchers = list.map(globToRegExp)
  const allowed = snapshotAllowedNames(snapshot)
  const snapshotServers = Object.keys(snapshot || {}).filter((server) => Array.isArray(snapshot[server])).length
  const snapshotTools = Object.values(snapshot || {}).reduce((sum, tools) => sum + (Array.isArray(tools) ? tools.length : 0), 0)
  return {
    presetId,
    /** `config` — работают шаблоны, `snapshot` — снимок LibreChat-агента. */
    source: matchers.length > 0 ? 'config' : 'snapshot',
    patterns: list,
    snapshotServers,
    snapshotTools,
    /**
     * Разрешён ли тулз этому пресету.
     * @param {string} toolName - model-facing имя.
     * @returns {boolean} true — разрешён.
     */
    allows(toolName) {
      return matchers.length > 0 ? matchers.some((re) => re.test(toolName)) : allowed.has(toolName)
    },
    /**
     * Отчёт для /api/state: сколько имён разрешено из реально смонтированных.
     * @param {string[]} registeredNames - имена из текущего реестра.
     * @returns {object} счётчики и первые имена.
     */
    describe(registeredNames) {
      const registered = Array.isArray(registeredNames) ? registeredNames : []
      const matched = registered.filter((toolName) => this.allows(toolName))
      // Имена снимка, которых в реестре нет: сервер не смонтирован или тулз переименован на нём.
      // Без этого дрейф снимка невидим, и «разрешено N» читается как факт.
      const unmatched = [...allowed].filter((toolName) => !registered.includes(toolName))
      return {
        preset: presetId,
        source: this.source,
        patterns: [...list],
        snapshotServers,
        snapshotTools,
        matched: matched.length,
        matchedSample: matched.slice(0, 5),
        unmatched: unmatched.length,
        unmatchedSample: unmatched.sort().slice(0, 8),
      }
    },
  }
}

/**
 * Фильтры всех пресетов профиля: по одному на пресет, ничего общего между ними.
 * @param {object} options - параметры.
 * @param {Record<string, Record<string, string[]>>} [options.snapshots] - снимки по id пресета.
 * @param {Record<string, string[]>} [options.config] - шаблоны по id пресета.
 * @returns {Map<string, object>} id пресета → фильтр.
 */
/**
 * Resource-тулзы шлюза: вне неймспейса mcp__, поэтому фильтр имён их не ловит, а запрос они
 * резолвят по всей цепочке скоупа — то есть дотягиваются до скрытых серверов. В снимке
 * LibreChat-агента их нет, поэтому в сессиях пресета они запрещаются целиком.
 */
export const PRESET_RESOURCE_TOOLS = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']

/**
 * Resource-тулзы, которые надо запретить вдобавок к фильтру пресета.
 * @param {string[]} registeredNames - имена из текущего реестра (запрещать можно только их).
 * @returns {string[]} имена к запрету.
 */
export function presetResourceDenied(registeredNames) {
  const registered = Array.isArray(registeredNames) ? registeredNames : []
  return PRESET_RESOURCE_TOOLS.filter((toolName) => registered.includes(toolName))
}

export function createPresetFilters({ snapshots = {}, config = {} } = {}) {
  const ids = new Set([...Object.keys(snapshots), ...Object.keys(config)])
  const filters = new Map()
  for (const presetId of ids) {
    filters.set(presetId, createPresetFilter({ presetId, snapshot: snapshots[presetId], patterns: config[presetId] }))
  }
  return filters
}

/**
 * Что скрыть у сессии: пустой список, если пресета сессии нет в таблице фильтров.
 * @param {Map<string, object>} filters - фильтры профиля.
 * @param {string} presetId - пресет сессии.
 * @param {string[]} names - управляемые MCP-имена из реестра.
 * @returns {string[]} имена к запрету.
 */
/**
 * Запретить всё, что не разрешает НИ ОДИН пресет: набор для случая «пресет неизвестен».
 *
 * Неуверенный ответ не должен открывать доступ: объединение запретов всех фильтров — надмножество
 * любого отдельного, поэтому прошлый слой им не снимается.
 * @param {Map<string, object>} filters - фильтры по пресетам.
 * @param {string[]} names - имена из реестра.
 * @returns {string[]} имена к запрету.
 */
export function deniedForAnyPreset(filters, names) {
  const list = Array.isArray(names) ? names : []
  // Разрешение любого пресета важнее: запрещаем только то, что не разрешает НИ ОДИН фильтр.
  // (Первая версия собирала объединение запретов и скрывала тулз, который разрешён соседним пресетом —
  // поймал тест объединения.)
  const allowed = new Set()
  for (const filter of filters.values()) {
    for (const toolName of list) {
      if (filter.allows(toolName)) allowed.add(toolName)
    }
  }
  return list.filter((toolName) => !allowed.has(toolName))
}

export function deniedByPreset(filters, presetId, names) {
  const filter = filters.get(presetId)
  if (filter === undefined) return []
  return names.filter((toolName) => !filter.allows(toolName))
}