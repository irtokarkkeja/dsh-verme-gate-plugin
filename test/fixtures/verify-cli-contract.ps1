param([string]$Source, [string]$Work)
$ErrorActionPreference = 'Stop'
$tokens=$null; $errors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile($Source,[ref]$tokens,[ref]$errors)
foreach($name in @('Assert-ActivationState','Verify-Activation')) {
    $fn=$ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true)
    if(-not $fn) { throw "missing production helper: $name" }
    Invoke-Expression $fn.Extent.Text
}
$Logs=$Work; $HomeDir=Join-Path $Work 'home'; $NodeExe='node-fixture'; $DshBin='dsh-fixture'; $Profile='qa-profile'
function Note($message) { Write-Host $message }
function Start-OwnedProcess($file,[string[]]$argv,$log) {
    # These assertions mirror real 0.2.1-rc.2 CLI parsing verified by Lead.
    if($argv -contains 'web' -and $argv -contains '--profile') { throw 'pinned DSH rejects web --profile: select a profile only once; use --profile NAME without the web alias' }
    if(($argv[0] -cne $DshBin) -or ($argv[1] -cne '--profile') -or ($argv[2] -cne $Profile)) { throw ('wrong canonical profile argv: '+($argv -join ' ')) }
    Set-Content -LiteralPath $log -Value 'http://127.0.0.1:1234/?token=fixture-token'
    return [pscustomobject]@{HasExited=$false}
}
$script:healthStatus = 200; $script:healthThrow = 0; $script:stateCalls = 0; $script:healthCalls = 0
function Invoke-WebRequest {
    param($Uri, [switch]$UseBasicParsing, $SessionVariable, $WebSession, $TimeoutSec)
    $url = [string]$Uri
    if($url -match '/verme-updater/api/health') {
        $script:healthCalls++
        if($script:healthThrow) {
            $failure = New-Object System.Exception ('fixture: health request failed with ' + $script:healthThrow)
            $failure | Add-Member -NotePropertyName Response -NotePropertyValue ([pscustomobject]@{StatusCode=$script:healthThrow})
            throw $failure
        }
        # The live check reads StatusCode, not only Content: the answer must be 200.
        return [pscustomobject]@{StatusCode=$script:healthStatus; Content='{"status":"ok"}'}
    }
    if($url -match '/verme-gate/api/state') {
        $script:stateCalls++
        return [pscustomobject]@{StatusCode=200; Content='{"phase":"ready","plugin":{"version":"0.4.4"},"dsh":{"ok":true}}'}
    }
    return [pscustomobject]@{StatusCode=200; Content='{}'}
}
$script:stopped=$false
function Stop-OwnedProcess($process) { $script:stopped=$true }
Verify-Activation '0.4.4'
if(-not $script:stopped) { throw 'verifier did not clean up its owned process' }
if($script:stateCalls -lt 1) { throw 'verifier never read /verme-gate/api/state' }
if($script:healthCalls -lt 1) { throw 'verifier never probed /verme-updater/api/health' }
# The updater route is mandatory: a non-200 answer must fail closed.
$script:healthStatus = 503
$rejected = $false; $message = ''
try { Verify-Activation '0.4.4' } catch { $rejected = $true; $message = $_.Exception.Message }
if(-not $rejected) { throw 'verifier accepted a non-200 updater health answer' }
if($message -notmatch 'апдейтер не отвечает' -or $message -notmatch 'HTTP 503') { throw ('unexpected non-200 diagnostic: ' + $message) }
# A failing request (real Invoke-WebRequest throws) must be reported with its HTTP status.
$script:healthStatus = 200; $script:healthThrow = 404
$rejected = $false; $message = ''
try { Verify-Activation '0.4.4' } catch { $rejected = $true; $message = $_.Exception.Message }
if(-not $rejected) { throw 'verifier accepted a failed updater health request' }
if($message -notmatch 'HTTP 404') { throw ('health failure diagnostic lost the HTTP status: ' + $message) }
