import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { analystPresetDefinition } from "../lib/analyst-preset.js"
import { contains } from "./helpers/eva-skill-text.mjs"

const skillURL = new URL("../analyst-skills/eva-docs-write/SKILL.md", import.meta.url)

// Static contract lint only; model compliance needs the probe described in native-tools.md.
test("Analyst bundled skill describes snapshot-bound row insertion rather than replacement", async () => {
  const skill = await readFile(skillURL, "utf8")
  for (const term of ["view=\"tables\"", "table_index", "row_offset", "table_id", "after_row", "cells", "table_insert_row", "stale", "table_changes", "cell_details", "адреса ссылок и оформление", "code_or_id"]) {
    // Имя целым словом: after_row не должен находиться внутри after_row_index.
    assert.ok(contains(skill, term), "Missing table workflow contract: " + term)
  }
  assert.match(skill, /отдельн[^\n]*таблиц[^\n]*не|не[^\n]*отдельн[^\n]*таблиц/i)
  assert.match(skill, /ревью[^\n]*исходн|исходн[^\n]*ревью/i)
  assert.doesNotMatch(skill, /Повтор того же патча даёт\s+`noop`/)
})

test("Analyst still uses its bundled skill root without adding approval policy", async () => {
  const preset = await analystPresetDefinition()
  const composition = JSON.stringify(preset.plugins)
  assert.match(composition, /analyst-skills/)
  assert.doesNotMatch(composition, /analyst-write-approval/)
})
