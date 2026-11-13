/**
 * Инвентарь агент-пресетов профиля: какие пресеты видит селектор и какими строками загрузчика они
 * объявлены. Нужно, чтобы из плагина можно было включать и выключать пресеты без правки профиля:
 * у строки загрузчика есть опция disabled, и её изменение на ходу снимает/возвращает пресет.
 */

/** Имя пакета, которым объявляется строка агент-пресета в загрузчике. */
const PRESET_PLUGIN = "dsh-agent-preset"

/**
 * Собрать строки пресетов из итератора записей загрузчика.
 * @param {Iterable<object>} entries - записи загрузчика (ctx.loader.entries()).
 * @returns {{entryId: string, presetId: string, title: string, disabled: boolean}[]} строки пресетов.
 */
export function collectPresetRows(entries) {
  const rows = []
  for (const entry of entries) {
    const options = entry !== null && typeof entry === "object" && entry.options ? entry.options : {}
    const name = typeof options.name === "string" ? options.name : ""
    // Точно пакет пресета, а не его родственники вроде dsh-agent-preset-registry.
    if (!name.endsWith("/" + PRESET_PLUGIN) && name !== PRESET_PLUGIN) continue
    const config = options.config !== null && typeof options.config === "object" ? options.config : {}
    rows.push({
      entryId: String(entry.id),
      presetId: String(config.id || ""),
      title: String(config.name || config.id || entry.id),
      disabled: entry.disabled === true,
    })
  }
  return rows
}

/**
 * Слить строки загрузчика с фактическим составом реестра пресетов.
 * Программно зарегистрированные пресеты (например наш) строк в загрузчике не имеют — их добавляем сами.
 * @param {{entryId: string, presetId: string, title: string, disabled: boolean}[]} loaderRows - строки загрузчика.
 * @param {{id: string, name?: string, broken?: string}[]} registryRows - ответ agentPresets.list().
 * @returns {{entryId: string, presetId: string, title: string, visible: boolean, registered: boolean, broken: string}[]} состав селектора.
 */
export function mergeRoster(loaderRows, registryRows) {
  const known = new Map()
  for (const row of Array.isArray(registryRows) ? registryRows : []) {
    if (row !== null && typeof row === "object" && typeof row.id === "string") known.set(row.id, row)
  }
  const merged = []
  for (const row of loaderRows) {
    const record = known.get(row.presetId)
    merged.push({
      entryId: row.entryId,
      presetId: row.presetId,
      title: row.title,
      visible: row.disabled !== true,
      registered: record !== undefined,
      broken: record === undefined ? "" : String(record.broken || ""),
    })
  }
  for (const entry of known) {
    const id = entry[0]
    const record = entry[1]
    if (loaderRows.some((row) => row.presetId === id)) continue
    merged.push({
      entryId: "",
      presetId: id,
      title: String(record.name || id),
      visible: true,
      registered: true,
      broken: String(record.broken || ""),
    })
  }
  return merged
}

/**
 * Можно ли скрыть пресет: в селекторе обязан остаться хотя бы один видимый.
 * @param {{presetId: string, visible: boolean}[]} roster - состав селектора.
 * @param {string} presetId - кого скрываем.
 * @returns {boolean} true, если скрытие не оставит пользователя без пресетов.
 */
export function canHide(roster, presetId) {
  const visible = roster.filter((row) => row.visible && row.presetId !== presetId)
  return visible.length > 0
}
