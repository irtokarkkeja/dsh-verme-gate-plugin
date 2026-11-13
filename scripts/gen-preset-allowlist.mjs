#!/usr/bin/env node
/**
 * Пересобрать снимок allowlist'а MCP-тулзов пресета из LibreChat-агента.
 *
 * Источник — экспорт агента (`deploy/stack/mongo/agents/ассистент-настройки-wfm.json`):
 * его `tools` — пары `<тулз>_mcp_<сервер>`. Девять `sys__server__sys_mcp_*` пропускаем: это
 * служебные «поллеры» LibreChat, аналога в DSH нет.
 *
 * Запуск: node scripts/gen-preset-allowlist.mjs [--dry]
 */
import { readFile, writeFile } from "node:fs/promises"

/** Путь к экспорту LibreChat-агента относительно корня пакета. */
const SOURCE = new URL("../../../deploy/stack/mongo/agents/ассистент-настройки-wfm.json", import.meta.url)
/** Куда пишем снимок. */
const TARGET = new URL("../lib/preset-mcp-allowlist.json", import.meta.url)
/** Служебный префикс LibreChat: серверные «поллеры», у нас их нет. */
const SERVICE_PREFIX = "sys__server__sys_mcp_"

const agent = JSON.parse(await readFile(SOURCE, "utf8"))
const byServer = {}
for (const tool of agent.tools ?? []) {
  if (typeof tool !== "string" || tool.startsWith(SERVICE_PREFIX)) continue
  const cut = tool.lastIndexOf("_mcp_")
  if (cut <= 0) continue
  const server = tool.slice(cut + "_mcp_".length)
  if (server === "") continue
  ;(byServer[server] ??= []).push(tool.slice(0, cut))
}
const snapshot = {}
for (const server of Object.keys(byServer).sort()) snapshot[server] = byServer[server].sort()

const total = Object.values(snapshot).flat().length
console.log("серверов: " + Object.keys(snapshot).length + ", тулзов: " + total)
console.log(Object.entries(snapshot).map(([server, list]) => "  " + server + ": " + list.length).join("\n"))
if (process.argv.includes("--dry")) {
  console.log("dry-run: файл не тронут")
} else {
  await writeFile(TARGET, JSON.stringify(snapshot, null, 1) + "\n")
  console.log("записано: lib/preset-mcp-allowlist.json")
}
