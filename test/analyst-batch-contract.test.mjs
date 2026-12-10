/**
 * Серверный контракт EvaTeam (плагин 0.5.15) в bundled-упаковке пресета «Аналитик Verme»: смешанный
 * batch, storage=normalized, unknown → readback → adopt_draft, rejected, конфликт после чужой правки,
 * созданный документ, личность, маркеры, транспортные ошибки.
 *
 * Это статическая сверка инструкций: текст несёт правила контракта и не несёт отменённое
 * («блочные и табличные batches не смешивать»). Поведение модели она не доказывает — для этого
 * нужен отдельный probe по native-tools.md.
 * Формулировки рискованных тем закреплены дословно в analyst-risky-wording.test.mjs.
 * Запуск: node --test test/analyst-batch-contract.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { sentenceWith, sentences } from './helpers/eva-skill-text.mjs'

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

/** Скилл и справочник: правило обязано стоять в обоих, если тест не говорит иное. */
const docs = async () => [['скилл', await read(SKILL_URL)], ['reference', await read(REFERENCE_URL)]]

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
    assert.ok(sentenceWith(skill, term), 'в скилле нет «' + term + '»')
  }
  for (const term of ['storage_not_confirmed', 'stored_revision', 'difference']) {
    assert.ok(sentenceWith(reference, term), 'в reference нет «' + term + '»')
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

test('rejected: хранилище отказало, документ не изменился — причина пользователю, без повтора', async () => {
  const skill = await read(SKILL_URL)
  const reference = await read(REFERENCE_URL)
  assert.ok(sentenceWith(skill, 'rejected', 'write_error', 'не повторяй'),
    'скилл не описывает rejected: документ не изменился, причина в write_error, повтора нет')
  assert.ok(sentenceWith(skill, 'rejected', 'не изменился'),
    'скилл не говорит, что после rejected документ не изменился')
  assert.ok(sentenceWith(reference, 'rejected', 'write_error'),
    'reference не называет write_error в исходе rejected')
  const described = sentenceWith(reference, 'rejected', 'не изменился')
  assert.ok(described, 'reference не говорит, что после rejected документ не изменился')
  assert.doesNotMatch(described, /adopt_draft|перечит/,
    'reference предлагает перечитать или принять черновик после rejected')
})

test('вслепую не повторять и не делать overwrite_draft повтором', async () => {
  const skill = await read(SKILL_URL)
  assert.ok(sentenceWith(skill, 'вслепую', 'overwrite_draft', 'повтор'),
    'скилл не запрещает использовать overwrite_draft как повтор')
  assert.doesNotMatch(skill, /перезапиши|повтори (запись|patch|batch)/i)
})

test('adopt_draft — база только после чтения черновика; overwrite_draft — только отбрасывание', async () => {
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
  for (const [name, text] of [['скилл', skill], ['reference', reference]]) {
    assert.ok(sentenceWith(text, 'evateam_update_document', 'заменяет', 'целиком'),
      name + ': update перестал быть полной заменой черновика')
  }
})

test('созданный документ: черновик правится напрямую, сброс отклонён', async () => {
  const skill = await read(SKILL_URL)
  const reference = await read(REFERENCE_URL)
  assert.ok(sentenceWith(skill, 'без публикации', 'text_draft', 'adopt_draft'),
    'скилл не говорит, что созданный документ правится по черновику без adopt_draft')
  assert.ok(sentenceWith(skill, 'patches', 'отклонён', 'очистил бы'),
    'скилл не говорит, что сброс пустыми patches созданного документа отклонён')
  assert.ok(sentenceWith(reference, 'без опубликованного текста', 'text_draft', 'adopt_draft'),
    'reference не описывает документ без опубликованного текста: base: text_draft без adopt_draft')
  assert.ok(sentenceWith(reference, 'с личностью и без'),
    'reference не говорит, что правка созданного документа идёт с личностью и без неё')
  assert.ok(sentenceWith(reference, 'overwrite_draft', 'не отбрасывает'),
    'reference не говорит, что overwrite_draft не отбрасывает черновик созданного документа')
})

test('конфликт после чужой правки: draft_changed_since / published_changed_since — сверить и повторить потерянное', async () => {
  const skill = await read(SKILL_URL)
  const reference = await read(REFERENCE_URL)
  assert.ok(sentenceWith(skill, 'draft_changed_since', 'published_changed_since', 'adopt_draft', 'patch_summary'),
    'скилл не требует сверять прежние правки с patch_summary до adopt_draft')
  assert.ok(sentenceWith(skill, 'потерянное', 'повтори'),
    'скилл не говорит повторить потерянное')
  assert.ok(sentenceWith(skill, 'сверь прежние правки', 'patch_summary'),
    'скилл не требует сверить прежние правки с patch_summary')
  assert.ok(sentenceWith(reference, 'сверь прежние правки', 'patch_summary'),
    'reference не требует сверить прежние правки с patch_summary')
  assert.ok(sentenceWith(reference, 'draft_changed_since', 'после нашего'),
    'reference не объясняет draft_changed_since: черновик менялся после нашего подтверждения')
  assert.ok(sentenceWith(reference, 'published_changed_since', 'после нашего'),
    'reference не объясняет published_changed_since: опубликованный текст менялся после нашего подтверждения')
  assert.ok(sentenceWith(reference, 'adopt_draft', 'patch_summary'),
    'reference не связывает сверку с patch_summary и adopt_draft')
})

test('evateam_update_document заменяет черновик целиком: только полная перезапись', async () => {
  const skill = await read(SKILL_URL)
  const reference = await read(REFERENCE_URL)
  assert.ok(sentenceWith(skill, 'evateam_update_document', 'replaced_draft'),
    'скилл не связывает evateam_update_document с replaced_draft')
  assert.ok(sentenceWith(skill, 'evateam_update_document', 'целиком'),
    'скилл не говорит, что update заменяет черновик целиком')
  assert.ok(sentenceWith(reference, 'replaced_draft', 'снято'),
    'reference не объясняет replaced_draft: сколько блоков прежнего черновика снято')
  assert.ok(sentenceWith(reference, 'Накопленные правки', 'evateam_patch_document'),
    'reference не разводит накопленные правки и полную перезапись')
})

test('личность: накопление работает при ok и unverified; none, unresolved, gateway placeholder выключают его — один раз и по адресу', async () => {
  const skill = await read(SKILL_URL)
  const reference = await read(REFERENCE_URL)
  assert.ok(sentenceWith(skill, 'identity_check', 'ok', 'unverified', 'работает'),
    'скилл не говорит, что накопление работает при ok и unverified')
  for (const [name, text] of [['скилл', skill], ['reference', reference]]) {
    assert.ok(sentenceWith(text, 'none', 'e-mail', 'администратор ключа'),
      name + ': none не объяснён — у ключа шлюза нет e-mail владельца, адресат — администратор ключа')
    assert.ok(sentenceWith(text, 'unresolved', 'не сопоставлен', 'справочник'),
      name + ': unresolved не объяснён — адрес не сопоставлен с персоной Евы, дело в справочнике')
    assert.ok(sentenceWith(text, 'gateway placeholder', 'не загружена', 'администратор шлюза'),
      name + ': gateway placeholder не объяснён — поправка шлюза не загружена, адресат — администратор шлюза')
  }
  assert.ok(sentenceWith(skill, 'накопление выключено', 'пользователю', 'один раз', 'остановись', 'не зацикливайся'),
    'скилл не требует сказать пользователю один раз, кому обращаться, и остановиться')
  assert.ok(sentenceWith(reference, 'unverified', 'работают'),
    'reference не говорит, что при unverified запись и накопление работают')
  assert.ok(sentenceWith(reference, 'один раз', 'остановись', 'не зацикливайся'),
    'reference не требует сказать пользователю один раз и остановиться')
  assert.ok(sentenceWith(reference, 'Выключенном накоплении', 'опубликованного текста') === undefined
    ? sentenceWith(reference, 'выключенном накоплении', 'опубликованного текста') : true,
    'reference не говорит, что при выключенном накоплении запись идёт от опубликованного текста')
})

test('маркеры [ai-patch] — норма, не удалять; marker_comment с началом off: — маркера нет', async () => {
  const skill = await read(SKILL_URL)
  const reference = await read(REFERENCE_URL)
  assert.ok(sentenceWith(skill, 'ai-patch', 'не удаля'),
    'скилл не говорит, что служебные комментарии [ai-patch] — норма и их не удаляют')
  assert.ok(sentenceWith(skill, 'marker_comment', 'off:'),
    'скилл не объясняет marker_comment с началом off:')
  assert.ok(sentenceWith(reference, 'ai-patch', 'не удаля'),
    'reference не говорит, что маркеры [ai-patch] не удаляют')
  assert.ok(sentenceWith(reference, 'marker_comment', 'off:'),
    'reference не объясняет marker_comment с началом off:')
})

test('непубликовавшийся документ: сброс отклонён в dry_run и в записи, целиком — update с overwrite и ревизией черновика', async () => {
  const skill = await read(SKILL_URL)
  const reference = await read(REFERENCE_URL)
  assert.ok(sentenceWith(skill, 'evateam_update_document', 'overwrite_draft=true', 'ревизией черновика'),
    'скилл не говорит, как заменить непубликовавшийся документ целиком')
  assert.ok(sentenceWith(reference, 'commit.outcome=conflict', 'сброс черновика очистил бы его'),
    'reference не приводит отказ сброса: conflict и ошибка «сброс черновика очистил бы его»')
  assert.ok(sentenceWith(reference, 'одинаков в dry_run и в записи'),
    'reference не говорит, что отказ сброса одинаков в dry_run и в записи')
  assert.ok(sentenceWith(reference, 'evateam_update_document', 'overwrite_draft=true', 'ревизией заменяемого черновика'),
    'reference не говорит, что update непубликовавшегося документа требует overwrite_draft и ревизию черновика')
  assert.ok(sentenceWith(reference, 'Пустой абзац', 'не публиковался'),
    'reference не говорит, что пустой абзац в опубликованном тексте считается «не публиковался»')
})

test('подтверждённая правка с warning и draft_changed_since: сверить с patch_summary прошлого ответа и повторить потерянное', async () => {
  const skill = await read(SKILL_URL)
  const reference = await read(REFERENCE_URL)
  assert.ok(sentenceWith(skill, 'draft_changed_since', 'warning'),
    'скилл не говорит, что draft_changed_since приходит и с warning в подтверждённом ответе')
  for (const [name, text] of [['скилл', skill], ['reference', reference]]) {
    assert.ok(sentenceWith(text, 'patch_summary', 'прошлого ответа'),
      name + ': с patch_summary прошлого ответа на правку не сверяют')
  }
  assert.ok(sentenceWith(reference, 'warning', 'draft_changed_since', 'confirmed_draft_revision', 'current_draft_revision'),
    'reference не описывает warning и draft_changed_since подтверждённой правки')
  assert.ok(sentenceWith(reference, 'несмотренный черновик', 'прочитанная версия устарела', 'patch_summary'),
    'reference не говорит, что конфликты несут patch_summary')
  assert.ok(sentenceWith(reference, 'evateam_get_document', 'patch_summary', 'не возвращает'),
    'reference не говорит, что evateam_get_document не возвращает patch_summary')
})

test('marker_comment: ok, unverified, failed (продолжить с adopt_draft), off', async () => {
  const reference = await read(REFERENCE_URL)
  const row = sentenceWith(reference, 'marker_comment', 'ok')
  assert.ok(row, 'reference не описывает значения marker_comment')
  for (const part of ['unverified: marker persistence not acknowledged', 'failed: marker not confirmed',
    'adopt_draft=true', 'off:']) {
    assert.ok(sentenceWith(reference, 'marker_comment', part), 'в описании marker_comment нет «' + part + '»')
  }
  assert.ok(sentenceWith(reference, 'дважды', 'секунду'), 'reference не говорит, что rejected сервер подтверждает вторым взглядом')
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
  assert.ok(sentenceWith(skill, 'evateam_publish_document', 'один раз в конце'),
    'скилл не фиксирует публикацию один раз в конце')
  assert.ok(sentenceWith(skill, 'evateam_publish_document', 'явной просьбе'),
    'скилл отвязал публикацию от явной просьбы')
  assert.match(prompt, /явн[а-яё]+ просьб/i)
})

test('отменённое правило 0.5.13 убрано: раздельные batches для блочных и табличных ops; публикации между правками не было и там', async () => {
  // 0.5.13 требовал «блочные и табличные batches выполняй последовательно, не смешивай» и разрешал
  // публикацию только по явной просьбе. Публикацию между правками скилл не учил ни в одной версии.
  const files = [['скилл', await read(SKILL_URL)], ['reference', await read(REFERENCE_URL)], ['промпт', await read(PROMPT_URL)]]
  for (const [name, text] of files) {
    assert.ok(text.length > 0, name + ' отсутствует — проверять нечего')
    for (const row of sentences(text)) {
      assert.doesNotMatch(row, /не смешивай|однородн\w*\s+batch|последовательн\w*\s+batch|(раздельн|отдельн)\w*\s+batch/i,
        name + ': осталось правило раздельных/последовательных batches: ' + row)
      assert.doesNotMatch(row, /(публику|публикац)[а-яё]*\s+(после каждой|между|перед кажд)/i,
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
