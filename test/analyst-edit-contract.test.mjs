import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { analystPresetDefinition } from "../lib/analyst-preset.js"

const skillURL = new URL("../analyst-skills/eva-docs-write/SKILL.md", import.meta.url)
const referenceURL = new URL("../analyst-skills/eva-docs-write/references/native-tools.md", import.meta.url)

// Offline instruction-contract checks, not evidence that a model follows these instructions.
test("bundled workflow uses additive inline edits without reconstructing the old block", async () => {
  const skill = await readFile(skillURL, "utf8")
  const reference = await readFile(referenceURL, "utf8")
  assert.match(skill, /append_inline/)
  assert.match(skill, /дополнени[^\n]*не[^\n]*replace_block/i)
  assert.match(reference, /append_inline[^\n]*find[^\n]*markdown/)
  assert.match(reference, /закрывающ[^\n]*тег/i)
  assert.match(reference, /не пересобирай[^\n]*стар[^\n]*блок/i)
  assert.match(reference, /один[^\n]*inline-фрагмент/i)
})

test("inline separator reference states explicit deterministic spacing", async () => {
  const reference = await readFile(referenceURL, "utf8")
  assert.match(reference, /separator[^\n]*необязательн/i)
  assert.match(reference, /16[^\n]*символ/i)
  assert.match(reference, /один ASCII-пробел/)
  assert.match(reference, /пустая строка[^\n]*склеива/i)
})

test("bundled color contract distinguishes foreground from background without claiming visual evidence", async () => {
  const skill = await readFile(skillURL, "utf8")
  const reference = await readFile(referenceURL, "utf8")
  assert.match(skill, /color[^\n]*цвет текста[^\n]*background-color[^\n]*фон/i)
  assert.match(reference, /3, 4, 6 или 8/)
  assert.match(reference, /3[–-]30[^\n]*латинск/i)
  assert.match(reference, /не[^\n]*произвольн[^\n]*CSS/i)
  assert.match(reference, /не[^\n]*rgb\(\)[^\n]*!important/i)
  assert.match(reference, /readback[^\n]*не[^\n]*визуальн/i)
})

test("bundled workflow does not equate personal token with actor readiness", async () => {
  const skill = await readFile(skillURL, "utf8")
  assert.match(skill, /личный токен[^\n]*не подтверждает личность/i)
  // выключенное накопление: одна фраза пользователю и остановка, без цикла
  assert.match(skill, /накопление выключено[^\n]*остановись/i)
})

test("registered Analyst persona preserves acceptance criteria and states verification limits", async () => {
  const preset = await analystPresetDefinition()
  const persona = preset.plugins.find((row) => row.id === "persona").config.prefix
  assert.match(persona, /исходные критерии приёмки/i)
  assert.match(persona, /ссылки и оформление/i)
  assert.match(persona, /визуальн[^\n]*доказательств/i)
  assert.match(persona, /внешн[^\n]*атомарн/i)
  assert.match(persona, /неизвестн[^\n]*повтор|повтор[^\n]*неизвестн/i)
  assert.doesNotMatch(persona, /expected_revision|table_id|doc_base|doc_draft/)
})

test("bundled workflow binds every patch family to the selected raw revision", async () => {
  const skill = await readFile(skillURL, "utf8")
  assert.match(skill, /snapshot\.revision/)
  assert.match(skill, /expected_revision/)
  assert.match(skill, /блочн[^\n]*табличн|табличн[^\n]*блочн/i)
  assert.match(skill, /по порядку/i)
  assert.match(skill, /кажд[^\n]*перечит|перечит[^\n]*кажд/i)
  assert.doesNotMatch(skill, /evateam_get_document\(code[,)]/)
})

test("bundled workflow distinguishes local confirmation from uncertain application", async () => {
  const skill = await readFile(skillURL, "utf8")
  for (const term of ["commit.outcome", "confirmed", "conflict", "unknown", "process_local", "external_atomic"]) {
    assert.ok(skill.includes(term), "Missing commit limit: " + term)
  }
  assert.match(skill, /unknown[^\n]*мог[^\n]*примен/i)
  // Контракт сервера: confirmed всегда оставляет опубликованный текст неизменным, а совпадение байтов
  // с ожидаемыми описывает только storage=exact (normalized — пересериализация сохранённого HTML).
  assert.match(skill, /подтверждает запись,?[^\n]*опубликованная версия не изменилась/i)
  assert.match(skill, /storage=exact[^\n]*перечитал ожидаемые байты/i)
  assert.match(skill, /не повторяй[^\n]*вслепую/i)
})

test("native reference explains shared revisions, observation metadata, and honest probe scope", async () => {
  const reference = await readFile(referenceURL, "utf8")
  for (const term of ["published_revision", "draft_revision", "source", "revision", "doc_base", "doc_draft", "cell_details", "href"]) {
    assert.ok(reference.includes(term), "Missing observation contract: " + term)
  }
  assert.match(reference, /люб[^\n]*изменени[^\n]*исходн|исходн[^\n]*люб[^\n]*изменени/i)
  assert.match(reference, /не[^\n]*поведенческ|не[^\n]*поведение модели/i)
  assert.match(reference, /исходн[^\n]*критери/i)
  assert.match(reference, /жёлт|желт/i)
  assert.match(reference, /блок[^\n]*таблиц[^\n]*блок|таблиц[^\n]*блок[^\n]*таблиц/i)
})
