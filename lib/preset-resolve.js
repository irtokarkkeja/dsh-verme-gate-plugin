/**
 * Разрешение пресета сессии по трём источникам — с честным «не знаю».
 *
 * Источник правды — проекция `agentPreset` (её ведёт реестр пресетов): помнит выбор после создания
 * сессии и переживает рестарт. Заголовок фиксирует только пресет НА МОМЕНТ создания, карта из
 * события `agent-preset/selected` живёт в процессе. Проекция может бросить (например
 * «session projection cannot advance across missing seq»), и тогда молча считать «пресета нет»
 * нельзя: у сессии пресета это понижает слой запретов с 57 до 12 — fail-open без следа в журнале.
 * Поэтому неуверенный ответ возвращается отдельным флагом.
 */

/**
 * @param {object} options - источники пресета.
 * @param {() => unknown} options.project - чтение проекции сессии (может бросить).
 * @param {string} options.sessionId - id сессии (ключ карты выбора).
 * @param {Map<string, string>} [options.chosen] - карта из события `agent-preset/selected`.
 * @param {() => unknown} [options.header] - чтение пресета из заголовка сессии (может бросить).
 * @returns {{preset: string, confident: boolean}} пресет и уверенность в ответе; подсказка из заголовка
 * возвращается с confident=false: она про момент создания и могла устареть.
 */
export function resolvePreset({ project, sessionId, chosen, header }) {
  let projectionFailed = false
  try {
    const projected = typeof project === 'function' ? project() : undefined
    if (typeof projected === 'string' && projected !== '') return { preset: projected, confident: true }
  } catch {
    projectionFailed = true
  }
  const fromMap = chosen === undefined || chosen === null ? undefined : chosen.get(String(sessionId))
  if (typeof fromMap === 'string' && fromMap !== '') return { preset: fromMap, confident: true }
  try {
    const fromHeader = typeof header === 'function' ? header() : undefined
    // Заголовок — только подсказка, а НЕ источник правды: он фиксирует пресет на момент создания,
    // а сменить пресет можно позже (тогда правда в карте выбора, а карта живёт в процессе).
    // Поверить заголовку на слово значит после рестарта принять сессию пресета за standard и
    // снять её слой запретов — тот же fail-open, что и при «пресета нет».
    if (typeof fromHeader === 'string' && fromHeader !== '') return { preset: fromHeader, confident: false }
    // Заголовок пуст: пресета действительно нет, но только если проекция не падала.
    return { preset: '', confident: !projectionFailed }
  } catch {
    return { preset: '', confident: false }
  }
}
