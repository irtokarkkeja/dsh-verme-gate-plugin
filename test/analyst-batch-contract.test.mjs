/**
 * Серверный контракт EvaTeam (плагин 0.5.14) в bundled-упаковке пресета «Аналитик Verme»: смешанный
 * batch, storage=normalized, unknown → readback → adopt_draft, личность, транспортные ошибки.
 *
 * Это статическая сверка инструкций: текст несёт правила контракта и не несёт отменённые
 * («блочные и табличные batches не смешивать»). Поведение модели она не доказывает — для этого
 * нужен отдельный probe по native-tools.md.
 * Запуск: node --test test/analyst-batch-contract.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const PACKAGE_URL = new URL('../', import.meta.url)
const PROMPT_URL = new URL('prompts/verme-analyst.md', PACKAGE_URL)
const SKILL_URL = new URL('analyst-skills/eva-docs-write/SKILL.md', PACKAGE_URL)
const REFERENCE_URL = new URL('analyst-skills/eva-docs-write/references/native-tools.md', PACKAGE_URL)

/** Прочитать файл; отсутствие — пустая строка, чтобы падало осмысленное утверждение, а не ENOENT. */
const read = async (url) => {
  try {
    return await readFile(url, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return ''
    throw error
  }
}

/** Абзацы одной строкой: элемент списка или абзац с его переносами; заголовки и таблицы пропускаются. */
const paragraphs = (markdown) => {
  const out = []
  let open = false
  for (const raw of markdown.replace(/\r/g, '').split('\n')) {
    const line = raw.trim()
    if (line === '' || /^(#{1,6}\s|---|\|)/.test(line)) {
      open = false
      continue
    }
    if (!open || /^(\d+\.\s|[-*]\s)/.test(line)) out.push(line)
    else out[out.length - 1] += ' ' + line
    open = true
  }
  return out
}

/** Предложения одной строкой: переносы строк не разрывают правило. */
const sentences = (markdown) => paragraphs(markdown).flatMap((row) => row.split(/(?<=[.!?])\s+/))

/** Первое предложение, содержащее все термины; undefined — правила в тексте нет. */
const sentenceWith = (text, ...terms) =>
  sentences(text).find((row) => terms.every((term) => row.includes(term)))

test('смешанный batch: блочные ops и table_insert_row идут в одном запросе', async () => {
  const skill = await read(SKILL_URL)
  const reference = await read(REFERENCE_URL)
  assert.match(skill, /1[–-]20/)
  assert.ok(sentenceWith(skill, '1–20', 'смешивать'),
    'скилл не разрешает смешивать блочные и табличные ops в одном batch')
  assert.ok(sentenceWith(reference, 'смешивать'),
    'reference не разрешает смешанный batch')
})

test('batch атомарен и применяется по порядку; после записи table_id и ревизия устаревают', async () => {
  const skill = await read(SKILL_URL)
  const reference = await read(REFERENCE_URL)
  assert.ok(sentenceWith(skill, 'порядку', 'атомар'),
    'скилл не связывает порядок применения и атомарность batch')
  assert.ok(sentenceWith(skill, 'ничего не записано'),
    'скилл не говорит, что неверный op отменяет весь batch')
  assert.ok(sentenceWith(skill, 'table_id', 'устарел'),
    'скилл не объявляет table_id и ревизию устаревшими после каждой записи')
  assert.ok(sentenceWith(reference, 'атомар'),
    'reference не описывает атомарность batch')
})

test('storage=normalized — подтверждённый успех, а не ошибка', async () => {
  const skill = await read(SKILL_URL)
  const reference = await read(REFERENCE_URL)
  assert.ok(sentenceWith(skill, 'confirmed', 'не изменилась'),
    'скилл не связывает подтверждённый commit с неизменной опубликованной версией')
  assert.ok(sentenceWith(skill, 'storage=exact', 'байт'),
    'скилл не описывает storage=exact')
  assert.ok(sentenceWith(skill, 'storage=normalized', 'не ошибка'),
    'скилл не называет storage=normalized нормой')
  assert.ok(sentenceWith(skill, 'storage=normalized', 'баз'),
    'скилл не объявляет сохранённый вариант базой после normalized')
  assert.ok(sentenceWith(reference, 'normalized', 'data-id'),
    'reference не объясняет, что именно меняет пересериализация')
  assert.ok(sentenceWith(reference, 'normalized', 'snapshot.revision'),
    'reference не связывает normalized с ревизией сохранённого raw HTML')
})

test('unknown: прочитать черновик, затем adopt_draft или согласование с пользователем', async () => {
  const skill = await read(SKILL_URL)
  const reference = await read(REFERENCE_URL)
  for (const term of ['storage_not_confirmed', 'stored_revision']) {
    assert.ok(skill.includes(term), 'в скилле нет «' + term + '»')
  }
  for (const term of ['storage_not_confirmed', 'stored_revision', 'difference']) {
    assert.ok(reference.includes(term), 'в reference нет «' + term + '»')
  }
  assert.ok(sentenceWith(skill, 'unknown', 'могла примениться', 'draft=true'),
    'скилл не требует читать черновик после unknown')
  assert.ok(sentenceWith(skill, 'adopt_draft=true', 'expected_revision', 'stored_revision'),
    'скилл не связывает продолжение после unknown с adopt_draft и stored_revision')
  assert.ok(sentenceWith(skill, 'нет или неверное', 'пользователем'),
    'скилл не ведёт к согласованию, когда изменения в черновике нет или оно неверное')
  assert.ok(sentenceWith(reference, 'stored_revision', 'difference'),
    'reference не описывает поля stored_revision и difference в исходе unknown')
  assert.ok(sentenceWith(reference, 'stored_revision', 'adopt_draft'),
    'reference не связывает продолжение после unknown с adopt_draft и stored_revision')
})

test('вслепую не повторять и не делать overwrite_draft повтором', async () => {
  const skill = await read(SKILL_URL)
  assert.ok(sentenceWith(skill, 'вслепую', 'overwrite_draft', 'повтор'),
    'скилл не запрещает использовать overwrite_draft как повтор')
  assert.doesNotMatch(skill, /перезапиши|повтори (запись|patch|batch)/i)
})

test('adopt_draft — база только после чтения черновика; overwrite_draft не изменился', async () => {
  const skill = await read(SKILL_URL)
  const reference = await read(REFERENCE_URL)
  assert.ok(sentenceWith(skill, 'adopt_draft=true', 'draft=true'),
    'скилл не связывает adopt_draft с прочитанным черновиком')
  assert.ok(sentenceWith(reference, 'adopt_draft', 'прочитал', 'базу'),
    'reference не передаёт смысл adopt_draft: «прочитал черновик и беру его за базу»')
  assert.ok(sentenceWith(reference, 'adopt_draft', 'draft_revision'),
    'reference не задаёт условие adopt_draft: expected_revision == draft_revision')
  assert.ok(sentenceWith(skill, 'overwrite_draft=true', 'опубликованного'),
    'скилл изменил смысл overwrite_draft: он должен стирать черновик и начинать от опубликованного')
})

test('личности нет (n/a (service)) — остановка и сообщение пользователю', async () => {
  const skill = await read(SKILL_URL)
  const reference = await read(REFERENCE_URL)
  assert.ok(sentenceWith(skill, 'identity_check', 'ok'),
    'скилл не связывает накопление с identity_check "ok"')
  assert.ok(sentenceWith(skill, 'n/a (service)', 'остановись', 'пользовател'),
    'скилл не требует останавливаться и сообщать пользователю при n/a (service)')
  assert.ok(sentenceWith(reference, 'n/a (service)', 'unreviewed'),
    'reference не объясняет, что без личности черновик становится unreviewed')
})

test('транспортная ошибка: без дополнения, дробления и перекодировки payload', async () => {
  const skill = await read(SKILL_URL)
  const reference = await read(REFERENCE_URL)
  assert.ok(sentenceWith(skill, 'дополн', 'дробл', 'перекодир', 'перечитай', 'потом решай'),
    'скилл не запрещает обходить транспортную ошибку и не требует сначала перечитать')
  assert.ok(sentenceWith(reference, '4096', 'дополняй', 'дроби', 'перекодируй'),
    'reference не фиксирует снятие лимита 4096 байт и запрет обхода')
  assert.ok(sentenceWith(reference, 'сначала перечитай'),
    'reference не требует читать назад перед решением при транспортной ошибке')
})

test('публикация одна, в конце и по явной просьбе: между правками не публикуем', async () => {
  const skill = await read(SKILL_URL)
  const prompt = await read(PROMPT_URL)
  assert.ok(sentenceWith(skill, 'publish_document', 'в конце'),
    'скилл не фиксирует публикацию один раз в конце')
  assert.ok(sentenceWith(skill, 'publish_document', 'явной просьбе'),
    'скилл отвязал публикацию от явной просьбы')
  assert.match(prompt, /явн[а-яё]+ просьб/i)
})

test('отменённые правила убраны: отдельные batches и публикация между правками', async () => {
  const files = [['скилл', await read(SKILL_URL)], ['reference', await read(REFERENCE_URL)], ['промпт', await read(PROMPT_URL)]]
  for (const [name, text] of files) {
    assert.ok(text.length > 0, name + ' отсутствует — проверять нечего')
    for (const row of sentences(text)) {
      assert.doesNotMatch(row, /не смешивай|однородн\w*\s+batch|последовательн\w*\s+batch|(раздельн|отдельн)\w*\s+batch/i,
        name + ': осталось правило раздельных/последовательных batches: ' + row)
      assert.doesNotMatch(row, /публику\w*\s+(после каждой|между|перед кажд)/i,
        name + ': осталась публикация между правками: ' + row)
    }
  }
})

test('метаданные сборки: баннер lib/client.js несёт имя и версию package.json', async () => {
  const manifest = JSON.parse(await read(new URL('package.json', PACKAGE_URL)))
  const client = await read(new URL('lib/client.js', PACKAGE_URL))
  assert.ok(client.startsWith('/* ' + manifest.name + ' ' + manifest.version + ' — сгенерировано scripts/build-client.mjs'),
    'баннер lib/client.js не совпадает с package.json: пересобери node scripts/build-client.mjs')
})
