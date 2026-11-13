/**
 * Загрузка снимка allowlist'а пресета — так, чтобы битый файл не ронял импорт плагина.
 *
 * Регрессия 0.4.1: снимок читался прямо в объявлении `PRESET_ALLOW_SNAPSHOTS`, а массив ошибок
 * объявлялся строкой ниже. При отсутствующем/битом файле `push` в неинициализированную `const`
 * давал `ReferenceError: Cannot access … before initialization` — импорт плагина падал целиком,
 * хотя README обещал «пустой фильтр и запись в snapshotErrors». Поэтому загрузка вынесена сюда:
 * ошибка — это данные (текст в `errors`), а не исключение импорта.
 * @module preset-snapshot
 */

/**
 * Прочитать снимок и вернуть его вместе с ошибками чтения.
 * @param {object} options - источники.
 * @param {string} options.presetId - id пресета (для текста ошибки).
 * @param {() => string} options.read - чтение файла снимка (может бросить).
 * @returns {{snapshot: Record<string, string[]>, errors: string[]}} снимок и ошибки.
 */
export function loadSnapshot({ presetId, read }) {
  const errors = []
  let text = ''
  try {
    text = String(read())
  } catch (error) {
    errors.push('снимок пресета ' + presetId + ' не прочитан: ' + messageOf(error))
    return { snapshot: {}, errors }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    errors.push('снимок пресета ' + presetId + ' не разобран как JSON: ' + messageOf(error))
    return { snapshot: {}, errors }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    errors.push('снимок пресета ' + presetId + ': ожидался объект {сервер: [тулзы]}, получено '
      + (Array.isArray(parsed) ? 'массив' : typeof parsed))
    return { snapshot: {}, errors }
  }
  const snapshot = {}
  for (const [server, tools] of Object.entries(parsed)) {
    if (!Array.isArray(tools)) {
      errors.push('снимок пресета ' + presetId + ': у сервера ' + server + ' список тулзов не массив')
      continue
    }
    snapshot[server] = tools.filter((tool) => typeof tool === 'string')
  }
  if (Object.keys(snapshot).length === 0) errors.push('снимок пресета ' + presetId + ' пуст: скрыты все MCP-тулзы')
  return { snapshot, errors }
}

/**
 * Текст ошибки без обёрток Node.
 * @param {unknown} error - что бросили.
 * @returns {string} сообщение.
 */
function messageOf(error) {
  if (error === null || error === undefined) return 'неизвестная ошибка'
  const message = error instanceof Error ? error.message : String(error)
  return message === '' ? String(error) : message
}
