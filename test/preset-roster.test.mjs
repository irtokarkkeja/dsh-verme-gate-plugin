/**
 * Видимость агент-пресетов: строки загрузчика ↔ реестр пресетов.
 * Запуск: node --test test/preset-roster.test.mjs
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { canHide, collectPresetRows, mergeRoster } from "../lib/preset-roster.js"

/** Запись загрузчика с опциями пресета. */
const entry = (id, presetId, disabled = false) => ({
  id,
  disabled,
  options: { name: "@deepseek-ai/dsh-agent-preset", config: { id: presetId, name: "Пресет " + presetId } },
})

test("collectPresetRows берёт только строки агент-пресетов и их реальные id", () => {
  const rows = collectPresetRows([
    entry("include:preset-ptc", "ptc"),
    { id: "loader", options: { name: "@deepseek-ai/cordis-plugin-loader" } },
    { id: "include:agent-preset-registry", options: { name: "@deepseek-ai/dsh-agent-preset-registry" } },
    entry("include:preset-minimal", "minimal", true),
  ].values())
  assert.deepEqual(rows, [
    { entryId: "include:preset-ptc", presetId: "ptc", title: "Пресет ptc", disabled: false },
    { entryId: "include:preset-minimal", presetId: "minimal", title: "Пресет minimal", disabled: true },
  ])
})

test("mergeRoster: видимость из загрузчика, программные пресеты добавляются", () => {
  const loaderRows = [
    { entryId: "include:preset-ptc", presetId: "ptc", title: "PTC mode", disabled: false },
    { entryId: "include:preset-minimal", presetId: "minimal", title: "Minimal mode", disabled: true },
  ]
  const registryRows = [
    { id: "ptc", name: "PTC mode" },
    { id: "minimal", name: "Minimal mode", broken: "нет пакета" },
    { id: "wfm-setup", name: "Ассистент настройки WFM" },
  ]
  const roster = mergeRoster(loaderRows, registryRows)
  assert.deepEqual(roster.map((row) => [row.presetId, row.visible, row.registered]), [
    ["ptc", true, true],
    ["minimal", false, true],
    ["wfm-setup", true, true],
  ])
  assert.equal(roster[1].broken, "нет пакета")
  assert.equal(roster[2].entryId, "")
})

test("canHide не даёт скрыть последний видимый пресет", () => {
  const roster = [
    { presetId: "ptc", visible: true },
    { presetId: "minimal", visible: false },
  ]
  assert.equal(canHide(roster, "ptc"), false)
  assert.equal(canHide(roster, "minimal"), true)
  assert.equal(canHide([{ presetId: "ptc", visible: true }, { presetId: "wfm-setup", visible: true }], "ptc"), true)
})
