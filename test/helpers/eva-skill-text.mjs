/**
 * Текст скилла и справочника как единицы для контракт-проверок пресета «Аналитик Verme».
 *
 * Единица — заголовок без решёток, пункт списка или абзац одной строкой либо строка таблицы.
 * Правило может стоять в любом из них, поэтому пропускать таблицы и заголовки нельзя:
 * «публикуй между правками» в ячейке таблицы — то же правило, что и в абзаце.
 * Имена проверяются целым словом: after_row не должен находиться внутри after_row_index.
 */

/** Тело без YAML-frontmatter. */
export const body = (markdown) => markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')

/** Строки-разделители таблицы: |---|---| */
const SEPARATOR = /^\|[\s:|-]+\|$/

/** Единицы текста в порядке следования. */
export const units = (markdown) => {
  const out = []
  let open = false
  for (const raw of body(markdown).replace(/\r/g, '').split('\n')) {
    const line = raw.trim()
    if (line === '' || line === '---' || SEPARATOR.test(line)) {
      open = false
      continue
    }
    const heading = line.match(/^#{1,6}\s+(.*)$/)
    if (heading) {
      out.push(heading[1].trim())
      open = false
    } else if (line.startsWith('|')) {
      out.push(line.slice(1, -1).trim())
      open = false
    } else if (!open || /^(\d+\.\s|[-*]\s)/.test(line)) {
      out.push(line)
      open = true
    } else {
      out[out.length - 1] += ' ' + line
    }
  }
  return out
}

/** Предложения одной строкой: переносы строк не разрывают правило. */
export const sentences = (markdown) => units(markdown).flatMap((row) => row.split(/(?<=[.!?])\s+/))

/** Имя целиком словом: с обеих сторон не буква, не цифра и не подчёркивание. */
export const word = (term) => {
  const escaped = term.replace(/[.^?*+()|[\]{}$\\]/g, '\\$&')
  return new RegExp('(?<![\\p{L}\\p{N}_])' + escaped + '(?![\\p{L}\\p{N}_])', 'u')
}

/** Имя тулзы, поле, параметр или значение — целиком словом; русская формулировка — подстрокой. */
const IDENTIFIER = /^[a-z0-9_]+(?:[=.:][a-z0-9_]+)*$/i

export const contains = (text, term) =>
  (IDENTIFIER.test(term) ? word(term).test(text) : text.includes(term))

/** Все предложения, содержащие каждый из терминов; пусто — правила в тексте нет. */
export const sentencesWith = (text, ...terms) =>
  sentences(text).filter((row) => terms.every((term) => contains(row, term)))

/** Первое предложение, содержащее все термины; undefined — правила в тексте нет. */
export const sentenceWith = (text, ...terms) => sentencesWith(text, ...terms)[0]

/** Отрицание в правиле: «не», «нельзя», «запрещ…» целиком словом; null — утверждение. */
export const negation = (sentence) =>
  sentence.match(/(?<![\p{L}\p{N}_])(не|нельзя|запрещ[а-яё]*)(?![\p{L}\p{N}_])/iu)?.[0] ?? null

/** Имена ops из первого столбца таблицы «Блочные ops»: ячейка может перечислять их через «/». */
export const tableOps = (markdown) => {
  const rows = units(markdown)
  const start = rows.findIndex((row) => /^op\s*\|/.test(row))
  const names = []
  for (const row of start < 0 ? [] : rows.slice(start + 1)) {
    if (!row.includes('|')) break
    names.push(...row.split('|')[0].split('/').map((name) => name.trim()).filter(Boolean))
  }
  return names
}
