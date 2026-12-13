/**
 * Пресет «Аналитик Verme»: сосед настройщика, а не замена.
 * Проверяем то, за что отвечает проводка: свои id/промпт/каталог скиллов, политика подтверждения
 * последней строкой и независимая регистрация тем же переключателем.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  ANALYST_PRESET_DESCRIPTION,
  ANALYST_PRESET_ID,
  ANALYST_PRESET_NAME,
  analystPresetDefinition,
} from "../lib/analyst-preset.js";
import { createPresetSwitch, PRESET_ID, presetDefinition } from "../lib/agent-preset.js";
import { createPresetFilter, publicToolName } from "../lib/preset-mcp-filter.js";

const PACKAGE_URL = new URL("../", import.meta.url)

const makeRegistry = () => {
  const rows = []
  return {
    rows,
    async register(definition) {
      rows.push({ id: definition.id, broken: "" })
      return async () => {
        const index = rows.findIndex((row) => row.id === definition.id)
        if (index >= 0) rows.splice(index, 1)
      }
    },
    async list() {
      return rows.map((row) => ({ ...row }))
    },
  }
}

test("определение аналитика не подменяет пресет настройщика", async () => {
  const analyst = await analystPresetDefinition()
  const setup = await presetDefinition()
  assert.equal(analyst.id, ANALYST_PRESET_ID)
  assert.notEqual(analyst.id, PRESET_ID)
  assert.equal(analyst.name, ANALYST_PRESET_NAME)
  assert.equal(analyst.description, ANALYST_PRESET_DESCRIPTION)
  assert.notEqual(analyst.plugins, setup.plugins)
  // HITL снят (0.5.4): своей дополнительной строки у аналитика больше нет — композиция та же, что у
  // настройщика, отличия только в конфиге persona/skill-filesystem.
  assert.equal(analyst.plugins.length, setup.plugins.length)
})

test("персона аналитика — его промпт, а каталог скиллов — его собственный", async () => {
  const definition = await analystPresetDefinition()
  const promptText = (await readFile(new URL("prompts/verme-analyst.md", PACKAGE_URL), "utf8")).trim()
  const persona = definition.plugins.find((row) => row.id === "persona")
  assert.equal(persona.config.prefix, promptText)
  const skills = definition.plugins.find((row) => row.id === "skill-filesystem")
  assert.equal(skills.config.customSkillDirs.length, 1)
  assert.match(skills.config.customSkillDirs[0], /\/analyst-skills$/)
  assert.equal(skills.config.includeDefaultRoots, false)
  const setup = await presetDefinition()
  assert.notDeepEqual(setup.plugins.find((row) => row.id === "skill-filesystem").config.customSkillDirs, skills.config.customSkillDirs)
})

test("HITL на запись в Еву снят: approval-строки в композиции нет (решение владельца, 0.5.4)", async () => {
  const definition = await analystPresetDefinition()
  assert.equal(
    definition.plugins.filter((row) => String(row.id).includes("write-approval")).length,
    0,
    "политика подтверждения не должна попадать в композицию: write идёт без нативного вопроса",
  )
  // Модуль политики остаётся в репо как путь возврата HITL — он должен грузиться без ошибок.
  const policy = await import(new URL("lib/analyst-write-approval.js", PACKAGE_URL))
  assert.equal(typeof policy.resolveEvateamWriteName, "function")
})

test("переключатель регистрирует аналитика независимо от пресета настройщика", async () => {
  const registry = makeRegistry()
  const analyst = createPresetSwitch(registry, () => {}, {
    id: ANALYST_PRESET_ID,
    definition: analystPresetDefinition,
  })
  const setup = createPresetSwitch(registry, () => {})
  await setup.set(true)
  await analyst.set(true)
  assert.deepEqual(registry.rows.map((row) => row.id).sort(), [ANALYST_PRESET_ID, PRESET_ID].sort())
  assert.deepEqual(await analyst.verify(), { registered: true, broken: "" })
  await analyst.set(false)
  assert.deepEqual(await analyst.verify(), { registered: false, broken: "" })
  assert.deepEqual(registry.rows.map((row) => row.id), [PRESET_ID])
  await setup.stop()
})

test("allowlist аналитика — снимок по факту работы: доказательства и запись в Еву без исполнения кода", async () => {
  const snapshot = JSON.parse(await readFile(new URL("lib/preset-analyst-allowlist.json", PACKAGE_URL), "utf8"))
  assert.deepEqual(Object.keys(snapshot).sort(), [
    "coderead", "coderunner", "codesearch", "evateam", "evateamwrite", "github", "redmine", "sql", "wfm",
  ])
  // 0.5.2 пересмотрел снимок по факту работы аналитика: github/wfm/coderunner вернулись (чтение и
  // операции стенда), вне профиля остались только исполнение кода и свои файлы.
  for (const server of ["workspace", "sandbox"]) {
    assert.equal(snapshot[server], undefined, server + " не должен попасть в allowlist аналитика")
  }
  assert.deepEqual(snapshot.evateamwrite, [
    "evateam_copy_document",
    "evateam_create_document",
    "evateam_patch_document",
    "evateam_publish_document",
    "evateam_update_document",
  ])
  // evateam_rpc разрешён осознанно: 83 реальных вызова — рабочая механика KB, не escape-hatch.
  assert.ok(snapshot.evateam.includes("evateam_rpc"), "rpc — рабочая механика KB аналитика")
  assert.ok(snapshot.redmine.includes("redmine_update_issue"), "ведение статусов задач — рутина аналитика")
  assert.ok(!snapshot.codesearch.includes("rebuild") && !snapshot.codesearch.includes("update"), "переиндексация — не работа аналитика")
  for (const writing of ["redmine_add_note", "redmine_create_issue", "redmine_upload"]) {
    assert.ok(!snapshot.redmine.includes(writing), "запись в PDM вне профиля: " + writing)
  }
  assert.ok(snapshot.redmine.includes("redmine_search") && snapshot.sql.includes("execute_select"))
  // github в шлюзе — только чтение (пишущих тулзов нет), поэтому сервер разрешён целиком.
  assert.ok(snapshot.github.includes("list_commits") && snapshot.github.includes("pull_request_read"))
  assert.equal(Object.values(snapshot).flat().length, 83)
})

// Генератор читает экспорт агента-предка, который живёт в монорепозитории и в npm-пакет не входит.
// В установленном пакете сверять нечего: гейт дрейфа — проверка исходников, а не дистрибутива.
const ANCESTOR_EXPORT = new URL("../../deploy/stack/mongo/agents/verme-pipeline.json", PACKAGE_URL)

test(
  "снимок аналитика не дрейфует от генератора",
  {
    skip: existsSync(ANCESTOR_EXPORT)
      ? false
      : "экспорт агента-предка есть только в монорепозитории: в установленном пакете генератор сверять не с чем",
  },
  () => {
    const check = execFileSync("node", ["scripts/gen-preset-analyst-allowlist.mjs", "--check"], { cwd: PACKAGE_URL, encoding: "utf8" })
    assert.match(check, /снимок актуален/)
  }
)

test("фильтр пресета пропускает тулзы аналитика и скрывает остальные MCP-тулзы", async () => {
  const snapshot = JSON.parse(await readFile(new URL("lib/preset-analyst-allowlist.json", PACKAGE_URL), "utf8"))
  const filter = createPresetFilter({ presetId: ANALYST_PRESET_ID, snapshot })
  const allowed = (server, raw) => publicToolName(server, server + "-" + raw)
  for (const [server, raw] of [
    ["evateam", "evateam_get_document"],
    ["evateamwrite", "evateam_publish_document"],
    ["evateamwrite", "evateam_copy_document"],
    ["sql", "execute_select"],
    ["codesearch", "search"],
    ["redmine", "redmine_search"],
    ["coderead", "repo_read"],
  ]) {
    assert.equal(filter.allows(allowed(server, raw)), true, server + "-" + raw + " должен быть разрешён")
  }
  // 0.5.2: github/wfm/coderunner и evateam_rpc — часть реальной работы аналитика, они разрешены.
  for (const [server, raw] of [
    ["github", "list_commits"],
    ["coderunner", "coderunner_find"],
    ["wfm", "wfm_call"],
    ["evateam", "evateam_rpc"],
    ["redmine", "redmine_update_issue"],
  ]) {
    assert.equal(filter.allows(allowed(server, raw)), true, server + "-" + raw + " должен быть разрешён")
  }
  // Вне профиля аналитика остаются исполнение кода, свои файлы и тулзы вне снимка.
  for (const [server, raw] of [
    ["sandbox", "bash"],
    ["workspace", "ws_write"],
    ["github", "issue_read_not_in_snapshot"],
  ]) {
    assert.equal(filter.allows(allowed(server, raw)), false, server + "-" + raw + " должен быть скрыт")
  }
})

test("тумблер аналитика есть в проводке, включён по умолчанию и виден в UI", async () => {
  const source = await readFile(new URL("index.js", PACKAGE_URL), "utf8")
  assert.match(source, /analystPreset: z\.boolean\(\)\.default\(true\)/)
  assert.match(source, /'\/api\/analyst-preset'/)
  assert.match(source, /await preset\.set\(state\.analystPresetEnabled\)/)
  const client = await readFile(new URL("lib/client.js", PACKAGE_URL), "utf8")
  assert.match(client, /Аналитик Verme/)
  assert.match(client, /analyst-preset/)
  assert.match(client, /Свой allowlist MCP/)
})
