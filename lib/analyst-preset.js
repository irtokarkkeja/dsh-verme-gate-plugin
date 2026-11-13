/**
 * Пресет «Аналитик Verme»: сосед пресета настройщика на той же композиции ptc.
 *
 * Отличия от «Ассистента настройки WFM»:
 *   - persona.prefix = prompts/verme-analyst.md (аналитик: требования, правила, документация);
 *   - skill-filesystem видит analyst-skills/ (адаптированный eva-docs-write), а не skills/;
 *   - модель не назначается: её выбирает пользователь в сессии.
 *
 * HITL на запись в Еву СНЯТ (2026-11-11, решение владельца): agent-scoped политика
 * подтверждения публикаций (lib/analyst-write-approval.js) удалена из композиции — write-опы
 * идут без нативного вопроса; дисциплину «публикация по явной просьбе» держит персона-промпт.
 * Модуль политики сохранён в репо на случай возврата HITL (строка: extraRows с fileURL модуля).
 *
 * Allowlist MCP у пресета свой не заводится: снимок WFM-пресета перечислил бы чужие серверы,
 * а профиль и так режет тулзы по грантам личного токена.
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { composeRows, SNAPSHOT_DSH_VERSION } from "./agent-preset.js";

const PACKAGE_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const SNAPSHOT = JSON.parse(await readFile(join(PACKAGE_DIR, "lib", "preset-ptc-base.json"), "utf8"))

export const ANALYST_PRESET_ID = "verme-analyst"
export const ANALYST_PRESET_NAME = "Аналитик Verme"
export const ANALYST_PRESET_DESCRIPTION =
  "Аналитик Verme: требования и правила по EvaTeam, документация через eva-docs-write."

const PROMPT_FILE = join(PACKAGE_DIR, "prompts", "verme-analyst.md")
const SKILLS_DIR = join(PACKAGE_DIR, "analyst-skills")

/**
 * Строки композиции пресета-аналитика.
 * @param {string} platform - process.platform вызывающего процесса.
 * @param {string} promptText - текст промпта персоны.
 * @returns {object[]} строки плагинов для config.plugins.
 */
export function analystCompositionRows(platform, promptText) {
  return composeRows({
    platform,
    promptText,
    skillsDir: SKILLS_DIR,
  })
}

/**
 * Определение пресета для ctx.agentPresets.register().
 * @returns {Promise<object>} { id, name, description, order, plugins }.
 */
export async function analystPresetDefinition() {
  const promptText = (await readFile(PROMPT_FILE, "utf8")).trim()
  if (promptText === "") throw new Error("prompts/verme-analyst.md пуст")
  return {
    id: ANALYST_PRESET_ID,
    name: ANALYST_PRESET_NAME,
    description: ANALYST_PRESET_DESCRIPTION,
    order: SNAPSHOT.order,
    plugins: analystCompositionRows(process.platform, promptText),
  }
}

/** Версия DSH, с которой снят снимок композиции (для сверки в GUI). */
export { SNAPSHOT_DSH_VERSION }
