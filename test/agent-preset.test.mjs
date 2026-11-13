/**
 * Пресет «Ассистент настройки WFM»: композиция и переключатель регистрации.
 * Запуск: node --test test/agent-preset.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPresetSwitch, presetDefinition, PRESET_ID } from '../lib/agent-preset.js'

/** Реестр пресетов в памяти: считает регистрации и умеет падать по требованию. */
const makeRegistry = (options = {}) => {
  const state = { registrations: 0, disposals: 0, ids: [], failRegister: options.failRegister === true }
  return {
    state,
    async register(definition) {
      if (state.failRegister) throw new Error("Duplicate agent preset: " + definition.id)
      state.registrations += 1
      state.ids.push(definition.id)
      return async () => { state.disposals += 1 }
    },
  }
}

test("определение пресета собрано на базе ptc и не перечисляет MCP-тулзы", async () => {
  const definition = await presetDefinition()
  assert.equal(definition.id, PRESET_ID)
  const ids = definition.plugins.map((row) => row.id)
  for (const required of ["persona", "tool-fs", "skill-filesystem", "tool-skill", "present"]) {
    assert.ok(ids.includes(required), "нет строки " + required)
  }
  // MCP объявляет сам плагин по правам ключа: строк mcp-client в пресете быть не должно.
  assert.equal(ids.some((id) => id.includes("mcp")), false)
  const persona = definition.plugins.find((row) => row.id === "persona")
  assert.ok(persona.config.prefix.includes("ассистент"), "в персона не попал промпт настройщика")
  const skills = definition.plugins.find((row) => row.id === "skill-filesystem")
  assert.equal(skills.config.includeDefaultRoots, false, "навыки пресета не должны видеть общие каталоги")
  assert.equal(skills.config.customSkillDirs.length, 1)
  assert.ok(skills.config.customSkillDirs[0].endsWith("/skills"))
  // Обе оболочки: чужая платформа выключена, своя включена.
  const bash = definition.plugins.find((row) => row.id === "tool-bash")
  const pwsh = definition.plugins.find((row) => row.id === "tool-pwsh")
  if (process.platform === "win32") {
    assert.equal(bash.disabled, true)
    assert.notEqual(pwsh.disabled, true)
  } else {
    assert.equal(pwsh.disabled, true)
    assert.notEqual(bash.disabled, true)
  }
})

test("включение идемпотентно, выключение снимает регистрацию", async () => {
  const registry = makeRegistry()
  const preset = createPresetSwitch(registry, () => {})
  await preset.set(true)
  await preset.set(true)
  assert.equal(registry.state.registrations, 1)
  assert.equal(preset.active, true)
  await preset.set(false)
  assert.equal(registry.state.disposals, 1)
  assert.equal(preset.active, false)
})

test("ошибка регистрации не глотается: вызывающий видит причину", async () => {
  const registry = makeRegistry({ failRegister: true })
  const warnings = []
  const preset = createPresetSwitch(registry, (message) => warnings.push(message))
  await assert.rejects(() => preset.set(true), /Duplicate agent preset/)
  assert.equal(preset.active, false)
  assert.equal(warnings.length, 1)
  // Очередь жива: следующее выключение не падает и не снимает несуществующую регистрацию.
  await preset.set(false)
  assert.equal(registry.state.disposals, 0)
})

test("verify() берёт правду из реестра: сломанная композиция не считается включённой", async () => {
  const registry = makeRegistry()
  registry.list = async () => [{ id: PRESET_ID, broken: "agent preset wfm-setup: Cannot find module @deepseek-ai/dsh-tool-fs" }]
  const preset = createPresetSwitch(registry, () => {})
  await preset.set(true)
  const roster = await preset.verify()
  assert.equal(roster.registered, true)
  assert.match(roster.broken, /Cannot find module/)
  assert.equal(preset.broken, roster.broken)
  // Пресета нет в списке — значит он не смонтирован, что бы ни говорил disposer.
  registry.list = async () => []
  const missing = await preset.verify()
  assert.equal(missing.registered, false)
  assert.equal(missing.broken, "")
})

test("verify() без list() опирается на disposer и не падает", async () => {
  const registry = makeRegistry()
  const preset = createPresetSwitch(registry, () => {})
  await preset.set(true)
  const roster = await preset.verify()
  assert.deepEqual(roster, { registered: true, broken: "" })
  await preset.set(false)
  assert.deepEqual(await preset.verify(), { registered: false, broken: "" })
})

test("stop ждёт очередь и не даёт отложенной регистрации воскресить пресет", async () => {
  const registry = makeRegistry()
  const preset = createPresetSwitch(registry, () => {})
  const enabling = preset.set(true)
  const stopping = preset.stop()
  await Promise.all([enabling, stopping])
  assert.equal(preset.active, false)
  assert.equal(registry.state.disposals, registry.state.registrations)
  await preset.set(true)
  assert.equal(preset.active, false, "после stop регистрация не выполняется")
})
