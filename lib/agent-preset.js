/**
 * Пресет «Ассистент настройки WFM»: композиция на базе штатного пресета ptc.
 *
 * Почему снимок, а не чтение ptc во время работы: набор строк ptc меняется от релиза к релизу,
 * а kit пинит конкретную версию dsh. Снимок (lib/preset-ptc-base.json) снят с
 * @deepseek-ai/dsh-web-app/presets/ptc.patch.yml версии 0.2.1-rc.2 генератором
 * portable/gen-preset-snapshot.mjs — при смене пина dsh снимок перегенерировать.
 *
 * Отличия от ptc:
 *   - persona.prefix = промпт «Ассистента настройки WFM» (prompts/wfm-config-assistant.md);
 *   - skill-filesystem видит только skills/ самого плагина (includeDefaultRoots: false);
 *   - строки plugin-manager/plugin-market не переносятся (в ptc они выключены);
 *   - модель не назначается: её выбирает пользователь в сессии.
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const SNAPSHOT = JSON.parse(await readFile(join(PACKAGE_DIR, "lib", "preset-ptc-base.json"), "utf8"))

export const PRESET_ID = "wfm-setup"
/** Версия DSH, с которой снят снимок композиции ptc (lib/preset-ptc-base.json). */
export const SNAPSHOT_DSH_VERSION = SNAPSHOT.dshVersion
export const PRESET_NAME = "Ассистент настройки WFM"
export const PRESET_DESCRIPTION =
  "Настройка Verme WFM: читает стенд, объясняет через EvaTeam и код ядра, изменения — только после подтверждения."

const PROMPT_FILE = join(PACKAGE_DIR, "prompts", "wfm-config-assistant.md")
const SKILLS_DIR = join(PACKAGE_DIR, "skills")

/**
 * Один ряд композиции пресета с подставленными нашими значениями.
 * @param {string} platform - process.platform вызывающего процесса.
 * @returns {object[]} строки плагинов для config.plugins.
 */
export function composeRows({ platform, promptText, skillsDir, extraRows = [] }) {
  const rows = structuredClone(SNAPSHOT.plugins)
  // ptc объявляет обе оболочки и глушит чужую через !!js: bash выключен на win32, pwsh — вне win32.
  const inserts = SNAPSHOT.shell.map((entry) => ({
    id: entry.id,
    name: entry.name,
    disabled: String(entry.when).includes("!==") ? platform !== "win32" : platform === "win32",
  }))
  const timeIndex = rows.findIndex((row) => row.id === "time-context")
  rows.splice(timeIndex + 1, 0, ...inserts)
  for (const row of rows) {
    if (row.id === "persona") row.config = { ...(row.config || {}), prefix: promptText }
    if (row.id === "skill-filesystem") {
      row.config = { ...(row.config || {}), includeDefaultRoots: false, customSkillDirs: [skillsDir] }
    }
  }
  return [...rows, ...extraRows]
}

/**
 * Строки композиции пресета «Ассистент настройки WFM».
 * @param {string} platform - process.platform вызывающего процесса.
 * @param {string} promptText - текст промпта персоны.
 * @returns {object[]} строки плагинов для config.plugins.
 */
function compositionRows(platform, promptText) {
  return composeRows({ platform, promptText, skillsDir: SKILLS_DIR })
}

/**
 * Определение пресета для ctx.agentPresets.register().
 * @returns {Promise<object>} { id, name, description, order, plugins }.
 */
export async function presetDefinition() {
  const promptText = (await readFile(PROMPT_FILE, "utf8")).trim()
  if (promptText === "") throw new Error("prompts/wfm-config-assistant.md пуст")
  return {
    id: PRESET_ID,
    name: PRESET_NAME,
    description: PRESET_DESCRIPTION,
    order: SNAPSHOT.order,
    plugins: compositionRows(process.platform, promptText),
  }
}

/**
 * Держатель регистрации: включение/выключение пресета без перезапуска профиля.
 *
 * register() возвращает disposer; повторный register с тем же id бросает «Duplicate agent preset»,
 * поэтому включение идемпотентно (disposer предыдущей регистрации сначала вызывается).
 * @param {object} agentPresets - сервис ctx.agentPresets (реестр пресетов).
 * @param {(message: string) => void} warn - журнал предупреждений плагина.
 */
export function createPresetSwitch(agentPresets, warn = () => {}, options = {}) {
  const presetId = options.id === undefined ? PRESET_ID : options.id
  const definition = options.definition === undefined ? presetDefinition : options.definition
  let disposer = null
  let pending = Promise.resolve()
  let stopped = false
  let broken = ''
  /**
   * Выполнить задачу в очереди. Очередь не ломается на ошибке (следующие задачи выполняются),
   * но ошибка не глотается: её видит вызывающий (syncAgentPreset пишет её в состояние и в API).
   */
  const run = (label, task) => {
    const started = pending.then(task)
    pending = started.catch(() => {})
    return started.catch((error) => {
      warn(`пресет ${label}: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    })
  }
  return {
    /** @param {boolean} enabled - включён ли пресет сейчас. */
    set(enabled) {
      return run(enabled ? "on" : "off", async () => {
        if (enabled) {
          // stop() мог прийти, пока задача ждала в очереди: после остановки не регистрируем.
          if (stopped || disposer !== null) return
          disposer = await agentPresets.register(await definition())
        } else if (disposer !== null) {
          const current = disposer
          disposer = null
          await current()
        }
      })
    },
    /** @returns {boolean} зарегистрирован ли пресет прямо сейчас (по факту disposer). */
    get active() {
      return disposer !== null
    },
    /** @returns {string} диагностика реестра: композиция не активировалась ('' — всё в порядке). */
    get broken() {
      return broken
    },
    /**
     * Сверить регистрацию с реестром: register() отдаёт disposer даже тогда, когда композиция не
     * активировалась (реестр ловит ошибку в record.broken). Только реестр отвечает, виден ли пресет.
     * @returns {Promise<{registered: boolean, broken: string}>} реальное состояние пресета.
     */
    async verify() {
      broken = ''
      if (typeof agentPresets.list !== 'function') return { registered: disposer !== null, broken }
      let rows
      try {
        rows = await agentPresets.list()
      } catch (error) {
        return { registered: disposer !== null, broken }
      }
      if (!Array.isArray(rows)) return { registered: disposer !== null, broken }
      const row = rows.find((entry) => entry !== null && typeof entry === 'object' && entry.id === presetId)
      if (row === undefined) return { registered: false, broken: '' }
      broken = String(row.broken || '')
      return { registered: true, broken }
    },
    /**
     * Снять регистрацию при выгрузке плагина: сначала доисполняем очередь (иначе отложенный
     * set(true) зарегистрировал бы пресет уже после выгрузки), затем снимаем регистрацию.
     */
    async stop() {
      stopped = true
      await pending.catch(() => {})
      if (disposer === null) return
      const current = disposer
      disposer = null
      await current()
    },
  }
}
