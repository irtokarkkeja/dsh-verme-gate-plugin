#!/usr/bin/env node
/**
 * Пересобрать снимок allowlist'а MCP-тулзов пресета «Аналитик Verme».
 *
 * Источник — тот же экспорт LibreChat-агента, с которого живёт прод-Verme Pipeline
 * (`deploy/stack/mongo/agents/verme-pipeline.json`): его `tools` — пары `<тулз>_mcp_<сервер>`.
 * Pipeline — предок аналитика, поэтому берём его инвентарь как основу и сужаем политикой ниже.
 * Политика — не «что не нужно аналитику вообще», а «что вне его профиля»: запуск кода и свои
 * файлы исключены (у DSH для этого нативные тулзы), а чтение истории/операции стенда/ведение
 * статусов задач — его работа и разрешены (см. ниже).
 *
 * Политика (менять только вместе с промптом пресета); пересмотрена 2026-11-11 по факту
 * использования аналитика Екатерины (e.antonenko@verme.ru, 60 дней, 7435 вызовов; GAP-анализ
 * двумя агентами + сверка lead): пресет покрывал только 91.8% её реальной работы.
 *   - выкидываем серверы исполнения: workspace (у DSH свои файлы) и sandbox (запуск кода);
 *   - github ВОЗВРАЩЁН целиком: в шлюзе это read-only набор (20 тулз в снимке — пишущих нет),
 *     а аналитик сверяется с историей/PR — 161 вызов (list_commits 56, PR read 36...);
 *   - wfm ВОЗВРАЩЁН целиком (5 тулз): операции стенда — часть работы (11 вызовов);
 *   - coderunner ВОЗВРАЩЁН (find/get — поиск по прогонам, не запуск кода; 5 вызовов);
 *   - evateam_rpc РАЗРЕШЕН (83 вызова — рабочая ad-hoc механика KB, не escape-hatch по факту);
 *   - из codesearch оставляем навигацию/поиск, но не переиндексацию (`rebuild`, `update`);
 *   - redmine: update_issue РАЗРЕШЕН (74 вызова — обратная запись в задачи это рутина
 *     аналитика); add_note/create_issue/upload остаются вне (не использовались);
 *   - в evateamwrite добавляем `evateam_update_document`: в экспорте Pipeline его ещё нет,
 *     а в каноне write-инстанса он есть (полная замена текста);
 *   - redmine_issue_github_urls и ep_redmine_extension_settings добавлены по той же логике:
 *     read-only, в экспорте Pipeline отсутствуют, в реальной работе используются (6 и 3).
 *
 * Запуск: node scripts/gen-preset-analyst-allowlist.mjs [--check]
 *   --check — не писать файл, а сравнить с текущим (код возврата 1 при расхождении).
 */
import { readFile, writeFile } from "node:fs/promises"

/** Экспорт агента-предка (аналитик вырос из Verme Pipeline). */
const SOURCE = new URL("../../../deploy/stack/mongo/agents/verme-pipeline.json", import.meta.url)
/** Куда пишем снимок пресета «Аналитик Verme». */
const TARGET = new URL("../lib/preset-analyst-allowlist.json", import.meta.url)
/** Служебный префикс LibreChat: серверные «поллеры», в DSH их нет. */
const SERVICE_PREFIX = "sys__server__sys"
/** Серверы вне профиля аналитика — целиком (2026-11-11: только исполнение кода и свои файлы). */
const EXCLUDED_SERVERS = new Set(["workspace", "sandbox"])
/** Точечные исключения: широкие или заведомо не-аналитические тулзы. */
const EXCLUDED_TOOLS = {
  codesearch: ["rebuild", "update"],
  redmine: ["redmine_add_note", "redmine_create_issue", "redmine_upload"],
}
/** Чем дополняем инвентарь Pipeline (канон write-инстанса и новые тулзы, которых в экспорте нет). */
const ADDED_TOOLS = {
  evateamwrite: ["evateam_update_document"],
  redmine: ["redmine_issue_github_urls", "ep_redmine_extension_settings"],
}

const agent = JSON.parse(await readFile(SOURCE, "utf8"))
const byServer = {}
for (const tool of agent.tools ?? []) {
  if (typeof tool !== "string" || tool.startsWith(SERVICE_PREFIX)) continue
  const cut = tool.lastIndexOf("_mcp_")
  if (cut <= 0) continue
  const server = tool.slice(cut + "_mcp".length + 1)
  if (server === "" || EXCLUDED_SERVERS.has(server)) continue
  const name = tool.slice(0, cut)
  if ((EXCLUDED_TOOLS[server] ?? []).includes(name)) continue
  ;(byServer[server] ??= []).push(name)
}
for (const [server, tools] of Object.entries(ADDED_TOOLS)) {
  if (byServer[server] === undefined) continue
  byServer[server].push(...tools)
}
const snapshot = {}
for (const server of Object.keys(byServer).sort()) snapshot[server] = [...new Set(byServer[server])].sort()

const text = JSON.stringify(snapshot, null, 1) + "\n"
const total = Object.values(snapshot).flat().length
const summary = Object.entries(snapshot).map(([server, list]) => "  " + server + ": " + list.length).join("\n")
if (process.argv.includes("--check")) {
  let current = ""
  try {
    current = await readFile(TARGET, "utf8")
  } catch {
    console.error("снимка нет: lib/preset-analyst-allowlist.json")
    process.exit(1)
  }
  if (current !== text) {
    console.error("снимок устарел: перегенерируйте node scripts/gen-preset-analyst-allowlist.mjs")
    process.exit(1)
  }
  console.log("снимок актуален: " + Object.keys(snapshot).length + " серверов, " + total + " тулзов")
} else {
  console.log("серверов: " + Object.keys(snapshot).length + ", тулзов: " + total)
  console.log(summary)
  await writeFile(TARGET, text)
  console.log("записано: lib/preset-analyst-allowlist.json")
}
