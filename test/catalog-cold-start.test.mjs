import { test } from 'node:test'
import assert from 'node:assert/strict'
import { closure } from './helpers/closure.mjs'

// Холодный старт: discovery падает (VPN/шлюз ещё не поднялись) и каталог остаётся неизвестным.
// Клиент DSH кеширует каталог моделей и перечитывает его только по событиям хоста, поэтому без
// самолечения селектор остаётся пустым, пока человек не нажмёт «Обновить» или не откроет настройки.

function setup({ known = false, activeToken = 'token-a', modelRefreshMs = 300000, applyPending = 0 } = {}) {
  const calls = { refresh: [], delays: [], emitted: 0, disposers: [], cleared: [] }
  const state = { applyPending, activeToken }
  const modelState = { known }
  let tick = null
  const deps = {
    cfg: { modelRefreshMs },
    modelSyncEnabled: true,
    state,
    modelState,
    journal: () => {},
    messageOf: String,
    refreshModelCatalog: async (reason) => { calls.refresh.push(reason) },
    setTimeout: (fn, ms) => {
      calls.delays.push(ms)
      tick = fn
      return calls.delays.length - 1
    },
    clearTimeout: (id) => calls.cleared.push(id),
    ctx: {
      emit: () => ++calls.emitted,
      effect: (factory) => { calls.disposers.push(factory) },
    },
  }
  return {
    calls,
    state,
    modelState,
    start: () => closure('startModelRefresh', deps)(),
    tick: () => tick(),
  }
}

test('unknown catalog schedules a short tick instead of waiting the full period', () => {
  const s = setup()
  s.start()
  assert.deepEqual(s.calls.delays, [15000])
})

test('tick with unknown catalog reloads it and keeps a short cadence until it is known', async () => {
  const s = setup()
  s.start()
  await s.tick()
  assert.deepEqual(s.calls.refresh, ['auto-bootstrap'])
  assert.deepEqual(s.calls.delays, [15000, 15000])
  s.modelState.known = true
  await s.tick()
  assert.deepEqual(s.calls.refresh, ['auto-bootstrap', 'auto-refresh'])
  assert.deepEqual(s.calls.delays, [15000, 15000, 300000])
})

test('known catalog keeps the configured period and refreshes on the light path', () => {
  const s = setup({ known: true })
  s.start()
  assert.deepEqual(s.calls.delays, [300000])
})

test('idle states never call the network refresh', async () => {
  for (const options of [{ activeToken: '' }, { applyPending: 1 }]) {
    const s = setup(options)
    s.start()
    await s.tick()
    assert.deepEqual(s.calls.refresh, [])
  }
})

test('period is never shorter than the configured minimum', () => {
  const s = setup({ known: true, modelRefreshMs: 1000 })
  s.start()
  assert.deepEqual(s.calls.delays, [30000])
})

test('late-client announcement emits the host event three times and is disposed', () => {
  const calls = { delays: [], emitted: 0, disposers: [], cleared: [] }
  const announce = closure('announceCatalogToLateClients', {
    state: { applyPending: 0 },
    journal: () => {},
    log: () => {},
    messageOf: String,
    setTimeout: (fn, ms) => {
      calls.delays.push({ fn, ms })
      return calls.delays.length - 1
    },
    clearTimeout: (id) => calls.cleared.push(id),
    ctx: {
      emit: () => ++calls.emitted,
      effect: (factory) => { calls.disposers.push(factory) },
    },
  })
  announce()
  assert.deepEqual(calls.delays.map((entry) => entry.ms), [1500, 5000, 15000])
  for (const entry of calls.delays) entry.fn()
  assert.equal(calls.emitted, 3)
  assert.equal(calls.disposers.length, 1)
  const dispose = calls.disposers[0]()
  dispose()
  assert.deepEqual(calls.cleared, [0, 1, 2])
})

test('late-client announcement stays silent while another apply is running', () => {
  const calls = { delays: [], emitted: 0, disposers: [] }
  const announce = closure('announceCatalogToLateClients', {
    state: { applyPending: 2 },
    journal: () => {},
    log: () => {},
    messageOf: String,
    setTimeout: (fn, ms) => { calls.delays.push({ fn, ms }); return calls.delays.length },
    clearTimeout: () => {},
    ctx: { emit: () => ++calls.emitted, effect: (factory) => { calls.disposers.push(factory) } },
  })
  announce()
  for (const entry of calls.delays) entry.fn()
  assert.equal(calls.emitted, 0)
})
