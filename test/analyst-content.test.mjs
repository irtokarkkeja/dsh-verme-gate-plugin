/**
 * Контент и упаковка пресета «Аналитик Verme»: промпт, скилл eva-docs-write, ссылки.
 *
 * Зачем отдельный тест: пресет — это не код, а текст, который едет в прод. Ошибки в тексте
 * (имена тулзов эпохи LibreChat, устаревшие утверждения про макросы, копия документа вместо
 * patch, публикация без явной просьбы) не ловятся ни одним другим тестом пакета.
 * Запуск: node --test test/analyst-content.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { contains } from './helpers/eva-skill-text.mjs'

const PROMPT_URL = new URL('../prompts/verme-analyst.md', import.meta.url)
const SKILLS_URL = new URL('../analyst-skills/', import.meta.url)
const SKILL_URL = new URL('../analyst-skills/eva-docs-write/SKILL.md', import.meta.url)
const REFS_URL = new URL('../analyst-skills/eva-docs-write/references/', import.meta.url)

/** Прочитать файл; отсутствие — пустая строка, чтобы падало осмысленное утверждение, а не ENOENT. */
const read = async (url) => {
  try {
    return await readFile(url, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return ''
    throw error
  }
}

/** Список файлов каталога; отсутствие каталога — пустой список. */
const list = async (url) => {
  try {
    return (await readdir(url)).sort()
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

/** Тело SKILL.md без YAML-frontmatter. */
const body = (markdown) => markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')

/** Число слов: латиница, кириллица, дефисы; пунктуация и markdown-разметка не считаются. */
const words = (markdown) => (body(markdown).match(/[\p{L}\p{N}_-]+/gu) || []).length

test('промпт пресета существует и укладывается в бюджет размера', async () => {
  const prompt = await read(PROMPT_URL)
  assert.ok(prompt.length > 0, 'нет файла prompts/verme-analyst.md')
  const bytes = Buffer.byteLength(prompt, 'utf8')
  assert.ok(bytes >= 2000, 'промпт подозрительно короткий: ' + bytes + ' Б — роль и маршрутизация не описаны')
  // Бюджет поднят 6500 → 7000 (2026-11-11): промпт получил маршрут «история и PR → github
  // (только чтение)» и границу Redmine («статусы веду, задачи и комментарии — нет»), это рабочая
  // маршрутизация источников, а не вода. Канон Pipeline — 10.8 КБ, так что запас ещё есть.
  assert.ok(bytes <= 7000, 'промпт разросся: ' + bytes + ' Б (ориентир 3-7 КБ, канон Pipeline — 10.8 КБ)')
  assert.equal(/\{\{|\}\}/.test(prompt), false, 'в промпте остались плейсхолдеры вида {{...}}: дату даёт штатный плагин контекста')
})

test('промпт: роль аналитика, а не универсального ассистента и не разработчика', async () => {
  const prompt = await read(PROMPT_URL)
  assert.match(prompt, /Аналитик Verme/, 'в промпте нет имени персоны «Аналитик Verme»')
  assert.match(prompt, /требован/i, 'не описана работа с требованиями')
  assert.match(prompt, /бизнес-правил/i, 'не описаны бизнес-правила')
  assert.match(prompt, /документац/i, 'не описана документация как результат')
  assert.match(prompt, /код/i, 'нет указания, как использовать код как источник')
  assert.equal(/команду точек расширения|передай в разработку|разработчик\.?/i.test(prompt), false,
    'в промпте есть эскалация в разработку/ТР — роль анализа, реализацию она не обещает')
})

test('промпт: маршрутизация по источникам и разделение слоёв', async () => {
  const prompt = await read(PROMPT_URL)
  for (const [needle, why] of [
    ['EvaTeam', 'документация идёт из EvaTeam'],
    ['Redmine', 'задачи/статусы идут из PDM'],
    ['repo_read', 'чтение кода репозитория — отдельный источник'],
    ['семантическ', 'поиск по докам описан как семантический'],
    ['SELECT', 'SELECT по стенду назван допустимым доказательством'],
    ['стенд', 'runtime/стенд отделён от документации'],
  ]) {
    assert.ok(prompt.includes(needle), 'в промпте нет «' + needle + '»: ' + why)
  }
  assert.match(prompt, /документац[^\n]{0,80}задач[^\n]{0,80}код/i,
    'слои «документация / задачи / код» не разведены одной фразой')
})

test('промпт: нативные имена тулзов discovery-based, без LibreChat-схемы', async () => {
  const prompt = await read(PROMPT_URL)
  assert.match(prompt, /mcp__/, 'не названа схема имён mcp__<сервер>__<тул>')
  assert.match(prompt, /verme/i, 'нет указания на семейство серверов verme')
  assert.match(prompt, /(точные имена|имена тулзов|список инструментов)/i,
    'нет указания брать точные имена тулзов из сессии, а не додумывать')
  assert.equal(/_mcp_(evateam|redmine|wfm|sql|workspace|codesearch|github)/.test(prompt), false,
    'в промпте остались имена эпохи LibreChat (*_mcp_<server>)')
  assert.equal(/\bread_file\b/.test(prompt), false,
    'read_file — тулза LibreChat: в нативном DSH чтение файлов идёт тулзой read')
})

test('промпт: доказательства не выдумываются, публикация только по просьбе', async () => {
  const prompt = await read(PROMPT_URL)
  assert.match(prompt, /не выдумывай|не сочиняй/i, 'нет запрета на выдуманные факты/номера/ссылки')
  assert.match(prompt, /публикац/i, 'публикация не описана')
  assert.match(prompt, /явн[а-яё]+ просьб|только по просьбе/i,
    'публикация не привязана к явной просьбе пользователя')
  assert.equal(/вставк\w* вручную|для вставки/i.test(prompt), false,
    'промпт предлагает отдавать текст документа «для вставки вручную»')
  // HITL снят: гейт публикации — правило промпта, механики подтверждения в сессии больше нет.
  assert.match(prompt, /единственн[а-яё]+ (гейт|барьер)/i,
    'не зафиксировано, что единственный гейт публикации — правило промпта, а не механика сессии')
  assert.equal(/нативн\S* подтвержд\S*(?:\s+\S+){0,6}?\s+(?:сессии|всегда|обязательн)/i.test(prompt), false,
    'промпт снова обещает механическое подтверждение, которого в пресете нет')
  assert.match(prompt, /модел[а-яё]*[^\n]{0,60}(пользовател|сесси)/i,
    'не зафиксировано, что модель выбирает пользователь')
})

test('скилл eva-docs-write: валидный frontmatter и бюджет слов', async () => {
  const skill = await read(SKILL_URL)
  assert.ok(skill.length > 0, 'нет файла analyst-skills/eva-docs-write/SKILL.md')
  const frontmatter = skill.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  assert.ok(frontmatter, 'нет YAML-frontmatter')
  assert.ok(frontmatter[0].length <= 1024, 'frontmatter длиннее 1024 символов')
  assert.match(frontmatter[1], /^name:\s*eva-docs-write$/m, 'name должен быть eva-docs-write')
  assert.match(frontmatter[1], /^description:\s*Use when/m, 'description начинается с «Use when»')
  const count = words(skill)
  assert.ok(count > 120, 'скилл слишком куцый: ' + count + ' слов — не покрывает запись')
  assert.ok(count <= 680, 'скилл разросся: ' + count + ' слов (лимит ~650, детали — в references/)')
})

test('оформление проверяют отдельно от текста и результата публикации', async () => {
  const ref = await read(new URL('native-tools.md', REFS_URL))
  assert.ok((await read(SKILL_URL)).includes('structure_diff'))
  for (const term of ['structure_diff', 'publish.outcome', 'NBSP', '<br>', 'табуляц', 'выделен']) {
    assert.ok(ref.includes(term), 'нет правила: ' + term)
  }
})

test('копия без пересборки, полный исходник ячейки и адресные правки', async () => {
  const skill = await read(SKILL_URL)
  const ref = await read(new URL('native-tools.md', REFS_URL))
  const prompt = await read(PROMPT_URL)
  for (const doc of [skill, ref, prompt]) {
    assert.match(doc, /evateam_copy_document/)
    assert.match(doc, /не (?:собирай|пересобирай|воссоздавай) копию/i)
  }
  assert.match(skill, /нет инструмента[^.]*остановись/i)
  assert.match(ref, /request_id[^.]*не меняй/i)
  assert.match(ref, /по умолчанию все пары закрыты/i)
  assert.match(ref, /отказал[^.]*передай причину пользователю/i)
  assert.match(ref, /Успех копии[^.]*mode=draft.*commit\.outcome=confirmed/)
  assert.match(ref, /next_offset[^.]*offset_chars/)
  assert.match(ref, /view="cell"[^.]*table_id[^.]*row_index[^.]*cell_index/)
  assert.match(ref, /expected_revision[^.]*snapshot\.revision/)
  for (const op of ['replace_text', 'replace_cell_text', 'set_link', 'copy_block', 'move_block', 'duplicate_row', 'insert_html']) {
    assert.ok(ref.includes(op), 'нет адресной операции ' + op)
  }
})

test('скилл: та же семантика, что канон, но нативные имена и черновики', async () => {
  const skill = await read(SKILL_URL)
  for (const needle of ['evateam_patch_document', 'evateam_publish_document', 'evateam_create_document',
    'evateam_update_document', 'dry_run', 'overwrite_draft', 'draft=true', 'patches: null', 'PII', 'mcp__verme']) {
    assert.ok(contains(skill, needle), 'в скилле нет «' + needle + '»')
  }
  assert.match(skill, /(тот|тому) же `?code`?/i, 'не зафиксировано правило «правим тот же code, а не создаём копию»')
  assert.match(skill, /evateam_check_document/, 'read-only сверка с шаблоном не упомянута')
  assert.match(skill, /plantuml/i, 'поддержка ```plantuml не отражена')
  assert.equal(/Макросы[^\n]*тулами не правятся/i.test(skill), false,
    'устаревшее blanket-утверждение: fenced plantuml рендерится в карточку макроса (tools_write.py:496-518)')
  assert.match(skill, /references\/rest-api\.md/, 'REST-доки не вынесены в references/rest-api.md')
  assert.match(skill, /нативн[а-яё]+ подтвержд/i,
    'скилл не должен выдавать свой текст за гейт: подтверждение — нативное (политика ask)')
  assert.match(skill, /явн[а-яё]+ просьб[^\n]{0,80}(опубликуй|публикац)|только по прямой просьбе/i,
    'публикация не привязана к прямой просьбе')
})

test('скилл: правки только через черновик, без новых документов и без публикации вслепую', async () => {
  const skill = await read(SKILL_URL)
  assert.match(skill, /черновик/i, 'работа через черновик не описана')
  assert.match(skill, /не создавай|не создавать/i, 'нет запрета плодить новые документы')
  assert.match(skill, /(ноль|0)[^\n]{0,40}(совпаден|найден)|кандидат/i,
    'не описано поведение при промахе якоря (перечитать и взять точный блок)')
  assert.match(skill, /просьбы нет[^\n]{0,60}публикации нет|без явной просьбы не ставь/i,
    'нет fail-closed: без явной просьбы публикации нет')
})

test('references/: rest-api.md и нативная схема тулзов', async () => {
  const names = await list(REFS_URL)
  assert.deepEqual(names, ['native-tools.md', 'rest-api.md'], 'состав references/ разошёлся с контрактом')
  const rest = await read(new URL('rest-api.md', REFS_URL))
  const nativeTools = await read(new URL('native-tools.md', REFS_URL))
  assert.ok(rest.length > 0 && nativeTools.length > 0, 'файлы references/ пусты')
  assert.match(rest, /DOC-000307/, 'эталон REST-доки DOC-000307 не назван')
  assert.match(rest, /evateam_check_document/, 'read-only сверка с шаблоном не описана')
  assert.match(rest, /evateam_semantic_search/, 'шаблон семантического поиска не описан')
  assert.match(rest, /evateam_get_document/, 'чтение источника перед правкой не описано')
  assert.match(rest, /не выдумывай|только из выдачи|перечитай/i,
    'нет запрета сочинять содержимое REST-доки по памяти')
  assert.match(nativeTools, /mcp__verme/, 'нативная схема имён не зафиксирована')
  assert.match(nativeTools, /read/i, 'read-неймспейс не описан')
  assert.match(nativeTools, /(write|запис)/i, 'write-неймспейс не описан')
  const skill = await read(SKILL_URL)
  for (const name of ['rest-api.md', 'native-tools.md']) {
    assert.ok(skill.includes(name), 'скилл не ссылается на references/' + name)
  }
})

test('в упаковке пресета нет LibreChat-имён и секретов', async () => {
  const files = [await read(PROMPT_URL), await read(SKILL_URL),
    await read(new URL('rest-api.md', REFS_URL)), await read(new URL('native-tools.md', REFS_URL))]
  for (const [index, text] of files.entries()) {
    assert.ok(text.length > 0, 'файл #' + index + ' отсутствует — проверять нечего')
    assert.equal(/_mcp_(evateam|redmine|wfm|sql|workspace|codesearch|github)/.test(text), false,
      'файл #' + index + ': имя тулзы эпохи LibreChat')
    assert.equal(/sk-[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|EVATEAM_TOKEN/.test(text), false,
      'файл #' + index + ': похоже на секрет/токен')
    assert.equal(/[\w.+-]+@[\w-]+\.[\w.]{2,}/.test(text), false,
      'файл #' + index + ': личный email/аккаунт в промпте')
  }
})

test('скилл лежит там, куда смотрит customSkillDirs пресета', async () => {
  const dirs = await list(SKILLS_URL)
  assert.ok(dirs.includes('eva-docs-write'), 'нет каталога analyst-skills/eva-docs-write')
  const skillEntries = await list(new URL('eva-docs-write/', SKILLS_URL))
  assert.ok(skillEntries.includes('SKILL.md'), 'в каталоге скилла нет SKILL.md')
  assert.ok(skillEntries.includes('references'), 'в каталоге скилла нет references/')
})