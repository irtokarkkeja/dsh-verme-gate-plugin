/**
 * Политика подтверждения записывающих операций EvaTeam для пресета аналитика.
 *
 * Зачем модуль: пресету аналитика нужен HITL на необратимые действия EvaTeam, но не нужна
 * собственная подсистема подтверждений. Нативный конвейер инструментов уже умеет
 * `tools/pre-execute` → `ask` и сам разрешает ответ через `ctx.approval` (при отсутствии
 * ответчика, политике `never`, отказе или отмене — закрывается отказом). Поэтому здесь только
 * чистая классификация вызова и тонкий слушатель: никакого кеша, никакого обхода approval.
 *
 * СТАТУС: к пресету НЕ подключён с 0.5.4 — HITL на запись в Еву снят решением владельца,
 * строка политики удалена из `lib/analyst-preset.js`. Модуль сохранён как путь возврата HITL
 * (вернуть = `extraRows` с file-URL этого файла) и покрыт тестами.
 *
 * Границы: перехватываются пять известных write-операций EvaTeam — и на каноническом
 * неймспейсе сервера записи (`verme_evateamwrite`, совместимо `evateamwrite`), и под ЛЮБЫМ
 * `mcp__<неймспейс>__` (классификация по форме операции, 0.5.3): переименованный mount не должен
 * становиться дырой. Вне политики — имена без неймспейса и чужие серверы. Неизвестная
 * `evateam_*`-операция даёт `unknown` → deny, как и на каноническом неймспейсе.
 * Формы имени: «сырая» и прокси-`<сервер>-<имя>`; решение принимается по ТОЧНОМУ публичному
 * имени, которое строит `publicToolName` из `preset-mcp-filter.js` (тот же алгоритм, что у
 * dsh-mcp-client), а хешированные имена разрешаются каноническим расчётом, не разбором строки.
 *
 * @module analyst-write-approval
 */
import { publicToolName } from './preset-mcp-filter.js'

/** Плагин ждёт сервис инструментов: слушатель живёт ровно столько же, сколько конвейер. */
export const inject = ['tools']

/** Неймспейсы сервера записи EvaTeam: боевой `verme_evateamwrite` и совместимый `evateamwrite`. */
export const EVATEAM_WRITE_SERVERS = Object.freeze(['verme_evateamwrite', 'evateamwrite'])

/**
 * Известные записывающие операции и их класс политики.
 * `publish` — публикация (спрашивать всегда); `create`/`update` — спрашивать при
 * `publish=true`; `patch` — спрашивать при сбросе черновика или `overwrite_draft=true`.
 */
export const EVATEAM_WRITE_OPERATIONS = Object.freeze({
  evateam_publish_document: 'publish',
  evateam_copy_document: 'copy',
  evateam_create_document: 'create',
  evateam_update_document: 'update',
  evateam_patch_document: 'patch',
})

/**
 * Read-операции сервера чтения EvaTeam. На сервере записи их быть не должно, но прокси или
 * ручное расширение конфига может смонтировать их в тот же неймспейс — такие вызовы не
 * записывают и пропускаются дальше без вопроса.
 */
const EVATEAM_READ_OPERATIONS = new Set([
  'evateam_browse_documents',
  'evateam_check_document',
  'evateam_count',
  'evateam_describe_model',
  'evateam_find_person',
  'evateam_get_attachments',
  'evateam_get_comments',
  'evateam_get_document',
  'evateam_get_path',
  'evateam_list_projects',
  'evateam_list_tags',
  'evateam_rpc',
  'evateam_search_documents',
  'evateam_semantic_search',
])

/**
 * Точные публичные имена → цель. Таблица строится канонической функцией, поэтому включает
 * прокси-формы (<сервер>-<операция>) и хешированные варианты, если имя не влезает в лимит.
 * @type {Map<string, {server: string, operation: string, kind: 'write'|'read'}>}
 */
const KNOWN_NAMES = buildKnownNames()

/** Собрать таблицу публичных имён для всех известных операций и форм. */
function buildKnownNames() {
  const table = new Map()
  const operations = [...Object.keys(EVATEAM_WRITE_OPERATIONS), ...EVATEAM_READ_OPERATIONS]
  for (const server of EVATEAM_WRITE_SERVERS) {
    for (const operation of operations) {
      const kind = Object.hasOwn(EVATEAM_WRITE_OPERATIONS, operation) ? 'write' : 'read'
      const rawForms = [operation, server + '-' + operation, 'evateamwrite-' + operation]
      for (const rawForm of rawForms) {
        table.set(publicToolName(server, rawForm), { server, operation, kind })
      }
    }
  }
  return table
}

/** Префиксы публичных имён своего неймспейса — для распознавания неизвестных операций и хешей. */
const NAME_PREFIXES = EVATEAM_WRITE_SERVERS.map((server) => ({ server, prefix: 'mcp__' + server + '__' }))

/** Хвост хеша в публичном имени: `_<12 hex>`. */
const HASHED_NAME_PATTERN = /_[0-9a-f]{12}$/

/**
 * Разрешить публичное имя в операцию сервера записи EvaTeam.
 *
 * Сначала — точное совпадение по канонической таблице (включая прокси-формы и хеши известных
 * операций). Затем — структурная проверка префикса неймспейса: неизвестная `evateam_*`-операция
 * на сервере записи возвращается как `unknown` (её нельзя молча пропустить), а хешированное имя
 * под нашим префиксом — тоже `unknown`, потому что известные операции уже нашли бы себя в таблице.
 *
 * @param {unknown} name - model-facing имя тулза.
 * @returns {{server: string, operation: string, kind: 'write'|'read'|'unknown'} | undefined}
 *   цель политики либо `undefined`, если имя вне сервера записи EvaTeam.
 */
export function resolveEvateamWriteName(name) {
  if (typeof name !== 'string' || name === '') return undefined
  const known = KNOWN_NAMES.get(name)
  if (known !== undefined) return { ...known }

  for (const { server, prefix } of NAME_PREFIXES) {
    if (!name.startsWith(prefix)) continue
    const tail = name.slice(prefix.length)
    const operation = stripServerPrefix(tail, server)
    if (operation.startsWith('evateam_')) return { server, operation, kind: 'unknown' }
    // Хешированное имя под нашим префиксом: сырая операция неизвестна (известные уже в таблице).
    if (operation.length === tail.length && HASHED_NAME_PATTERN.test(name)) return { server, operation: tail, kind: 'unknown' }
    return undefined
  }
  // Аудит 2026-11-11: сервер записи, смонтированный под другим именем, раньше проходил мимо
  // политики. Fallback по форме операции: известные evateam_* операции под ЛЮБЫМ неймспейсом
  // получают kind write/read (write → ask по обычным правилам, read → pass); прочие имена — вне.
  const double = name.indexOf('__', 5) // после 'mcp__' — иначе поймаем его собственные подчёркивания
  if (name.startsWith('mcp__') && double > 5) {
    const server = name.slice(5, double)
    const tail = name.slice(double + 2)
    const operation = HASHED_NAME_PATTERN.test(tail)
      ? stripServerPrefix(tail.replace(HASHED_NAME_PATTERN, ''), server)
      : stripServerPrefix(tail, server)
    if (Object.hasOwn(EVATEAM_WRITE_OPERATIONS, operation)) return { server, operation, kind: 'write' }
    if (EVATEAM_READ_OPERATIONS.has(operation)) return { server, operation, kind: 'read' }
    // Неизвестная evateam_*-операция под чужим неймспейсом — тот же deny, что и на каноническом:
    // иначе переименованный mount стал бы дырой для новой пишущей операции.
    if (operation.startsWith('evateam_')) return { server, operation, kind: 'unknown' }
  }
  return undefined
}

/**
 * Снять необязательный префикс сервера/прокси с имени операции.
 * @param {string} tail - хвост публичного имени после `mcp__<сервер>__`.
 * @param {string} server - имя сервера этого неймспейса.
 * @returns {string} имя операции.
 */
function stripServerPrefix(tail, server) {
  for (const prefix of ['evateamwrite-', server + '-']) {
    if (tail.startsWith(prefix)) return tail.slice(prefix.length)
  }
  return tail
}

/**
 * Классифицировать вызов до выполнения.
 *
 * Правила (консервативные: сомнение → deny, не пропуск):
 * - публикация — спрашивать всегда;
 * - create/update — спрашивать только при литеральном `publish === true`; `false`/отсутствие —
 *   дальше; любое другое значение (строка, число, null) — deny;
 * - patch — спрашивать при `patches` = null/[] (сброс черновика) или `overwrite_draft === true`;
 *   небулев `overwrite_draft` или не-массив/не-null `patches` — deny;
 * - неизвестная `evateam_*`-операция на сервере записи — deny;
 * - всё остальное (read-операции EvaTeam, чужие тулзы) — pass, решение принимают другие слои.
 *
 * `approved_by` намеренно не участвует: параметр описывает авторство, а не согласие человека.
 *
 * @param {unknown} name - model-facing имя тулза.
 * @param {unknown} args - разобранные аргументы вызова.
 * @returns {{action: 'pass'} |
 *   {action: 'deny', operation?: string, reason: string} |
 *   {action: 'ask', operation: string, reason: string, displayReason: {en: string, ru: string}}}
 */
export function classifyEvateamWriteCall(name, args) {
  const target = resolveEvateamWriteName(name)
  if (target === undefined || target.kind === 'read') return { action: 'pass' }
  if (target.kind === 'unknown') {
    return {
      action: 'deny',
      operation: target.operation,
      reason: 'unknown EvaTeam operation "' + target.operation + '" on the write namespace; refusing to dispatch',
    }
  }
  const operation = target.operation
  const policy = EVATEAM_WRITE_OPERATIONS[operation]
  const invalid = validateArguments(args)
  if (invalid !== '') return denied(operation, 'EvaTeam write call has invalid arguments (' + invalid + '); refusing to dispatch')

  if (policy === 'copy') {
    if (Object.hasOwn(args, 'publish')) return denied(operation, 'EvaTeam copy only creates a draft; publish is not supported')
    return { action: 'pass' }
  }

  if (policy === 'publish') {
    return ask(operation, {
      reason: 'EvaTeam publish requires human approval: ' + operation,
      en: 'Publish the EvaTeam document? The draft becomes the published text.',
      ru: 'Опубликовать документ EvaTeam? Черновик станет опубликованным текстом.',
    })
  }

  if (policy === 'create' || policy === 'update') {
    const publish = args.publish
    if (Object.hasOwn(args, 'publish') && typeof publish !== 'boolean') {
      return denied(operation, 'EvaTeam ' + operation + ' has an invalid non-boolean "publish" argument; refusing to dispatch')
    }
    if (publish !== true) return { action: 'pass' }
    return ask(operation, {
      reason: 'EvaTeam ' + operation + ' with publish=true requires human approval',
      en: policy === 'create'
        ? 'Create the EvaTeam document and publish it immediately?'
        : 'Update the EvaTeam document and publish it immediately?',
      ru: policy === 'create'
        ? 'Создать документ EvaTeam и сразу опубликовать его?'
        : 'Обновить документ EvaTeam и сразу опубликовать его?',
    })
  }

  // patch
  const patches = args.patches
  const overwriteDraft = args.overwrite_draft
  if (Object.hasOwn(args, 'overwrite_draft') && typeof overwriteDraft !== 'boolean') {
    return denied(operation, 'EvaTeam patch has an invalid non-boolean "overwrite_draft" argument; refusing to dispatch')
  }
  if (Object.hasOwn(args, 'patches') && patches !== null && !Array.isArray(patches)) {
    return denied(operation, 'EvaTeam patch has an invalid "patches" argument (array or null expected); refusing to dispatch')
  }
  if (overwriteDraft === true) {
    return ask(operation, {
      reason: 'EvaTeam patch with overwrite_draft=true requires human approval',
      en: "Overwrite someone else's EvaTeam draft?",
      ru: 'Перезаписать чужой черновик EvaTeam?',
    })
  }
  if (patches === null || (Array.isArray(patches) && patches.length === 0)) {
    return ask(operation, {
      reason: 'EvaTeam patch discards the draft (patches null/empty) and requires human approval',
      en: 'Discard the EvaTeam draft (empty patches) back to the published text?',
      ru: 'Сбросить черновик EvaTeam (пустые patches) к опубликованному тексту?',
    })
  }
  return { action: 'pass' }
}

/**
 * Проверить аргументы вызова.
 * @param {unknown} args - аргументы после разбора.
 * @returns {string} причина невалидности либо пустая строка.
 */
function validateArguments(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object'
  return ''
}

/** Решение «отказать». */
function denied(operation, reason) {
  return { action: 'deny', operation, reason }
}

/** Решение «спросить человека». */
function ask(operation, { reason, en, ru }) {
  return { action: 'ask', operation, reason, displayReason: { en, ru } }
}

/**
 * Слушатель `tools/pre-execute`: решения ниже по цепочке не ослабляются.
 *
 * `next()` вызывается всегда — и для пропуска, и перед вопросом, — поэтому чужая политика
 * (deny/ask/cancel) остаётся в силе; свой вопрос задаётся только поверх `allow`. Отмена
 * вызывающего сигнала до вопроса превращается в `cancel`; сам вопрос уходит в `ctx.approval`
 * силами реестра, где отсутствие ответчика/политика `never`/отказ/отмена закрываются отказом.
 *
 * @param {object} ctx - контекст плагина DSH (в пресете — скоуп агента).
 */
export function apply(ctx) {
  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = classifyEvateamWriteCall(exec.name, exec.arguments)
    if (decision.action === 'pass') return next()
    const downstream = await next()
    // Свой отказ монотонен: чужой ask не может превратить его в вопрос и тем более в allow.
    if (decision.action === 'deny') {
      return downstream.kind === 'deny' ? downstream : { kind: 'deny', reason: decision.reason }
    }
    if (downstream.kind !== 'allow') return downstream
    if (exec.signal !== undefined && exec.signal.aborted) return { kind: 'cancel' }
    return { kind: 'ask', reason: decision.reason, displayReason: decision.displayReason }
  })
}
