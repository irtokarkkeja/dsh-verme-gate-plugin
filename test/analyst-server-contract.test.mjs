/**
 * Соглашение «плагин ↔ сервер Евы»: скилл и справочник называют только те тулзы, ops, параметры,
 * поля и исходы, которые есть в fixtures/eva-write-contract.json, а файл выведен из исходников
 * сервера — deploy/stack/evateam-mcp/test_contract_export.py сверяет свой экспорт с этим файлом
 * (в изолированном контейнере — с дословной копией файла внутри теста; вне monorepo эта сверка
 * пропускается, пакет распространяется без deploy/).
 *
 * Это статическая сверка имён: она доказывает, что текст не называет несуществующих тулзов и ops,
 * и не доказывает, что модель следует тексту. Запуск: node --test test/analyst-server-contract.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { tableOps } from './helpers/eva-skill-text.mjs'

const SKILL_URL = new URL('../analyst-skills/eva-docs-write/SKILL.md', import.meta.url)
const REFERENCE_URL = new URL('../analyst-skills/eva-docs-write/references/native-tools.md', import.meta.url)
const CONTRACT_URL = new URL('fixtures/eva-write-contract.json', import.meta.url)
const SERVER_TEST_URL = new URL('../../../deploy/stack/evateam-mcp/test_contract_export.py', import.meta.url)

/** Прочитать файл; отсутствие — пустая строка, чтобы падало осмысленное утверждение, а не ENOENT. */
const read = async (url) => {
  try {
    return await readFile(url, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return ''
    throw error
  }
}

/** Имя тулзы: evateam_<имя>, целиком. */
const TOOL = /evateam_[a-z_]+/g
/** Имя из нескольких слов через подчёркивание: параметр, поле, op. Одно слово в прозе именем не считается. */
const SNAKE = /[a-z][a-z0-9]*(?:_[a-z0-9]+)+/g
/** Фрагмент в обратных кавычках: имена в тексте стоят только так. */
const TICKS = /`([^`\n]+)`/g

/**
 * Слова в обратных кавычках, которые не являются именем из контракта: обиходные имена и языки.
 * Новое слово сюда добавляется только после проверки, что это не переименованный параметр.
 */
const PROSE = new Set([
  'code', 'create', 'patch', 'span', 'color', 'plantuml', 'false', 'id', 'mcp__', 'mcp__verme', 'stale', 'unreviewed',
])

const contractText = await read(CONTRACT_URL)
// До фикстуры — пустой контракт: падает первое утверждение с именем файла, а не JSON.parse.
const contract = contractText ? JSON.parse(contractText)
  : { tools: { read: [], write: [] }, ops: [], op_fields: [], parameters: {}, response_fields: [],
      identity_check: [], marker_comment: [], marker_fields: [], document_source: [], mode: [],
      commit: { outcome: [], reason: [], storage: [], scope: [], fields: [] } }
const sorted = (rows) => [...new Set(rows)].sort()
// Начала значений marker_comment («off:») — те же имена без двоеточия.
const starts = contract.marker_comment.map((value) => value.replace(/:$/, ''))
const kinds = {
  tool: sorted([...contract.tools.read, ...contract.tools.write]),
  op: sorted(contract.ops),
  opField: sorted(contract.op_fields),
  parameter: sorted(Object.values(contract.parameters).flat()),
  outcome: sorted(contract.commit.outcome),
  value: sorted([...contract.identity_check, ...starts, ...contract.commit.reason, ...contract.commit.storage,
    ...contract.commit.scope, ...contract.document_source, ...contract.mode]),
  field: sorted([...contract.response_fields, ...contract.commit.fields, ...contract.marker_fields]),
}
/** имя → вид в контракте. */
const owner = new Map(Object.entries(kinds).flatMap(([kind, names]) => names.map((name) => [name, kind])))

const skill = await read(SKILL_URL)
const reference = await read(REFERENCE_URL)
const docs = [['скилл', skill], ['reference', reference]]
const unique = (rows) => [...new Set(rows)]

const ticksOf = (text) => [...text.matchAll(TICKS)].map((match) => match[1])
const toolsOf = (text) => unique([...text.matchAll(TOOL)].map((match) => match[0]))
const snakeOf = (text) => unique([...text.matchAll(SNAKE)].map((match) => match[0]))

/** Первый идентификатор фрагмента: draft=true → draft, commit.outcome=confirmed → commit.outcome. */
const leadOf = (snippet) => snippet.match(/^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*/)?.[0]

test('фикстура контракта на месте и непуста', () => {
  assert.ok(contractText.length > 0, 'нет test/fixtures/eva-write-contract.json — выведи его тестом сервера')
  for (const [kind, names] of Object.entries(kinds)) {
    assert.ok(names.length > 0, 'в контракте пустой раздел: ' + kind)
    assert.deepEqual(names, [...new Set(names)].sort(), 'контракт ' + kind + ': дубли или не по алфавиту')
  }
})

test('тулзы: каждое имя evateam_* в скилле и справочнике есть в контракте, каждый тулз контракта назван', () => {
  for (const [name, text] of docs) {
    for (const tool of toolsOf(text)) {
      assert.equal(owner.get(tool), 'tool', name + ': тулзы нет в контракте сервера: ' + tool)
    }
  }
  const named = unique([...toolsOf(skill), ...toolsOf(reference)])
  assert.deepEqual(named.sort(), kinds.tool.slice().sort(), 'набор тулзов в тексте и в контракте разошёлся')
  assert.deepEqual(toolsOf(skill).filter((tool) => !contract.tools.read.includes(tool)).sort(),
    contract.tools.write.slice().sort(), 'скилл должен называть все четыре write-тулза')
})

test('ops: таблица и все составные имена — из контракта, каждый op контракта назван', () => {
  const table = tableOps(skill)
  assert.ok(table.length > 0, 'в скилле нет таблицы «Блочные ops»')
  const names = unique([...snakeOf(skill), ...snakeOf(reference), ...table])
  for (const name of names) {
    assert.ok(owner.has(name), 'имени нет в контракте сервера: ' + name)
  }
  assert.deepEqual(contract.ops.filter((op) => !names.includes(op)), [],
    'ops контракта не названы в тексте')
  assert.deepEqual(table.filter((op) => !contract.ops.includes(op)), [], 'в таблице ops есть чужое имя')
})

test('параметры: аргументы в вызовах и имена вида name=value — из контракта', () => {
  for (const [name, text] of docs) {
    for (const [, tool, args] of text.matchAll(/(evateam_[a-z_]+)\(([^)`\n]*)\)/g)) {
      const allowed = contract.parameters[tool] || []
      for (const arg of args.split(',').map((row) => row.trim()).filter(Boolean)) {
        const parameter = leadOf(arg)
        assert.ok(allowed.includes(parameter),
          name + ': у ' + tool + ' нет параметра ' + parameter + ' (есть: ' + allowed.join(', ') + ')')
      }
    }
    for (const snippet of ticksOf(text)) {
      // вид name=value / name: value: имя должно быть параметром, полем ответа или полем op.
      const named = snippet.match(/^([a-z][a-z0-9_]*|[a-z_]+\.[a-z_]+)\s*[=:]\s*(.*)$/)
      if (!named) continue
      for (const part of named[1].split('.')) {
        assert.ok(owner.has(part), name + ': имени нет в контракте сервера: ' + snippet)
      }
    }
    // составные имена внутри {…} после имени op: `append_inline {find, markdown}`
    for (const op of contract.ops) {
      const shape = new RegExp('`' + op + '` \\{([^}]+)\\}' + '`', 'g')
      for (const [, list] of text.matchAll(shape)) {
        for (const part of list.split(',').map((row) => row.trim())) {
          assert.ok(contract.op_fields.includes(part), name + ': у op нет поля ' + part)
        }
      }
    }
  }
})

test('исходы commit.outcome: каждый назван в скилле и в справочнике, значения — из контракта', () => {
  for (const [name, text] of docs) {
    const values = new Set()
    for (const snippet of ticksOf(text)) {
      const form = snippet.match(/^commit\.outcome=([a-z_]+)$/)
      if (form) values.add(form[1])
      else if (contract.commit.outcome.includes(snippet)) values.add(snippet)
    }
    assert.deepEqual(contract.commit.outcome.filter((outcome) => !values.has(outcome)), [],
      name + ': исходы commit не описаны')
    for (const [, value] of text.matchAll(/`(?:commit\.outcome|reason|storage)=([a-z_]+)`/g)) {
      const allowed = [...contract.commit.outcome, ...contract.commit.reason, ...contract.commit.storage]
      assert.ok(allowed.includes(value), name + ': значения нет в контракте: ' + value)
    }
  }
})

test('одно слово в обратных кавычках — имя из контракта или обиходное слово из списка', () => {
  for (const [name, text] of docs) {
    for (const snippet of ticksOf(text)) {
      if (kinds.value.includes(snippet)) continue
      // Не имя: путь, CSS-свойство, вызов вида rgb(); имена вида name=value проверены выше.
      if (/[-/()]/.test(snippet)) continue
      const lead = leadOf(snippet)
      if (!lead || lead.includes('_') || lead.includes('.')) continue
      assert.ok(owner.has(lead) || PROSE.has(lead),
        name + ': неизвестное имя в обратных кавычках: ' + snippet)
    }
  }
})

test('поля ответа, названные в тексте, есть в фикстуре', () => {
  // Сами ключи сверяет тест сервера; здесь — что список в фикстуре не оторвался от текста.
  const named = new Set([...snakeOf(skill), ...snakeOf(reference), ...ticksOf(skill), ...ticksOf(reference)]
    .flatMap((snippet) => (leadOf(snippet) || '').split('.')).filter(Boolean))
  assert.deepEqual(contract.response_fields.filter((field) => !named.has(field)), [],
    'в контракте поля, которых нет в тексте')
})

const serverTest = await read(SERVER_TEST_URL)

test('копия контракта в тесте сервера побайтно равна фикстуре', { skip: serverTest ? false : 'вне monorepo: deploy/stack/evateam-mcp недоступен' }, () => {
  const embedded = serverTest.match(/CONTRACT_JSON = r"""\n([\s\S]*?)\n"""/)
  assert.ok(embedded, 'в test_contract_export.py нет константы CONTRACT_JSON')
  assert.equal(embedded[1] + '\n', contractText,
    'test_contract_export.py несёт другую копию контракта: перенеси фикстуру в неё дословно')
})