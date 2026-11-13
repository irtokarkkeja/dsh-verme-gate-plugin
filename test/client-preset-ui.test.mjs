/**
 * Клиентская половина: пресет настройщика включается одним тумблером из GUI.
 * Запуск: node --test test/client-preset-ui.test.mjs
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"

const source = await readFile(new URL("../client/index.cjs", import.meta.url), "utf8")
const bundle = await readFile(new URL("../lib/client.js", import.meta.url), "utf8")
const host = await readFile(new URL("../index.js", import.meta.url), "utf8")

test("вкладка пресетов есть в экране плагина", () => {
  assert.match(source, /function PresetTab\(/)
  assert.match(source, /\{ id: 'preset', label: 'Пресеты' \}/)
})

test("пресеты НЕ висят на странице «Плагины»: вкладки plugins.tab нет (0.5.1)", () => {
  // Владелец снял дублирующую вкладку: пресеты живут на своём экране, вторая точка входа в UI
  // только путала. Тест держит решение: инъекция не должна вернуться.
  assert.equal(/ctx\.slots\.inject\('plugins\.tab'/.test(source), false, "вернулась инъекция plugins.tab")
  assert.equal(/name: 'plugins\.tab'/.test(source), false, "вернулось имя слота plugins.tab")
})

test("экран ходит в обе ручки пресетов плагина", () => {
  assert.match(source, /'\/agent-preset'/)
  assert.match(source, /'\/analyst-preset'/)
})

test("в GUI два тумблера (настройщик и аналитик) и никаких списков пресетов", () => {
  assert.match(source, /'Пресет настройщика WFM'/)
  assert.match(source, /title: 'Аналитик Verme'/)
  assert.match(source, /onAnalystToggle/)
  assert.match(source, /Свой allowlist MCP/)
  assert.match(source, /dshMcpSwitchTrack/)
  assert.ok(!source.includes("'Другие пресеты профиля'"), "вернулся список чужих пресетов")
  assert.ok(!source.includes("Оставить только наш"), "вернулась кнопка «Оставить только наш»")
  assert.ok(!source.includes("onPresetVisibility"), "осталась проводка переключателей чужих пресетов")
  assert.ok(!source.includes("presetStateLabel"), "остался вывод служебного состояния пресета")
})

test("тумблер трогает только наш пресет: чужие не скрываются", () => {
  assert.ok(!host.includes("applyPresetMode"), "вернулся режим «только наш»")
  assert.ok(!host.includes("'/api/presets/only-own'"), "вернулась ручка скрытия чужих пресетов")
  assert.ok(!host.includes("'/api/presets/show-all'"), "вернулась ручка возврата чужих пресетов")
  assert.ok(!host.includes("api/presets/visibility"), "вернулась ручка скрытия пресетов профиля")
  assert.match(host, /const restoreLegacyHiddenPresets = async \(\) =>/)
})

test("собранный бандл соответствует исходнику клиента", () => {
  const header = 'window.__ModuleLoader__.load({ id: "verme-gate", factory: (require) => {'
  assert.ok(bundle.includes(header), "бандл не обёрнут загрузчиком DSH")
  // Слот plugins.tab снят в 0.5.1 — в бандле он может остаться только упоминанием в комментарии
  // (рецепт возврата), поэтому проверяем инъекцию, а не само слово.
  assert.equal(/slots\.inject\('plugins\.tab'/.test(bundle), false, "в бандле вернулась инъекция plugins.tab")
  assert.ok(bundle.includes("Пресет настройщика WFM"), "бандл отстал: пересоберите node scripts/build-client.mjs")
  assert.ok(bundle.includes("Аналитик Verme"), "в бандле нет карточки аналитика: пересоберите клиент")
  assert.ok(bundle.includes("analyst-preset"), "в бандле нет ручки аналитика")
})

test("легаси-страница: два тумблера, без ростера и кнопок", async () => {
  const page = await readFile(new URL("../page.html", import.meta.url), "utf8")
  assert.match(page, /id="presetToggle"/)
  assert.match(page, /id="analystToggle"/)
  assert.match(page, /'\/api\/analyst-preset'/)
  assert.ok(!page.includes('id="presetRoster"'), "вернулся список пресетов")
  assert.ok(!page.includes('id="presetOnlyOwn"'), "вернулась кнопка «Оставить только наш»")
  assert.ok(!page.includes('input type="checkbox" data-preset'), "вернулись галочки чужих пресетов")
})