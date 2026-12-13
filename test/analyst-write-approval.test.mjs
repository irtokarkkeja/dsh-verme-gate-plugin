/**
 * Поведенческие тесты политики подтверждения записывающих операций EvaTeam.
 *
 * Две части:
 * 1) чистая классификация вызова и слушатель на поддельном ctx — политика без SDK;
 * 2) НАСТОЯЩИЙ конвейер @deepseek-ai/dsh-tools: реальный Context, ToolRuntime, сессия,
 *    ApprovalService и локально зарегистрированные тулзы. Вторая часть доказывает, что
 *    решение политики реально управляет вызовом обработчика (fail-closed на never/
 *    отсутствующем/отклонённом/отменённом подтверждении, ровно один вызов при разрешении,
 *    изоляция по агенту). Если пакеты хоста не найдены — тесты честно пропускаются.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { resolveHostPackage } from '../lib/host-packages.js'
import { MAX_PUBLIC_NAME_LENGTH, publicToolName } from '../lib/preset-mcp-filter.js'
import * as policyPlugin from '../lib/analyst-write-approval.js'
import {
  apply,
  classifyEvateamWriteCall,
  EVATEAM_WRITE_OPERATIONS,
  EVATEAM_WRITE_SERVERS,
  inject,
  resolveEvateamWriteName,
} from '../lib/analyst-write-approval.js'

const WRITE_SERVER = 'verme_evateamwrite'
const COMPAT_SERVER = 'evateamwrite'
/** Публичное имя «сырой» операции на сервере записи. */
const raw = (operation, server = WRITE_SERVER) => publicToolName(server, operation)
/** Публичное имя прокси-формы: сервер шлюза подставляет <сервер>-<имя>. */
const proxied = (operation, server = WRITE_SERVER) => publicToolName(server, server + '-' + operation)

const PUBLISH = raw('evateam_publish_document')
const CREATE = raw('evateam_create_document')
const UPDATE = raw('evateam_update_document')
const PATCH = raw('evateam_patch_document')

/** Классифицировать имя с аргументами. */
const verdict = (name, args = {}) => classifyEvateamWriteCall(name, args)

test('publish: спрашивать при любом корректном вызове, в обеих формах имени и на обоих серверах', () => {
  const proxyOnMain = publicToolName(WRITE_SERVER, 'evateamwrite-evateam_publish_document')
  assert.equal(proxyOnMain, 'mcp__verme_evateamwrite__evateamwrite-evateam_publish_document')
  const names = [
    raw('evateam_publish_document'),
    proxyOnMain,
    proxied('evateam_publish_document'),
    raw('evateam_publish_document', COMPAT_SERVER),
    proxied('evateam_publish_document', COMPAT_SERVER),
  ]
  for (const name of names) {
    const decision = verdict(name, { code_or_id: 'DOC-1' })
    assert.equal(decision.action, 'ask', name)
    assert.equal(decision.operation, 'evateam_publish_document')
    assert.match(decision.reason, /publish/i)
    assert.equal(typeof decision.displayReason.en, 'string')
    assert.equal(typeof decision.displayReason.ru, 'string')
  }
})

test('create/update: publish=true — спрашивать, publish=false/нет — пропускать дальше', () => {
  for (const name of [CREATE, UPDATE]) {
    assert.equal(verdict(name, { publish: true }).action, 'ask', name)
    assert.equal(verdict(name, { publish: false }).action, 'pass', name)
    assert.equal(verdict(name, { name: 'x' }).action, 'pass', name)
  }
})

test('create/update: coerced/невалидный publish — deny, а не пропуск', () => {
  for (const name of [CREATE, UPDATE]) {
    for (const publish of ['true', 'false', 1, 0, 'yes', null, {}, [], undefined]) {
      const decision = verdict(name, { publish })
      assert.equal(decision.action, 'deny', name + ' publish=' + String(publish))
      assert.match(decision.reason, /invalid/i)
    }
  }
})

test('patch: null/[] patches — спрашивать (сброс черновика), непустой массив — пропускать', () => {
  for (const patches of [null, []]) {
    const decision = verdict(PATCH, { patches })
    assert.equal(decision.action, 'ask', String(patches))
    assert.match(decision.reason, /discard|draft/i)
  }
  assert.equal(verdict(PATCH, { patches: [{ op: 'replace' }] }).action, 'pass')
  assert.equal(verdict(PATCH, {}).action, 'pass')
})

test('patch: overwrite_draft=true — спрашивать; false/нет — пропускать', () => {
  assert.equal(verdict(PATCH, { patches: [{ op: 'x' }], overwrite_draft: true }).action, 'ask')
  assert.equal(verdict(PATCH, { patches: [{ op: 'x' }], overwrite_draft: false }).action, 'pass')
  assert.equal(verdict(PATCH, { patches: [{ op: 'x' }] }).action, 'pass')
})

test('patch: coerced/невалидный overwrite_draft или patches — deny', () => {
  for (const overwrite_draft of ['true', 1, 'yes', null, {}, []]) {
    const decision = verdict(PATCH, { patches: [{ op: 'x' }], overwrite_draft })
    assert.equal(decision.action, 'deny', String(overwrite_draft))
  }
  for (const patches of ['[]', {}, 0, false, 'x', 1, undefined]) {
    const decision = verdict(PATCH, { patches })
    assert.equal(decision.action, 'deny', String(patches))
  }
})

test('approved_by не является подтверждением: опасный вызов всё равно спрашивает', () => {
  assert.equal(verdict(PUBLISH, { code_or_id: 'DOC-1', approved_by: 'ivan' }).action, 'ask')
  assert.equal(verdict(PATCH, { patches: null, approved_by: 'ivan' }).action, 'ask')
  assert.equal(verdict(CREATE, { publish: false, approved_by: 'ivan' }).action, 'pass')
})

test('read-операции на write-неймспейсе и посторонние тулзы — пропускать без вопроса', () => {
  const passes = [
    raw('evateam_get_document'),
    raw('evateam_search_documents'),
    raw('evateam_semantic_search'),
    proxied('evateam_get_document'),
    publicToolName('sql', 'sql-execute_select'),
    'bash',
    'read',
    'run_code',
  ]
  for (const name of passes) assert.equal(verdict(name).action, 'pass', name)
})

test('чужие неймспейсы: распознаём по операции, а не по имени сервера (переименованный mount не дыра)', () => {
  // Регресс 0.5.3: раньше write-сервер, смонтированный под другим именем, проходил мимо политики.
  // Теперь известные write-операции EvaTeam перехватываются под ЛЮБЫМ неймспейсом — вопрос, не пропуск.
  // publish спрашивает всегда, patch — при сбросе черновика (patches: []).
  assert.equal(verdict(publicToolName('evateamwrite-copy', 'evateam_publish_document'), {}).action, 'ask')
  for (const name of [
    publicToolName('evateam', 'evateam_patch_document'),
    publicToolName('verme_evateamwrite2', 'evateam_patch_document'),
  ]) {
    assert.equal(verdict(name, { patches: [] }).action, 'ask', name)
  }

  // Неизвестная evateam_*-операция под чужим неймспейсом — deny, как и на каноническом.
  assert.equal(verdict(publicToolName('kb', 'evateam_delete_everything'), {}).action, 'deny')

  // Вне политики остаются: имена без неймспейса, чужие тулзы и известные read-операции.
  for (const name of ['evateam_publish_document', 'mcp__github__list_commits', publicToolName('kb', 'evateam_get_document')]) {
    assert.equal(verdict(name, { publish: true }).action, 'pass', name)
  }
})

test('неизвестная evateam_*-операция на write-неймспейсе — deny (ручное расширение конфига не обходит политику)', () => {
  for (const name of [raw('evateam_delete_everything'), proxied('evateam_delete_everything'), raw('evateam_publish_document') + '_extra']) {
    const decision = verdict(name, { patches: [] })
    assert.equal(decision.action, 'deny', name)
    assert.match(decision.reason, /unknown/i)
  }
})

test('хешированное имя неизвестной операции на write-неймспейсе — deny, а не пропуск', () => {
  const longOperation = 'evateam_' + 'x'.repeat(60)
  const name = publicToolName(WRITE_SERVER, WRITE_SERVER + '-' + longOperation)
  assert.ok(name.length <= MAX_PUBLIC_NAME_LENGTH)
  assert.notEqual(name, 'mcp__' + WRITE_SERVER + '__' + WRITE_SERVER + '-' + longOperation)
  assert.equal(verdict(name).action, 'deny')
})

test('невалидные аргументы (не объект) — deny для write-операций', () => {
  for (const args of [null, 'x', [], 1, true]) {
    assert.equal(verdict(PATCH, args).action, 'deny', String(args))
    assert.equal(verdict(CREATE, args).action, 'deny', String(args))
    assert.equal(verdict(PUBLISH, args).action, 'deny', String(args))
  }
})

test('resolveEvateamWriteName возвращает сервер и операцию, различает write/read/unknown', () => {
  assert.deepEqual(resolveEvateamWriteName(PUBLISH), {
    server: WRITE_SERVER,
    operation: 'evateam_publish_document',
    kind: 'write',
  })
  assert.deepEqual(resolveEvateamWriteName(proxied('evateam_patch_document', COMPAT_SERVER)), {
    server: COMPAT_SERVER,
    operation: 'evateam_patch_document',
    kind: 'write',
  })
  assert.equal(resolveEvateamWriteName(raw('evateam_get_document')).kind, 'read')
  assert.equal(resolveEvateamWriteName(raw('evateam_nope')).kind, 'unknown')
  assert.equal(resolveEvateamWriteName('bash'), undefined)
})

test('экспорт плагина: inject=[tools], apply регистрирует слушателя tools/pre-execute', () => {
  assert.deepEqual(inject, ['tools'])
  const listeners = []
  const ctx = { on: (event, listener) => { assert.equal(event, 'tools/pre-execute'); listeners.push(listener) } }
  apply(ctx)
  assert.equal(listeners.length, 1)
  assert.equal(typeof listeners[0], 'function')
})

test('слушатель: обычный patch вызывает next() ровно один раз и возвращает его решение', async () => {
  const [listener] = captureListeners()
  let nextCalls = 0
  const downstream = { kind: 'allow' }
  const decision = await listener({ name: PATCH, arguments: { patches: [{ op: 'x' }] }, signal: new AbortController().signal }, async () => {
    nextCalls += 1
    return downstream
  })
  assert.equal(nextCalls, 1)
  assert.equal(decision, downstream)
})

test('слушатель: ask только после allow ниже по цепочке; чужой deny/ask не ослабляется', async () => {
  const [listener] = captureListeners()
  const ask = await listener({ name: PUBLISH, arguments: { code_or_id: 'DOC-1' }, signal: new AbortController().signal }, async () => ({ kind: 'allow' }))
  assert.equal(ask.kind, 'ask')
  assert.equal(typeof ask.displayReason.ru, 'string')

  for (const downstream of [{ kind: 'deny', reason: 'другая политика' }, { kind: 'ask', reason: 'другой вопрос' }, { kind: 'cancel' }]) {
    const decision = await listener({ name: PUBLISH, arguments: {}, signal: new AbortController().signal }, async () => downstream)
    assert.equal(decision, downstream)
  }
})

test('слушатель: свой deny не ослабляется чужим ask/allow ниже по цепочке', async () => {
  const [listener] = captureListeners()
  for (const downstream of [{ kind: 'allow' }, { kind: 'ask', reason: 'другой вопрос' }]) {
    const decision = await listener({ name: raw('evateam_delete_everything'), arguments: {}, signal: new AbortController().signal }, async () => downstream)
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /unknown/i)
  }
  const other = { kind: 'deny', reason: 'другая политика' }
  const preserved = await listener({ name: raw('evateam_delete_everything'), arguments: {}, signal: new AbortController().signal }, async () => other)
  assert.equal(preserved, other)
})

test('слушатель: отмена сигнала до вопроса — cancel, а не ask', async () => {
  const [listener] = captureListeners()
  const controller = new AbortController()
  controller.abort(new Error('cancelled'))
  const decision = await listener({ name: PUBLISH, arguments: {}, signal: controller.signal }, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'cancel')
})

test('слушатель: решения не кешируются — два одинаковых publish дают два вопроса', async () => {
  const [listener] = captureListeners()
  let nextCalls = 0
  for (let index = 0; index < 2; index += 1) {
    const decision = await listener({ name: PUBLISH, arguments: { code_or_id: 'DOC-1' }, signal: new AbortController().signal }, async () => {
      nextCalls += 1
      return { kind: 'allow' }
    })
    assert.equal(decision.kind, 'ask')
  }
  assert.equal(nextCalls, 2)
})

test('copy: только черновик, publish не часть контракта', () => {
  for (const server of [WRITE_SERVER, COMPAT_SERVER]) {
    for (const name of [raw('evateam_copy_document', server), proxied('evateam_copy_document', server)]) {
      assert.equal(verdict(name, { source_code_or_id: 'DOC-1', request_id: 'copy-1' }).action, 'pass')
      assert.equal(verdict(name, { publish: true }).action, 'deny')
    }
  }
})

test('набор известных операций ограничен пятью write-тулзами', () => {
  assert.deepEqual(Object.keys(EVATEAM_WRITE_OPERATIONS).sort(), [
    'evateam_copy_document',
    'evateam_create_document',
    'evateam_patch_document',
    'evateam_publish_document',
    'evateam_update_document',
  ])
  assert.deepEqual([...EVATEAM_WRITE_SERVERS], ['verme_evateamwrite', 'evateamwrite'])
})

/** Собрать слушателя из apply() на поддельном ctx. */
function captureListeners() {
  const listeners = []
  apply({ on: (event, listener) => listeners.push(listener) })
  return listeners
}

// --- Настоящий конвейер SDK -------------------------------------------------

const sdk = await loadSdk()
const integrationTest = (name, fn) => {
  if (sdk.error === undefined) return test(name, fn)
  return test(name, { skip: 'пакеты хоста DSH не найдены: ' + sdk.error }, fn)
}

async function loadSdk() {
  try {
    const load = (spec) => import(resolveHostPackage(spec).entryUrl)
    const [cordis, scope, systemPrompt, session, approval, tools] = await Promise.all([
      load('@deepseek-ai/cordis'),
      load('@deepseek-ai/dsh-scope'),
      load('@deepseek-ai/dsh-system-prompt'),
      load('@deepseek-ai/dsh-session'),
      load('@deepseek-ai/dsh-user-approval'),
      load('@deepseek-ai/dsh-tools'),
    ])
    return { cordis, scope, systemPrompt, session, approval, tools }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Собрать настоящий стек DSH: Context + SystemPrompt + ToolRuntime + SessionStore + ApprovalService,
 * политика примонтирована в скоуп агента, фейковые тулзы пишут в общий счётчик вызовов.
 * @param {object} t - контекст node:test.
 * @param {object} [options] - сценарий.
 * @param {boolean} [options.approvalService] - монтировать ли ApprovalService.
 * @param {string} [options.policy] - стартовая политика подтверждений.
 * @param {(req: object) => Promise<string>|string} [options.answer] - ответчик (answerer).
 * @param {boolean} [options.withPolicy] - монтировать ли проверяемую политику в скоуп агента.
 * @returns {Promise<object>} стенд.
 */
async function createStack(t, { approvalService = true, policy = 'ask', answer = () => 'allowed-once', withPolicy = true } = {}) {
  const { Context } = sdk.cordis
  const { createScope } = sdk.scope
  const { SystemPrompt } = sdk.systemPrompt
  const { SessionStore } = sdk.session
  const { ApprovalService } = sdk.approval
  const { ToolRuntime, defineTool } = sdk.tools

  const root = new Context()
  await root.plugin(SystemPrompt)
  await root.plugin(ToolRuntime)
  await root.plugin(SessionStore)
  if (approvalService) await root.plugin(ApprovalService, { policy })
  const session = root.sessions.create()
  session.append('turn/start', { turn: 1 })
  // Реальная топология: пресет владеет своим скоупом, агенты — дочерние скоупы.
  // Политика живёт в скоупе пресета и через parent-цепочку видит только его агентов.
  const presetKey = { preset: 'verme-analyst' }
  const presetScope = createScope(root, presetKey)
  if (withPolicy) await presetScope.ctx.plugin(policyPlugin)
  const agent = { session }
  const scope = createScope(root, agent, { parent: presetKey })

  const calls = []
  const approvals = []
  if (approvalService) {
    root.on('approval/request', async (req) => {
      approvals.push({ toolName: req.toolName, reason: req.reason })
      return answer(req)
    })
  }

  const schema = {
    code_or_id: { type: 'string' },
    publish: { type: 'boolean' },
    patches: { type: 'json' },
    overwrite_draft: { type: 'boolean' },
    approved_by: { type: 'string' },
  }
  const toolNames = [
    PUBLISH,
    CREATE,
    UPDATE,
    PATCH,
    raw('evateam_get_document'),
    publicToolName('sql', 'sql-execute_select'),
  ]
  for (const name of toolNames) {
    root.tools.register(defineTool({
      name,
      description: name,
      parameters: schema,
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false },
        render: () => [{ type: 'text', text: 'ok' }],
      },
      execute: async (args) => {
        calls.push({ name, args })
        return { ok: true }
      },
    }))
  }

  let sequence = 0
  const run = (name, args, options = {}) => root.tools.execute({
    callId: 'call-' + (sequence += 1),
    name,
    arguments: args,
    agent: options.agent === undefined ? agent : options.agent,
    ...options.parent === undefined ? {} : { parent: options.parent },
    signal: options.signal === undefined ? new AbortController().signal : options.signal,
  })

  t.after(async () => {
    await scope.dispose()
    await presetScope.dispose()
    await root.fiber.dispose()
  })

  return { root, session, agent, scope: presetScope, agentScope: scope, calls, approvals, run, sdk }
}

integrationTest('SDK: publish без ApprovalService — отказ, обработчик не вызван', async (t) => {
  const stack = await createStack(t, { approvalService: false })
  const result = await stack.run(PUBLISH, { code_or_id: 'DOC-1' })
  assert.equal(result.isError, true)
  assert.equal(stack.calls.length, 0)
  assert.match(result.content[0].text, /publish|requires approval/i)
})

integrationTest('SDK: publish при rejected — отказ, обработчик не вызван', async (t) => {
  const stack = await createStack(t, { answer: () => 'rejected' })
  const result = await stack.run(PUBLISH, { code_or_id: 'DOC-1' })
  assert.equal(result.isError, true)
  assert.equal(stack.calls.length, 0)
  assert.match(result.content[0].text, /rejected/i)
  assert.equal(stack.approvals.length, 1)
})

integrationTest('SDK: publish при unavailable (answerer падает) — отказ, обработчик не вызван', async (t) => {
  const stack = await createStack(t, { answer: () => { throw new Error('нет канала') } })
  const result = await stack.run(PUBLISH, { code_or_id: 'DOC-1' })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /no approval channel/i)
  assert.equal(stack.calls.length, 0)
})

integrationTest('SDK: publish при cancelled — отказ, обработчик не вызван', async (t) => {
  const stack = await createStack(t, { answer: () => 'cancelled' })
  const result = await stack.run(PUBLISH, { code_or_id: 'DOC-1' })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /cancelled/i)
  assert.equal(stack.calls.length, 0)
})

integrationTest('SDK: отмена сигнала во время вопроса — ABORTED_BEFORE_DISPATCH, обработчик не вызван', async (t) => {
  const controller = new AbortController()
  const stack = await createStack(t, {
    answer: () => {
      controller.abort(new Error('user cancelled'))
      return 'allowed-once'
    },
  })
  const result = await stack.run(PUBLISH, { code_or_id: 'DOC-1' }, { signal: controller.signal })
  assert.equal(result.isError, true)
  assert.equal(result.error.info.code, 'ABORTED_BEFORE_DISPATCH')
  assert.equal(stack.calls.length, 0)
})

integrationTest('SDK: publish при allowed-once — ровно один вызов обработчика', async (t) => {
  const stack = await createStack(t, { answer: () => 'allowed-once' })
  const result = await stack.run(PUBLISH, { code_or_id: 'DOC-1' })
  assert.equal(result.isError, false)
  assert.deepEqual(result.value, { ok: true })
  assert.equal(stack.calls.length, 1)
  assert.equal(stack.calls[0].name, PUBLISH)
  assert.equal(stack.approvals.length, 1)
})

integrationTest('SDK: политика never — отказ без обращения к answerer, обработчик не вызван', async (t) => {
  const stack = await createStack(t, { policy: 'never', answer: () => 'allowed-once' })
  const result = await stack.run(PUBLISH, { code_or_id: 'DOC-1' })
  assert.equal(result.isError, true)
  assert.equal(stack.calls.length, 0)
  assert.equal(stack.approvals.length, 0)
})

integrationTest('SDK: create publish=false проходит без вопроса, publish=true спрашивает', async (t) => {
  const stack = await createStack(t, { answer: () => 'allowed-once' })
  const draft = await stack.run(CREATE, { name: 'x', publish: false })
  assert.equal(draft.isError, false)
  assert.equal(stack.calls.length, 1)
  assert.equal(stack.approvals.length, 0)

  const published = await stack.run(CREATE, { name: 'x', publish: true })
  assert.equal(published.isError, false)
  assert.equal(stack.calls.length, 2)
  assert.equal(stack.approvals.length, 1)
})

integrationTest('SDK: неизвестная evateam_*-операция — отказ даже при разрешающем ответчике, обработчик не вызван', async (t) => {
  const unknownName = raw('evateam_delete_everything')
  const stack = await createStack(t, { answer: () => 'allowed-once' })
  stack.root.tools.register(stack.sdk.tools.defineTool({
    name: unknownName,
    description: 'unknown write',
    parameters: {},
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false },
      render: () => [{ type: 'text', text: 'ok' }],
    },
    execute: async () => {
      stack.calls.push({ name: unknownName, args: {} })
      return { ok: true }
    },
  }))
  const result = await stack.run(unknownName, {})
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /unknown/i)
  assert.equal(stack.calls.length, 0)
  assert.equal(stack.approvals.length, 0)
})

integrationTest('SDK: coerced publish="true" — отказ, обработчик не вызван', async (t) => {
  const stack = await createStack(t, { answer: () => 'allowed-once' })
  const result = await stack.run(CREATE, { name: 'x', publish: 'true' })
  assert.equal(result.isError, true)
  assert.equal(stack.calls.length, 0)
  assert.equal(stack.approvals.length, 0)
})

integrationTest('SDK: patch с пустыми patches спрашивает; обычный patch проходит без вопроса', async (t) => {
  const stack = await createStack(t, { answer: () => 'allowed-once' })
  const discard = await stack.run(PATCH, { code_or_id: 'DOC-1', patches: [] })
  assert.equal(discard.isError, false)
  assert.equal(stack.calls.length, 1)
  assert.equal(stack.approvals.length, 1)

  const ordinary = await stack.run(PATCH, { code_or_id: 'DOC-1', patches: [{ op: 'x' }] })
  assert.equal(ordinary.isError, false)
  assert.equal(stack.calls.length, 2)
  assert.equal(stack.approvals.length, 1)
})

integrationTest('SDK: overwrite_draft=true спрашивает, отказ не пускает обработчик', async (t) => {
  const stack = await createStack(t, { answer: () => 'rejected' })
  const result = await stack.run(PATCH, { code_or_id: 'DOC-1', patches: [{ op: 'x' }], overwrite_draft: true })
  assert.equal(result.isError, true)
  assert.equal(stack.calls.length, 0)
  assert.equal(stack.approvals.length, 1)
  assert.match(stack.approvals[0].reason, /overwrite/i)
})

integrationTest('SDK: не-EvaTeam и read-вызовы проходят без вопроса', async (t) => {
  const stack = await createStack(t, { answer: () => 'rejected' })
  for (const [name, args] of [
    [publicToolName('sql', 'sql-execute_select'), { query: 'select 1' }],
    [raw('evateam_get_document'), { code_or_id: 'DOC-1' }],
  ]) {
    const result = await stack.run(name, args)
    assert.equal(result.isError, false, name)
  }
  assert.equal(stack.calls.length, 2)
  assert.equal(stack.approvals.length, 0)
})

integrationTest('SDK: изоляция — политика скоупа пресета не действует на агента вне пресета и снимается dispose', async (t) => {
  const { createScope } = sdk.scope
  const stack = await createStack(t, { answer: () => 'allowed-once' })
  const agentB = { session: stack.session }
  const scopeB = createScope(stack.root, agentB)
  t.after(async () => { await scopeB.dispose() })

  // Агент вне скоупа пресета: слушатель политики ему не адресован.
  const resultB = await stack.run(PUBLISH, { code_or_id: 'DOC-1' }, { agent: agentB })
  assert.equal(resultB.isError, false)
  assert.equal(stack.calls.length, 1)
  assert.equal(stack.approvals.length, 0)

  const resultA = await stack.run(PUBLISH, { code_or_id: 'DOC-1' })
  assert.equal(resultA.isError, false)
  assert.equal(stack.calls.length, 2)
  assert.equal(stack.approvals.length, 1)

  await stack.scope.dispose()
  const afterDisposeA = await stack.run(PUBLISH, { code_or_id: 'DOC-1' })
  assert.equal(afterDisposeA.isError, false)
  assert.equal(stack.calls.length, 3)
  assert.equal(stack.approvals.length, 1)
})

integrationTest('SDK: решения не кешируются — два publish дают два вопроса', async (t) => {
  const stack = await createStack(t, { answer: () => 'allowed-once' })
  for (let index = 0; index < 2; index += 1) {
    const result = await stack.run(PUBLISH, { code_or_id: 'DOC-1' })
    assert.equal(result.isError, false)
  }
  assert.equal(stack.calls.length, 2)
  assert.equal(stack.approvals.length, 2)
})

integrationTest('SDK: вложенный dispatch (parent-токен, контракт PTC) тоже проходит политику', async (t) => {
  const stack = await createStack(t, { answer: () => 'rejected' })
  const { defineTool } = stack.sdk.tools
  const compositeName = 'test-composite'
  stack.root.tools.register(defineTool({
    name: compositeName,
    description: 'composite',
    parameters: {},
    output: {
      schema: { type: 'object', properties: { innerIsError: { type: 'boolean' } }, additionalProperties: false },
      render: () => [{ type: 'text', text: 'composite' }],
    },
    execute: async (args, exec) => {
      const inner = await stack.root.tools.execute({
        callId: exec.callId + ':nested',
        name: PUBLISH,
        arguments: { code_or_id: 'DOC-1' },
        agent: exec.agent,
        parent: exec.token,
        signal: exec.signal,
      })
      return { innerIsError: inner.isError }
    },
  }))
  const result = await stack.run(compositeName, {})
  assert.equal(result.isError, false)
  assert.deepEqual(result.value, { innerIsError: true })
  assert.equal(stack.calls.filter((call) => call.name === PUBLISH).length, 0)
  assert.equal(stack.approvals.length, 1)
})
