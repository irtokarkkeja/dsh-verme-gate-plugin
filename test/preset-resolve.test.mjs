/**
 * Поведенческие тесты разрешения пресета сессии.
 *
 * Главный случай — ревью-находка B1: бросок проекции раньше читался как «пресета нет», и гейт
 * молча понижал слой запретов у сессии пресета (57 → 12) без следа в gateErrors. Теперь такой ответ
 * помечен как неуверенный, и гейт слой не трогает.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { resolvePreset } from '../lib/preset-resolve.js'

test('проекция отвечает — берём её и доверяем ответу', () => {
  const resolved = resolvePreset({ project: () => 'wfm-setup', sessionId: 's1' })
  assert.deepEqual(resolved, { preset: 'wfm-setup', confident: true })
})

test('проекция бросила, но карта выбора помнит пресет — пресет известен', () => {
  const chosen = new Map([['s1', 'wfm-setup']])
  const resolved = resolvePreset({
    project: () => {
      throw new Error('session projection cannot advance across missing seq')
    },
    sessionId: 's1',
    chosen,
  })
  assert.deepEqual(resolved, { preset: 'wfm-setup', confident: true })
})

test('проекция бросила и запасных источников нет — НЕ уверены (слой не понижаем)', () => {
  const resolved = resolvePreset({
    project: () => {
      throw new Error('missing seq')
    },
    sessionId: 's1',
    chosen: new Map(),
    header: () => undefined,
  })
  assert.equal(resolved.confident, false)
  assert.equal(resolved.preset, '')
})

test('проекция бросила, карта пуста, заголовок знает пресет — это подсказка без уверенности', () => {
  // Раньше здесь ожидалось confident: true, и тест закреплял fail-open: заголовок фиксирует пресет
  // НА МОМЕНТ СОЗДАНИЯ, а сменить его можно позже (карта выбора живёт в процессе и после рестарта
  // пуста). Поверив заголовку, гейт после рестарта считал сессию пресета обычной и снимал запреты.
  const resolved = resolvePreset({
    project: () => {
      throw new Error('missing seq')
    },
    sessionId: 's1',
    header: () => 'wfm-setup',
  })
  assert.deepEqual(resolved, { preset: 'wfm-setup', confident: false })
})

test('карта выбора актуальнее заголовка', () => {
  const resolved = resolvePreset({
    project: () => {
      throw new Error('missing seq')
    },
    sessionId: 's1',
    chosen: new Map([['s1', 'wfm-setup']]),
    header: () => 'standard',
  })
  assert.deepEqual(resolved, { preset: 'wfm-setup', confident: true })
})

test('проекция молчит и заголовок пуст — обычная сессия, ответ уверенный', () => {
  const resolved = resolvePreset({ project: () => '', sessionId: 's1', chosen: new Map(), header: () => '' })
  assert.deepEqual(resolved, { preset: '', confident: true })
})

test('бросок чтения заголовка — тоже неуверенность, а не «пресета нет»', () => {
  const resolved = resolvePreset({
    project: () => '',
    sessionId: 's1',
    header: () => {
      throw new Error('header unavailable')
    },
  })
  assert.deepEqual(resolved, { preset: '', confident: false })
})