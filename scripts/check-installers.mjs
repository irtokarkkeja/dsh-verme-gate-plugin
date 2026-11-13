/** Release gate: exercise every installer suite, with PowerShell available rather than skipped. */
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
const plugin = fileURLToPath(new URL('../', import.meta.url))
const pwsh = process.env.PWSH || 'pwsh'
const probe = spawnSync(pwsh, ['-NoProfile', '-Command', 'exit 0'], { encoding:'utf8', timeout:15000 })
if (probe.status !== 0) {
  console.error('Installer release gate requires PowerShell. Set PWSH to the pwsh executable; skipping Windows tests is not release verification.')
  process.exit(1)
}
const suites = readdirSync(new URL('../test/', import.meta.url)).filter(name => /^installer.*\.test\.mjs$/.test(name)).sort()
if (suites.length < 5) throw new Error('Installer release gate did not find the complete regression suite')
const result = spawnSync(process.execPath, ['--test', ...suites.map(name=>'test/'+name)], {
  cwd:plugin, env:{ ...process.env, PWSH:pwsh }, stdio:'inherit', timeout:600000,
})
if (result.error) console.error(result.error.message)
process.exit(result.status === 0 ? 0 : 1)
