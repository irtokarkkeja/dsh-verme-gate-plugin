/**
 * Правило «не тянуть из шлюза лишние MCP-серверы».
 *
 * SSO-ключ выдаётся на команду, и в её грантах лежит `workspace` — MCP-сервер работы с файлами
 * сессии. В DSH работа с файлами нативная (tool-fs), поэтому сервер только раздувает список тулзов
 * и путает модель. Такие серверы выбрасываем из реестра ДО монтирования: их не увидят ни агенты,
 * ни пресет «Ассистент настройки WFM».
 */

/** Серверы, которые не монтируются по умолчанию. */
export const DEFAULT_EXCLUDED_SERVERS = ["workspace"]

/**
 * Привести список исключений к канону: строки, без пустых и повторов.
 * @param {unknown} list - значение из конфига.
 * @returns {string[]} имена серверов.
 */
export function normalizeExcluded(list) {
  if (!Array.isArray(list)) return [...DEFAULT_EXCLUDED_SERVERS]
  const names = []
  for (const item of list) {
    if (typeof item !== "string") continue
    const name = item.trim()
    if (name === "" || names.includes(name)) continue
    names.push(name)
  }
  return names
}

/**
 * Разделить серверы реестра на «монтируем» и «исключены правилом».
 * @param {Iterable<string>} serverNames - имена из реестра шлюза.
 * @param {Iterable<string>} excluded - имена из правила.
 * @returns {{kept: string[], removed: string[]}} состав после фильтра.
 */
export function splitExcluded(serverNames, excluded) {
  const banned = new Set(excluded)
  const kept = []
  const removed = []
  for (const name of serverNames) {
    if (banned.has(name)) removed.push(name)
    else kept.push(name)
  }
  return { kept, removed }
}
