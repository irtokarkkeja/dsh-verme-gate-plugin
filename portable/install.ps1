# verme-gate installer v4 (Windows) — единственный способ установки: dsh plugin add.
#   .\install.ps1                        # приватный каталог по умолчанию (%LOCALAPPDATA%\verme-gate)
#   .\install.ps1 -Root "C:\verme gate"  # любой каталог, в т.ч. с пробелами
#   .\install.ps1 -DshHome existing         # поставить плагин в существующий дом DSH
#   .\install.ps1 -Check                  # только проверить инварианты, ничего не меняя
#   .\install.ps1 -Offline -Repair -Update -DryRun -Uninstall [-Purge] [-Yes]
[CmdletBinding()]
param(
    [string]$Root = $env:VERME_GATE_ROOT,
    [Alias("Home")][string]$DshHome = "isolated",
    [string]$Profile = "web",
    [string]$Base = $(if ($env:VERME_GATE_BASE) { $env:VERME_GATE_BASE } else { "https://ai-labs.verme.ru/dsh-verme-gate/dsh" }),
    [string]$MirrorBase = $env:VERME_GATE_MIRROR_BASE,
    [switch]$DryRun, [switch]$Offline, [switch]$Repair, [switch]$Update,
    [switch]$Uninstall, [switch]$Purge, [switch]$Yes, [switch]$Check
)
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Say($m)  { Write-Host $m }
function Step($m) { Write-Host ""; Write-Host "== $m" }
function Note($m) { Write-Host "   $m" }
function Warn($m) { Write-Host "!  $m" -ForegroundColor Yellow }
function Die($m)  { throw $m }

# Артефакты старой установки «оверлеем». Установка через патч профиля исключена (решение
# владельца, 2026-11-01): cordis.patch.yml правит только сам DSH. Оверлей — это insert-блок с
# id: verme-gate (или name: ...\plugins\verme-gate\index.js) либо каталог $DSH_HOME\plugins\verme-gate.
# Запись «- id: verme-gate» + «disabled: true» — штатный override DSH (плагин выключен в
# настройках), это НЕ оверлей: её трогать нельзя.
function Test-OverlayPatch([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    try { $text = Get-Content -LiteralPath $Path -Raw -ErrorAction Stop } catch { return $true }
    if (-not $text) { return $false }
    foreach ($b in [regex]::Split($text, "(?m)^(?=-)")) {
        if ($b -match "(?m)^\s*-\s*insert:") {
            if (($b -match "(?m)^\s*-?\s*id:\s*verme-gate\s*$") -or ($b -match "plugins[\\/]verme-gate[\\/]")) { return $true }
        }
    }
    return $false
}
# Параметр не может называться $Home: $HOME в PowerShell — read-only автоматическая переменная,
# и присваивание падает «Не удается перезаписать переменную Home» ровно при первом вызове функции
# (жалоба с Windows, 2026-11-03).
function Get-OverlayArtifacts([string]$HomePath) {
    $items = @()
    foreach ($p in @((Join-Path $HomePath ("profiles\" + $Profile + "\cordis.patch.yml")), (Join-Path $HomePath "cordis.patch.yml"))) {
        if (Test-Path -LiteralPath $p) { if (Test-OverlayPatch $p) { $items += ("patch:" + $p) } }
    }
    $d = Join-Path $HomePath "plugins\verme-gate"
    if (Test-Path -LiteralPath $d) { $items += ("dir:" + $d) }
    return ,$items
}
function Show-OverlayArtifacts($items) {
    foreach ($it in @($items)) {
        $k = ([string]$it).Split(":")[0]
        $v = ([string]$it).Substring($k.Length + 1)
        if ($k -eq "patch") { Warn ("оверлей: insert-блок verme-gate в патче " + $v) }
        elseif ($k -eq "dir") { Warn ("оверлей: каталог " + $v) }
    }
}
function Stop-Overlay([string]$Patch, [string]$Dir) {
    $ts = Get-Date -Format "yyyyMMdd-HHmmss"
    Warn "установка через патч исключена: cordis.patch.yml правит только DSH, установщик его не трогает"
    Warn "как снять вручную:"
    Warn "  1) остановите DSH"
    if ($Patch) { Warn ("  2) сделайте копию патча: " + $Patch + " -> " + $Patch + ".bak-" + $ts) }
    if ($Patch) { Warn "  3) удалите из патча блок «- insert:» с id: verme-gate (запись «- id: verme-gate» + disabled — штатный override, её не трогайте)" }
    if ($Dir) { Warn ("  4) удалите каталог " + $Dir) }
    Warn "  5) запустите установщик снова"
    Warn "после снятия подключите SSO заново: состояние оверлея лежит в storages\verme-gate.json, у бандла — storages\dsh-mcp-access.json"
    Die "остался оверлей — установка остановлена"
}

# No managed writes follow reparse points. Profile package links are snapshotted
# as links, never traversed. Only installer-created runtime current links are allowed.
function Test-Windows { return [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT }
function Assert-NoReparse([string]$Path) {
    $p = [IO.Path]::GetFullPath($Path)
    while ($p) {
        $it = Get-Item -LiteralPath $p -Force -EA SilentlyContinue
        if ($it -and ($it.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "unsafe reparse point: $p" }
        $parent = Split-Path $p -Parent
        if ($parent -eq $p) { break }; $p = $parent
    }
}
function Assert-PlainTree([string]$Path) {
    Assert-NoReparse $Path
    if (Test-Path -LiteralPath $Path -PathType Container) {
        foreach ($it in Get-ChildItem -LiteralPath $Path -Force) { Assert-PlainTree $it.FullName }
    }
}
function Get-SystemFullControlSids {
    # The installer root must stay private to the user, but Windows services (Defender, the
    # indexer) and administrators need built-in access: an owner-only DACL made libuv's
    # rename of the pnpm staging directory fail with EPERM on a colleague's machine
    # (2026-11-17). Everyone/Users stay out.
    return @(
        (New-Object Security.Principal.SecurityIdentifier('S-1-5-18')),
        (New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544'))
    )
}
function New-PrivateAcl {
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $sids = @([Security.Principal.WindowsIdentity]::GetCurrent().User) + (Get-SystemFullControlSids)
    foreach ($sid in $sids) {
        $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.AddAccessRule($rule)
    }
    return $acl
}
function Save-DirectoryAcl([string]$Path, $Acl) {
    if ($PSVersionTable.PSVersion.Major -le 5) { [IO.Directory]::SetAccessControl($Path, $Acl) }
    else { [IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]::new($Path), $Acl) }
}
function Read-DirectoryAcl([string]$Path) {
    # DACL only: reading every section would need SeSecurityPrivilege for the SACL and would let
    # Set-Acl write owner/audit back. AddAccessRule plus this persistence touches Access only.
    return [Security.AccessControl.DirectorySecurity]::new($Path, [Security.AccessControl.AccessControlSections]::Access)
}
function Test-AclGrantsFullControl($Acl, $Sid) {
    foreach ($rule in $Acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne 'Allow') { continue }
        if ($rule.IdentityReference.Value -ne $Sid.Value) { continue }
        if (($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -ne [Security.AccessControl.FileSystemRights]::FullControl) { continue }
        if (($rule.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ContainerInherit) -eq 0) { continue }
        if (($rule.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit) -eq 0) { continue }
        if ($rule.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None) { continue }
        return $true
    }
    return $false
}
function Add-FullControlGrants([string]$Path, $Sids) {
    # Additive only: keeps existing explicit entries and the protection flag, so a repair never
    # widens access to Users/Everyone and never resurrects inheritance from %LOCALAPPDATA%.
    # A failure aborts the install: continuing would reproduce the very EPERM this repairs.
    $acl = Read-DirectoryAcl $Path
    $protected = $acl.AreAccessRulesProtected
    $changed = $false
    foreach ($sid in $Sids) {
        if (Test-AclGrantsFullControl $acl $sid) { continue }
        $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.AddAccessRule($rule); $changed = $true
    }
    if (-not $changed) { return $false }
    Save-DirectoryAcl $Path $acl
    $after = Read-DirectoryAcl $Path
    foreach ($sid in $Sids) {
        if (-not (Test-AclGrantsFullControl $after $sid)) { throw ('ACL repair did not take effect: ' + $Path) }
    }
    if ($after.AreAccessRulesProtected -ne $protected) { throw ('ACL repair changed inheritance on ' + $Path) }
    return $true
}
function Repair-LegacyAcl([string]$Root) {
    # Roots created by installers before 0.5.7 carry an owner-only DACL. Adding the built-in
    # entries to the root propagates to the children that inherit from it; run/transaction
    # directories are created with inheritance switched off, so they are repaired one by one.
    if (-not (Test-Windows)) { return }
    $targets = @($Root)
    $tmp = Join-Path $Root 'tmp'
    if (Test-Path -LiteralPath $tmp) { foreach ($it in Get-ChildItem -LiteralPath $tmp -Directory -Force -Filter 'run-*') { $targets += $it.FullName } }
    foreach ($it in Get-ChildItem -LiteralPath $Root -Directory -Force -Filter 'transaction-*') { $targets += $it.FullName }
    foreach ($path in $targets) {
        if (-not (Test-Path -LiteralPath $path -PathType Container)) { continue }
        if (Add-FullControlGrants $path (Get-SystemFullControlSids)) { Note ('repaired installer ACL: ' + $path) }
    }
}
function New-PrivateDirectory([string]$Path) {
    Assert-NoReparse $Path
    if (Test-Windows) {
        $acl = New-PrivateAcl
        if (-not (Test-Path -LiteralPath $Path)) {
            if ($PSVersionTable.PSVersion.Major -le 5) { [IO.Directory]::CreateDirectory($Path, $acl) | Out-Null }
            else { [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($Path), $acl) }
        } else {
            # Never replace an existing DACL: grant what is missing so custom entries survive.
            [void](Add-FullControlGrants $Path (@([Security.Principal.WindowsIdentity]::GetCurrent().User) + (Get-SystemFullControlSids)))
        }
    } else {
        New-Item -ItemType Directory -Path $Path -Force | Out-Null
        & chmod 700 -- $Path
        if ($LASTEXITCODE -ne 0) { throw "cannot restrict transaction directory: $Path" }
    }
}
function Remove-OwnedTree([string]$Path) {
    $it = Get-Item -LiteralPath $Path -Force -EA SilentlyContinue
    if (-not $it) { return }
    if ($it.Attributes -band [IO.FileAttributes]::ReparsePoint) { $it.Delete(); return }
    if ($it.PSIsContainer) {
        foreach ($child in Get-ChildItem -LiteralPath $Path -Force) { Remove-OwnedTree $child.FullName }
        [IO.Directory]::Delete($Path)
    } else { [IO.File]::Delete($Path) }
}
function Copy-ProfileTree([string]$From, [string]$To) {
    $it = Get-Item -LiteralPath $From -Force
    if ($it.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        $kind = 'SymbolicLink'; if ($it.LinkType -eq 'Junction') { $kind = 'Junction' }
        New-Item -ItemType $kind -Path $To -Target $it.Target | Out-Null
    } elseif ($it.PSIsContainer) {
        New-Item -ItemType Directory -Path $To | Out-Null
        foreach ($child in Get-ChildItem -LiteralPath $From -Force) { Copy-ProfileTree $child.FullName (Join-Path $To $child.Name) }
    } else { Copy-Item -LiteralPath $From -Destination $To }
}
function Get-TreeSignature([string]$Path, [string]$Relative = '') {
    $it = Get-Item -LiteralPath $Path -Force
    if ($it.Attributes -band [IO.FileAttributes]::ReparsePoint) { return ('L|' + $Relative + '|' + $it.LinkType + '|' + ($it.Target -join '|')) }
    if (-not $it.PSIsContainer) { return ('F|' + $Relative + '|' + (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash) }
    'D|' + $Relative
    foreach ($child in Get-ChildItem -LiteralPath $Path -Force | Sort-Object Name) { Get-TreeSignature $child.FullName ($Relative + '/' + $child.Name) }
}
function Write-AtomicText([string]$Path, [string]$Text) {
    Assert-NoReparse $Path
    $part = $Path + '.' + [Guid]::NewGuid().ToString('N')
    try {
        [IO.File]::WriteAllText($part, $Text, (New-Object Text.UTF8Encoding($false)))
        if (Test-Path -LiteralPath $Path) { [IO.File]::Replace($part, $Path, [NullString]::Value) }
        else { [IO.File]::Move($part, $Path) }
    } finally { if (Test-Path -LiteralPath $part) { [IO.File]::Delete($part) } }
}
function Enter-InstallerLock([string]$Path) {
    Assert-NoReparse $Path
    try { return [IO.File]::Open($Path, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
    catch { throw "installer lock busy or inaccessible: $Path" }
}
function Read-Manifest([string]$Path) {
    $m = @{}
    foreach ($line in Get-Content -LiteralPath $Path) {
        if (-not $line.Trim() -or $line.StartsWith('#')) { continue }
        if ($line -notmatch '^([A-Za-z0-9._-]+)=(.*)$') { throw 'invalid manifest line' }
        $key = $Matches[1]; $value = $Matches[2]
        if ($m.ContainsKey($key)) { throw "duplicate manifest key: $key" }; $m[$key] = $value
    }
    foreach ($key in @('plugin.version','plugin.file','plugin.sha256','updater.version','updater.file','updater.sha256','node.version','node.win-x64.url','node.win-x64.sha256','node.win-x64.kind','pnpm.version','pnpm.package','dsh.version','dsh.package')) {
        if (-not $m[$key]) { throw "missing manifest key: $key" }
    }
    $semver = '(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)'
    if ($m['plugin.version'] -notmatch ('^' + $semver + '$')) { throw 'invalid plugin version' }
    if ($m['updater.version'] -notmatch ('^' + $semver + '$')) { throw 'invalid updater version' }
    foreach ($key in @('node.version','pnpm.version','dsh.version')) {
        if ($m[$key] -notmatch ('^' + $semver + '(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$')) { throw "invalid runtime version: $key" }
    }
    if ($m['plugin.file'] -cne ('verme-gate-' + $m['plugin.version'] + '.tar.gz')) { throw 'invalid plugin archive basename/version' }
    if ($m['updater.file'] -cne ('verme-updater-' + $m['updater.version'] + '.tar.gz')) { throw 'invalid updater archive basename/version' }
    foreach ($key in @('plugin.sha256','updater.sha256','node.win-x64.sha256')) { if ($m[$key] -notmatch '^[0-9a-fA-F]{64}$') { throw "invalid SHA256: $key" } }
    if ($m['pnpm.package'] -cne 'pnpm' -or $m['dsh.package'] -cne '@deepseek-ai/dsh') { throw 'unexpected runtime package' }
    if ($m['node.win-x64.kind'] -cne 'zip') { throw 'unexpected node archive kind' }
    foreach ($key in @('node.win-x64.url','node.win-x64.mirror')) {
        if (-not $m[$key]) { continue }
        try { $uri = Resolve-DownloadUri $m[$key] } catch { throw "invalid URL: $key ($($_.Exception.Message))" }
        if ([IO.Path]::GetFileName($uri.AbsolutePath) -cne ('node-v' + $m['node.version'] + '-win-x64.zip')) { throw 'invalid node archive basename/version' }
    }
    return $m
}
function Get-Sha256($p) { return (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant() }
function Assert-Sha($file, $want, $what) {
    if ($want -notmatch '^[0-9a-fA-F]{64}$') { throw "$what : missing or invalid expected SHA256" }
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "$what : archive missing" }
    if ((Get-Sha256 $file) -ne $want.ToLowerInvariant()) { throw "$what : SHA256 mismatch" }
    Note "$what : SHA256 verified"
}
function Resolve-DownloadUri([string]$Value) {
    $uri = $null
    if (-not [Uri]::TryCreate($Value, [UriKind]::Absolute, [ref]$uri) -or $uri.UserInfo -or $uri.Fragment -or $uri.Query -or ($uri.Scheme -ne 'https' -and ($uri.Scheme -ne 'http' -or -not $uri.IsLoopback))) {
        throw 'invalid download URL: use HTTPS without credentials, query or fragment (HTTP is allowed only on loopback)'
    }
    return $uri
}
function Wait-DownloadTask($Task, $Clock, [int]$DeadlineMs, [int]$IdleMs, [string]$Stage) {
    $left = $DeadlineMs - $Clock.ElapsedMilliseconds
    if ($left -le 0) { throw "download deadline exceeded ($Stage)" }
    if (-not $Task.Wait([int][Math]::Min($left, $IdleMs))) {
        if ($Clock.ElapsedMilliseconds -ge $DeadlineMs) { throw "download deadline exceeded ($Stage)" }
        throw "download idle timeout ($Stage)"
    }
}
function Receive-Download($Uri, [string]$Part, [bool]$UseProxy, [string]$Label, [int]$DeadlineMs = 120000, [int]$IdleMs = 20000, [long]$MaxBytes = 134217728) {
    Add-Type -AssemblyName System.Net.Http
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $handler = New-Object Net.Http.HttpClientHandler
    $handler.UseProxy = $UseProxy
    $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler)
    $client.Timeout = [Threading.Timeout]::InfiniteTimeSpan
    $cancel = New-Object Threading.CancellationTokenSource
    $response = $null; $body = $null; $file = $null
    try {
        $request = $client.GetAsync($Uri, [Net.Http.HttpCompletionOption]::ResponseHeadersRead, $cancel.Token)
        Wait-DownloadTask $request $clock $DeadlineMs $IdleMs 'waiting for HTTP headers'
        $response = $request.GetAwaiter().GetResult()
        if ([int]$response.StatusCode -ne 200) { throw "HTTP $([int]$response.StatusCode)" }
        $length = $response.Content.Headers.ContentLength
        if ($null -ne $length -and $length -gt $MaxBytes) { throw "download exceeds $MaxBytes bytes" }
        $stream = $response.Content.ReadAsStreamAsync()
        Wait-DownloadTask $stream $clock $DeadlineMs $IdleMs 'opening response body'
        $body = $stream.GetAwaiter().GetResult()
        $file = [IO.File]::Open($Part, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        $buffer = New-Object byte[] 65536
        $received = 0L; $nextProgress = 2000
        while ($true) {
            $read = $body.ReadAsync($buffer, 0, $buffer.Length, $cancel.Token)
            Wait-DownloadTask $read $clock $DeadlineMs $IdleMs 'reading response body'
            $count = $read.GetAwaiter().GetResult()
            if ($count -eq 0) { break }
            $received += $count
            if ($received -gt $MaxBytes) { throw "download exceeds $MaxBytes bytes" }
            $file.Write($buffer, 0, $count)
            if ($clock.ElapsedMilliseconds -ge $nextProgress) {
                Note "$Label : received $received bytes"
                $nextProgress = $clock.ElapsedMilliseconds + 2000
            }
        }
        if (-not $received) { throw 'empty download' }
        if ($null -ne $length -and $received -ne $length) { throw "incomplete download: received $received of $length bytes" }
        Note "$Label : received $received bytes"
    } finally {
        if ($file) { $file.Dispose() }
        $cancel.Cancel()
        if ($body) { $body.Dispose() }
        if ($response) { $response.Dispose() }
        $client.Dispose()
        $cancel.Dispose()
    }
}
function Get-Remote($urls, [string]$Out, [scriptblock]$Validate, [switch]$AllowUnavailable, [long]$MaxBytes = 134217728) {
    if ($Offline) { throw "offline: missing local cache for $(Split-Path $Out -Leaf)" }
    Assert-NoReparse $Out
    $name = Split-Path $Out -Leaf
    $failures = @(); $invalid = $false
    # Сравнение путей регистрозависимое: /mirror и /Mirror — разные адреса, и зеркало нельзя
    # пропустить только потому, что путь совпал с основным без учёта регистра.
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    for ($i = 0; $i -lt $urls.Count; $i++) {
        if (-not $urls[$i]) { continue }
        $source = if ($i -eq 0) { 'primary' } else { 'mirror' }
        try { $uri = Resolve-DownloadUri $urls[$i] }
        catch { $failures += "$name [$source] : $($_.Exception.Message)"; Warn $failures[-1]; continue }
        if (-not $seen.Add($uri.AbsoluteUri)) { continue }
        foreach ($useProxy in @($false, $true)) {
            $route = if ($useProxy) { 'system proxy' } else { 'direct' }
            $label = "$name [$source, $($uri.Authority), $route]"
            $part = $Out + '.part.' + [Guid]::NewGuid().ToString('N')
            try {
                Note "download: $label"
                try { Receive-Download $uri $part $useProxy $label -MaxBytes $MaxBytes }
                catch {
                    $reason = $_.Exception.GetBaseException().Message -replace '[\r\n]+', ' '
                    $failures += "$label : $reason"; Warn $failures[-1]; continue
                }
                try { & $Validate $part }
                catch {
                    $invalid = $true
                    $failures += "$label : $($_.Exception.Message)"; Warn $failures[-1]; break
                }
                Publish-VerifiedFile $part $Out
                return $true
            } finally { if (Test-Path -LiteralPath $part) { [IO.File]::Delete($part) } }
        }
    }
    if ($AllowUnavailable -and -not $invalid) { return $false }
    throw "download failed: $name; $($failures -join '; ')"
}
function Publish-VerifiedFile([string]$Source, [string]$Destination) {
    Assert-NoReparse $Source; Assert-NoReparse $Destination
    try {
        if (Test-Path -LiteralPath $Destination) { [IO.File]::Replace($Source, $Destination, [NullString]::Value) }
        else { [IO.File]::Move($Source, $Destination) }
    } catch { throw "cannot publish verified archive '$Destination' ($(Get-InstallerErrorCode $_.Exception))" }
}
function Get-File($url, $out, $mirror, $sha, $what) {
    $null = Get-Remote @($url, $mirror) $out { param($part) Assert-Sha $part $sha $what }
}
function Get-ReleaseMirror($name) {
    if ($MirrorBase) { return "$($MirrorBase.TrimEnd('/'))/$name" }
}
function Find-VerifiedReleaseArchive($cached, $kit, $sha, $what, [switch]$CheckOnly) {
    $bad = $null
    foreach ($path in @($cached, $kit)) {
        Assert-NoReparse $path
        if (-not (Test-Path -LiteralPath $path)) { continue }
        if ((Test-Path -LiteralPath $path -PathType Leaf) -and (Get-Sha256 $path) -eq $sha) { return $path }
        $bad = "$what : SHA256 mismatch in '$path'"
        Warn $bad
    }
    if ($bad -and ($Offline -or $CheckOnly)) { throw $bad }
}
function Get-ReleaseArchive($what) {
    $name = $MF["$what.file"]; $sha = $MF["$what.sha256"]
    $dir = Join-Path $Releases $MF["$what.version"]
    Assert-NoReparse $dir
    $target = Join-Path $dir $name
    $local = Find-VerifiedReleaseArchive $target (Join-Path $KitDir $name) $sha $what
    if ($local -ne $target) {
        $fresh = Join-Path $RunDir $name
        if ($local) { Copy-Item -LiteralPath $local -Destination $fresh; Assert-Sha $fresh $sha $what }
        else { Get-File "$($Base.TrimEnd('/'))/$name" $fresh (Get-ReleaseMirror $name) $sha $what }
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        Publish-VerifiedFile $fresh $target
    }
    Assert-Sha $target $sha $what
    return $target
}
function Get-InstallerManifest {
    $script:ManifestContents = $null
    $local = Join-Path $Root 'manifest.txt'
    if (-not $Offline) {
        $download = Join-Path $RunDir 'manifest.txt'
        $urls = @("$($Base.TrimEnd('/'))/manifest.txt", (Get-ReleaseMirror 'manifest.txt'))
        if (Get-Remote $urls $download { param($part) $null = Read-Manifest $part } -AllowUnavailable -MaxBytes 65536) {
            $m = Read-Manifest $download
            $script:ManifestContents = [IO.File]::ReadAllText($download)
            return $m
        }
        Warn 'network unavailable; using local manifest fallback'
    }
    foreach ($p in @((Join-Path $KitDir 'manifest.txt'), $local)) {
        if (Test-Path -LiteralPath $p -PathType Leaf) { Assert-NoReparse $p; $m = Read-Manifest $p; $script:ManifestContents = [IO.File]::ReadAllText($p); return $m }
    }
    throw 'no local manifest; download a complete kit or restore network access'
}
# Start-Process joins ArgumentList even in PS7. Use CRT quoting for every item,
# including empty strings, embedded quotes, and backslashes before a closing quote.
function ConvertTo-NativeArgument([AllowEmptyString()][string]$Value) {
    return '"' + [regex]::Replace([regex]::Replace($Value, '(\\*)"', '$1$1\"'), '(\\+)$', '$1$1') + '"'
}
function Get-ProcessSupervisorScript {
    # The command cannot mutate anything until its supervisor PID is journaled.
    # Parent death before Start-Process returns therefore leaves no unknown writer.
    return @'
const fs = require('fs'), cp = require('child_process'), path = require('path');
const [parentText, gate, file, ...argv] = process.argv.slice(1);
const parent = Number(parentText), windows = process.platform === 'win32';
let child = null, finishing = false;
const deadline = Date.now() + 30000;
function finish(code) {
  if (finishing) return;
  finishing = true;
  clearInterval(timer);
  try { fs.unlinkSync(gate); } catch {}
  try { fs.unlinkSync(gate + '.stop'); } catch {}
  if (!child) process.exit(code);
  const exit = () => process.exit(code);
  if (windows) {
    const killer = cp.spawn(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'], {stdio: 'ignore', windowsHide: true});
    killer.once('error', () => { try { child.kill(); } catch {} exit(); });
    killer.once('exit', exit);
    setTimeout(exit, 10000);
  } else {
    // A private process group also covers descendants whose direct parent exited.
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
      if (error.code !== 'ESRCH') { try { child.kill('SIGKILL'); } catch {} }
    }
    if (child.exitCode !== null || child.signalCode) exit();
    child.once('exit', exit);
    setTimeout(exit, 10000);
  }
}
function tick() {
  if (fs.existsSync(gate + '.stop')) { finish(143); return; }
  try { process.kill(parent, 0); } catch { finish(125); return; }
  if (child) return;
  if (Date.now() > deadline) { finish(125); return; }
  if (!fs.existsSync(gate)) return;
  fs.unlinkSync(gate);
  child = cp.spawn(file, argv, {stdio: 'inherit', detached: !windows, windowsHide: true});
  child.once('error', () => finish(126));
  child.once('exit', code => finish(code === null ? 1 : code));
}
const timer = setInterval(tick, 20);
process.on('SIGTERM', () => finish(143));
process.on('SIGINT', () => finish(130));
tick();
'@
}
function Get-InstallerErrorCode([Exception]$Exception) {
    $cause = $Exception.GetBaseException()
    if ((Test-Windows) -and $cause -is [ComponentModel.Win32Exception]) { return "Windows code $($cause.NativeErrorCode)" }
    return ('HResult 0x{0:X8}' -f $cause.HResult)
}
function Start-OwnedProcess([string]$File, [string[]]$Argv, [string]$Log, [string]$NpmStage) {
    if (-not $Log) { $Log = Join-Path $TmpDir ('command-' + [Guid]::NewGuid().ToString('N') + '.log') }
    Assert-NoReparse $Log; Assert-NoReparse "$Log.err"
    $gate = $Log + '.start.' + [Guid]::NewGuid().ToString('N')
    $supervisor = Get-ProcessSupervisorScript
    $guardedArgv = @('-e', $supervisor, '--', [string]$PID, $gate, $File) + $Argv
    $line = (@($guardedArgv | ForEach-Object { ConvertTo-NativeArgument $_ }) -join ' ')
    try { $p = Start-Process -FilePath $File -ArgumentList $line -NoNewWindow -PassThru -RedirectStandardOutput $Log -RedirectStandardError "$Log.err" -ErrorAction Stop }
    catch {
        if ($NpmStage) { throw "${NpmStage}: launch failed ($(Get-InstallerErrorCode $_.Exception)); stdout: $Log; stderr: $Log.err" }
        throw
    }
    $handle = $p.Handle
    $p | Add-Member -NotePropertyName InstallerStopFile -NotePropertyValue ($gate + '.stop')
    if (-not $script:OwnedProcesses) { $script:OwnedProcesses = @() }
    $script:OwnedProcesses += $p
    try {
        if ($script:Transaction -and -not $p.HasExited) {
            $started = $p.StartTime
            if ($started) {
                $script:Transaction.Children += @{ Id = $p.Id; Started = $started.ToUniversalTime().Ticks; StopFile = ($gate + '.stop') }
                try { Save-Transaction }
                catch {
                    if ($NpmStage) { throw "cannot save transaction journal '$JournalPath' ($(Get-InstallerErrorCode $_.Exception)); npm was not started; stdout: $Log; stderr: $Log.err" }
                    throw
                }
            } elseif (-not $p.HasExited) { throw 'cannot identify running child safely' }
        }
        Write-AtomicText $gate 'registered'
        return $p
    } catch {
        try { Stop-OwnedProcess $p } catch { Warn "process cleanup failed for PID $($p.Id): $($_.Exception.Message)" }
        throw
    }
}
function Stop-OwnedProcess($p) {
    if (-not $p) { return }; $p.Refresh()
    if (-not $p.HasExited -and $p.PSObject.Properties['InstallerStopFile']) {
        Write-AtomicText $p.InstallerStopFile 'stop'
        if ($p.WaitForExit(10000)) { return }
    }
    if (-not $p.HasExited) {
        if (Test-Windows) {
            $killer = Start-Process -FilePath "$env:SystemRoot\System32\taskkill.exe" -ArgumentList "/PID $($p.Id) /T /F" -PassThru -NoNewWindow
            if (-not $killer.WaitForExit(10000)) { throw "cannot stop process tree: $($p.Id)" }
            if ($killer.ExitCode -ne 0) { $p.Refresh(); if (-not $p.HasExited) { throw "cannot stop process tree: $($p.Id)" } }
        } else { $p.Kill($true) }
    }
    if (-not $p.WaitForExit(10000)) { throw "child did not terminate: $($p.Id)" }
}
function Stop-AllOwnedProcesses { foreach ($p in @($script:OwnedProcesses)) { Stop-OwnedProcess $p }; $script:OwnedProcesses = @() }
function Wait-OwnedProcess($p, [string]$Stage, [string]$Log, [int]$TimeoutSec = 900) {
    $clock = [Diagnostics.Stopwatch]::StartNew(); $next = 10
    try {
        while (-not $p.WaitForExit(100)) {
            $elapsed = $clock.Elapsed.TotalSeconds
            if ($elapsed -ge $TimeoutSec) { throw "command timeout: $Stage after $TimeoutSec seconds; stdout: $Log; stderr: $Log.err" }
            if ($elapsed -ge $next) { Note ("{0:HH:mm:ss} {1}: {2:N0}s; log: {3}" -f [DateTime]::UtcNow, $Stage, $elapsed, $Log); $next = $elapsed + 10 }
        }
        if ($null -eq $p.ExitCode) { throw "unknown child exit status: $Stage; log: $Log" }
    } catch {
        try { Stop-OwnedProcess $p } catch { Warn "process cleanup failed for PID $($p.Id): $($_.Exception.Message)" }
        throw
    }
    Stop-OwnedProcess $p
    return $p.ExitCode
}
function Invoke-NpmOnce($nodeDir, $prefix, $spec, $log) {
    $node = Join-Path $nodeDir 'node.exe'; $cli = Join-Path $nodeDir 'node_modules/npm/bin/npm-cli.js'
    $stage = "npm $spec"
    $log = Join-Path (Split-Path $log -Parent) ([IO.Path]::GetFileNameWithoutExtension($log) + '-' + [Guid]::NewGuid().ToString('N') + '.log')
    try {
        # Reserve both paths without overwriting earlier attempts, even on a launch failure.
        Assert-NoReparse $log
        foreach ($stream in @($log, "$log.err")) { [IO.File]::Open($stream, [IO.FileMode]::CreateNew).Dispose() }
        # No cmd.exe fallback: that would re-interpret paths and arguments as shell syntax.
        if (-not (Test-Path -LiteralPath $cli -PathType Leaf)) { throw (New-Object IO.FileNotFoundException('node distribution is missing npm-cli.js')) }
    } catch { throw "${stage}: launch preparation failed ($(Get-InstallerErrorCode $_.Exception)); stdout: $log; stderr: $log.err" }
    Note "${stage}: stdout: $log; stderr: $log.err"
    $argv = @($cli, 'install', '--prefix', $prefix, $spec, '--no-audit', '--no-fund', '--no-update-notifier', '--loglevel=http')
    if ($Offline) { $argv += @('--offline','--ignore-scripts') }
    $oldPath = $env:PATH
    try {
        $env:PATH = $nodeDir + [IO.Path]::PathSeparator + $oldPath
        $p = Start-OwnedProcess $node $argv $log $stage
        $rc = Wait-OwnedProcess $p $stage $log
    } finally { $env:PATH = $oldPath }
    if ($rc -ne 0) { Warn "${stage}: exit code $rc; stdout: $log; stderr: $log.err" }
    return @{ Ok = ($rc -eq 0); ExitCode = $rc }
}
function Invoke-Npm($prefix, $spec, $log) {
    $keys = @('HTTP_PROXY','HTTPS_PROXY','http_proxy','https_proxy','ALL_PROXY','all_proxy'); $saved = @{}
    try {
        foreach ($k in $keys) { $saved[$k] = [Environment]::GetEnvironmentVariable($k); [Environment]::SetEnvironmentVariable($k, $null) }
        $r = Invoke-NpmOnce (Join-Path $Tools 'node/current') $prefix $spec $log
        if (-not $r.Ok -and -not $Offline) {
            foreach ($k in $keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k]) }; $r = Invoke-NpmOnce (Join-Path $Tools 'node/current') $prefix $spec $log
        }
        if (-not $r.Ok -and $Offline) { Warn 'offline: required npm artifacts are not available in the private cache' }; return $r.Ok
    } finally { foreach ($k in $keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k]) } }
}
function Set-Current($name, $ver) {
    if ($name -notin @('node','pnpm','dsh') -or $ver -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$') { throw 'invalid runtime target' }
    $parent = Join-Path $Tools $name; Assert-NoReparse $parent
    $target = Join-Path $parent $ver; Assert-NoReparse $target
    if (-not (Test-Path -LiteralPath $target -PathType Container)) { throw "runtime target missing: $target" }
    $link = Join-Path $parent 'current'; $temp = Join-Path $parent ('current.new.' + [Guid]::NewGuid().ToString('N')); $backup = Join-Path $parent ('current.old.' + [Guid]::NewGuid().ToString('N'))
    $kind = 'SymbolicLink'; if (Test-Windows) { $kind = 'Junction' }; $moved = $false
    if ($script:Transaction) {
        $script:Transaction.RuntimeSwitches += @{ Name = $name; Backup = (Split-Path $backup -Leaf); HadCurrent = [bool](Get-Item -LiteralPath $link -Force -EA SilentlyContinue) }
        Save-Transaction
    }
    try {
        New-Item -ItemType $kind -Path $temp -Target $target | Out-Null
        if (-not (Test-Path -LiteralPath $temp -PathType Container)) { throw 'new current link is unusable' }
        if (Get-Item -LiteralPath $link -Force -EA SilentlyContinue) { [IO.Directory]::Move($link, $backup); $moved = $true }
        try { [IO.Directory]::Move($temp, $link) }
        catch { if ($moved) { [IO.Directory]::Move($backup, $link); $moved = $false }; throw }
        if ($moved -and -not $script:Transaction) { Remove-OwnedTree $backup }
    } finally {
        if ($moved -and -not (Get-Item -LiteralPath $link -Force -EA SilentlyContinue)) { [IO.Directory]::Move($backup, $link) }
        Remove-OwnedTree $temp
    }
}
function Assert-RuntimeVersion($File, [string[]]$Argv, $Want, $Log) {
    $p = Start-OwnedProcess $File $Argv $Log
    if ((Wait-OwnedProcess $p 'runtime version' $Log 30) -ne 0) { throw "runtime version command failed: $File" }
    $got = ([IO.File]::ReadAllText($Log)).Trim().TrimStart('v')
    if ($got -cne $Want) { throw "runtime version mismatch: expected $Want, got $got" }
}
function Test-RuntimeVersion($File, [string[]]$Argv, $Want, $Log) {
    try { Assert-RuntimeVersion $File $Argv $Want $Log; return $true }
    catch { Note 'cached runtime does not match the pin; selecting a verified version'; return $false }
}
function Assert-CurrentTarget($name) {
    Assert-NoReparse (Join-Path $Tools $name)
    $p = Join-Path $Tools "$name/current"; $it = Get-Item -LiteralPath $p -Force -EA SilentlyContinue
    if ($it -and ($it.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        $target = [string]$it.Target
        if (-not [IO.Path]::IsPathRooted($target)) { $target = Join-Path (Split-Path $p -Parent) $target }; $target = [IO.Path]::GetFullPath($target)
        $allowed = [IO.Path]::GetFullPath((Join-Path $Tools $name)) + [IO.Path]::DirectorySeparatorChar
        if (-not $target.StartsWith($allowed, [StringComparison]::OrdinalIgnoreCase)) { throw "current points outside runtime root: $p" }; Assert-NoReparse $target
    }
}
function Install-RuntimeDirectory($name, $want, $stage) {
    $dir = Join-Path $Tools "$name/$want"; Assert-NoReparse $dir
    New-Item -ItemType Directory -Path (Split-Path $dir -Parent) -Force | Out-Null
    # Repair is another immutable instance, not deletion of the in-use version.
    $instance = $want
    if (Test-Path -LiteralPath $dir) {
        $instance = $want + '-installer.' + [Guid]::NewGuid().ToString('N')
        $dir = Join-Path $Tools "$name/$instance"
    }
    Move-Item -LiteralPath $stage -Destination $dir
    Set-Current $name $instance
}
function Ensure-Node {
    $want = $MF['node.version']; $node = Join-Path $Tools 'node/current/node.exe'
    if ((Test-Path -LiteralPath $node) -and -not $Repair -and (Test-RuntimeVersion $node @('--version') $want (Join-Path $Logs 'node-version.log'))) { return }
    $pinned = Join-Path $Tools "node/$want/node.exe"
    Assert-NoReparse (Join-Path $Tools "node/$want")
    if ((Test-Path -LiteralPath $pinned) -and -not $Repair) {
        Assert-RuntimeVersion $pinned @('--version') $want (Join-Path $Logs 'node-version.log')
        Set-Current 'node' $want
        return
    }
    $zip = Join-Path $Cache ("node-v$want-win-x64.zip")
    Assert-NoReparse $zip
    if (-not (Test-Path -LiteralPath $zip -PathType Leaf) -or (Get-Sha256 $zip) -ne $MF['node.win-x64.sha256']) {
        if ($Offline) { Assert-Sha $zip $MF['node.win-x64.sha256'] 'node' }
        if (Test-Path -LiteralPath $zip) { Warn 'cached Node ZIP failed SHA256; downloading a verified replacement' }
        Get-File $MF['node.win-x64.url'] $zip $MF['node.win-x64.mirror'] $MF['node.win-x64.sha256'] 'node'
    }
    Assert-Sha $zip $MF['node.win-x64.sha256'] 'node'
    $raw = Join-Path $RunDir 'node-raw'; Expand-Archive -LiteralPath $zip -DestinationPath $raw; Assert-PlainTree $raw
    $inners = @(Get-ChildItem -LiteralPath $raw -Directory); if ($inners.Count -ne 1) { throw 'unexpected node archive layout' }; $stage = $inners[0].FullName
    Assert-RuntimeVersion (Join-Path $stage 'node.exe') @('--version') $want (Join-Path $Logs 'node-version.log')
    if (-not (Test-Path -LiteralPath (Join-Path $stage 'node_modules/npm/bin/npm-cli.js'))) { throw 'incomplete node archive' }; Install-RuntimeDirectory 'node' $want $stage
}
function Set-PnpmShim {
    $cjs = Join-Path $Tools 'pnpm/current/node_modules/pnpm/bin/pnpm.cjs'; $node = Join-Path $Tools 'node/current/node.exe'
    Write-AtomicText (Join-Path $BinDir 'pnpm.cmd') ((@('@echo off','chcp 65001 >nul', ('"{0}" "{1}" %*' -f $node,$cjs)) -join [Environment]::NewLine) + [Environment]::NewLine)
}
function Ensure-Pnpm {
    $want = $MF['pnpm.version']; $dir = Join-Path $Tools "pnpm/$want"; Assert-NoReparse $dir; $cjs = Join-Path $dir 'node_modules/pnpm/bin/pnpm.cjs'
    if (-not (Test-Path -LiteralPath $cjs) -or $Repair) {
        $stage = Join-Path $RunDir 'pnpm'; New-Item -ItemType Directory -Path $stage | Out-Null
        if (-not (Invoke-Npm $stage "pnpm@$want" (Join-Path $Logs 'npm-pnpm.log'))) { throw 'pnpm installation failed' }
        Assert-RuntimeVersion $NodeExe @((Join-Path $stage 'node_modules/pnpm/bin/pnpm.cjs'),'--version') $want (Join-Path $Logs 'pnpm-version.log'); Install-RuntimeDirectory 'pnpm' $want $stage
    } else { Assert-RuntimeVersion $NodeExe @($cjs,'--version') $want (Join-Path $Logs 'pnpm-version.log'); Set-Current 'pnpm' $want }
    Set-PnpmShim
}
function Ensure-Dsh {
    $want = $MF['dsh.version']
    if ((Test-Path -LiteralPath $DshBin) -and -not $Repair -and (Test-RuntimeVersion $NodeExe @($DshBin,'--version') $want (Join-Path $Logs 'dsh-version.log'))) { return }
    $pinned = Join-Path $Tools "dsh/$want/node_modules/@deepseek-ai/dsh/lib/bin.js"
    Assert-NoReparse (Join-Path $Tools "dsh/$want")
    if ((Test-Path -LiteralPath $pinned) -and -not $Repair) {
        Assert-RuntimeVersion $NodeExe @($pinned,'--version') $want (Join-Path $Logs 'dsh-version.log')
        Set-Current 'dsh' $want
        return
    }
    $stage = Join-Path $RunDir 'dsh'; New-Item -ItemType Directory -Path $stage | Out-Null
    if (-not (Invoke-Npm $stage "@deepseek-ai/dsh@$want" (Join-Path $Logs 'npm-dsh.log'))) { throw 'DSH installation failed' }
    Assert-RuntimeVersion $NodeExe @((Join-Path $stage 'node_modules/@deepseek-ai/dsh/lib/bin.js'),'--version') $want (Join-Path $Logs 'dsh-version.log'); Install-RuntimeDirectory 'dsh' $want $stage
}
function Get-HomeStore($dir) {
    $f = Join-Path $dir "profiles/$Profile/node_modules/.modules.yaml"; if (-not (Test-Path -LiteralPath $f)) { return '' }
    $m = Select-String -LiteralPath $f -Pattern 'storeDir\s*:\s*"([^"]+)"' | Select-Object -First 1
    if ($m) { return $m.Matches[0].Groups[1].Value }; return ''
}
function Invoke-Dsh([string[]]$dshArgs, $log) {
    $keys = @('DSH_HOME','PATH','npm_config_store_dir','npm_config_offline','npm_config_prefer_offline','npm_config_update_notifier','npm_config_ignore_scripts'); $saved = @{}
    try {
        foreach ($k in $keys) { $saved[$k] = [Environment]::GetEnvironmentVariable($k) }
        $env:DSH_HOME = $HomeDir; $env:PATH = (Join-Path $Tools 'node/current') + [IO.Path]::PathSeparator + $BinDir + [IO.Path]::PathSeparator + $env:PATH
        $env:npm_config_store_dir = $DshStore
        if ($Offline) { $env:npm_config_offline = 'true'; $env:npm_config_prefer_offline = 'true'; $env:npm_config_update_notifier = 'false'; $env:npm_config_ignore_scripts = 'true' }
        $p = Start-OwnedProcess $NodeExe (@($DshBin) + $dshArgs) $log; return (Wait-OwnedProcess $p 'dsh plugin' $log)
    } finally { foreach ($k in $keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k]) } }
}
function Test-BundleListed([string]$Name = 'verme-gate') {
    $f = Join-Path $ProfileDir 'package.json'; if (-not (Test-Path -LiteralPath $f)) { return $false }
    $j = Get-Content -LiteralPath $f -Raw | ConvertFrom-Json
    return ($j.dsh -and $j.dsh.profile -and (@($j.dsh.profile.bundles) -contains $Name))
}
function Get-InstalledVersion([string]$Name = 'verme-gate') {
    $f = Join-Path $ProfileDir "node_modules/$Name/package.json"; if (-not (Test-Path -LiteralPath $f)) { return $null }
    $v = (Get-Content -LiteralPath $f -Raw | ConvertFrom-Json).version
    if ($v -notmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$') { throw "invalid installed package version: $Name" }; return $v
}
# Релиз комплекта имеет стабильный формат major.minor.patch; сравниваем числа, не строки.
function Compare-VersionText([string]$A, [string]$B) {
    $re = '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
    if ($A -notmatch $re -or $B -notmatch $re) { throw "invalid version format: $A / $B" }
    return ([version]$A).CompareTo([version]$B)
}
# The journal precedes mutations. A shared profile marker blocks another root from
# adopting interrupted writes as its baseline. Recovery is repeatable until verified.
function Get-SnapshotHash($Path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes((@(Get-TreeSignature $Path) -join [Environment]::NewLine))
        return ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-','').ToLowerInvariant()
    } finally { $sha.Dispose() }
}
function Assert-Snapshot($Path, $Existed, $Hash) {
    if (-not $Existed) { return }
    Assert-NoReparse $Path
    if ($Hash -notmatch '^[0-9a-f]{64}$' -or -not (Test-Path -LiteralPath $Path) -or (Get-SnapshotHash $Path) -cne $Hash) { throw 'snapshot integrity check failed; journal retained' }
}
function Save-Transaction { Write-AtomicText $JournalPath ($script:Transaction | ConvertTo-Json -Depth 8) }
function Begin-Transaction {
    $manifestPath = Join-Path $Root 'manifest.txt'; Assert-NoReparse $manifestPath
    $backup = Join-Path $Root ('transaction-' + [Guid]::NewGuid().ToString('N')); New-PrivateDirectory $backup
    $had = Test-Path -LiteralPath $ProfileDir
    if ($had) {
        Copy-ProfileTree $ProfileDir (Join-Path $backup 'profile')
        if ((@(Get-TreeSignature $ProfileDir) -join [Environment]::NewLine) -cne (@(Get-TreeSignature (Join-Path $backup 'profile')) -join [Environment]::NewLine)) { throw 'profile snapshot verification failed' }
    }
    $hadBin = Test-Path -LiteralPath $BinDir; $hadState = Test-Path -LiteralPath $StateF; $hadManifest = Test-Path -LiteralPath $manifestPath
    if ($hadBin) { Copy-ProfileTree $BinDir (Join-Path $backup 'bin') }
    if ($hadState) { Copy-ProfileTree $StateF (Join-Path $backup 'state') }
    if ($hadManifest) { Copy-ProfileTree $manifestPath (Join-Path $backup 'manifest') }
    $profileHash = ''; $binHash = ''; $stateHash = ''; $manifestHash = ''
    if ($had) { $profileHash = Get-SnapshotHash (Join-Path $backup 'profile') }
    if ($hadBin) { $binHash = Get-SnapshotHash (Join-Path $backup 'bin') }
    if ($hadState) { $stateHash = Get-SnapshotHash (Join-Path $backup 'state') }
    if ($hadManifest) { $manifestHash = Get-SnapshotHash (Join-Path $backup 'manifest') }
    $script:Transaction = @{ Format = 1; Root = $Root; Profile = $ProfileDir; Backup = $backup; HadProfile = $had; HadBin = $hadBin; HadState = $hadState; HadManifest = $hadManifest; ManifestHash = $manifestHash; ProfileHash = $profileHash; BinHash = $binHash; StateHash = $stateHash; Children = @(); RuntimeSwitches = @(); Phase = 'pending' }
    Save-Transaction; Write-AtomicText $ProfileMarker $JournalPath
}
function Restore-SnapshotItem($Snapshot, $Destination, $Existed) {
    Assert-NoReparse $Destination
    if ($Existed -and -not (Test-Path -LiteralPath $Snapshot)) { throw 'root metadata snapshot missing; journal retained' }
    Remove-OwnedTree $Destination
    if ($Existed) {
        Copy-ProfileTree $Snapshot $Destination
        if ((@(Get-TreeSignature $Snapshot) -join [Environment]::NewLine) -cne (@(Get-TreeSignature $Destination) -join [Environment]::NewLine)) { throw 'root metadata rollback verification failed' }
    }
}
function Restore-Transaction {
    if (-not $script:Transaction) { return }; $t = $script:Transaction
    if ($t.Root -cne $Root -or $t.Profile -cne $ProfileDir -or $t.Format -ne 1) { throw 'journal does not match target root/profile' }
    if ($t.HadProfile -isnot [bool] -or $t.HadBin -isnot [bool] -or $t.HadState -isnot [bool] -or $t.HadManifest -isnot [bool] -or $t.Phase -notin @('pending','committed','restored') -or $null -eq $t.Children -or $null -eq $t.RuntimeSwitches) { throw 'invalid journal schema; no recovery mutations permitted' }
    if ((Split-Path $t.Backup -Parent) -cne $Root -or (Split-Path $t.Backup -Leaf) -notmatch '^transaction-[0-9a-f]{32}$') { throw 'unsafe journal backup path' }; Assert-NoReparse $t.Backup
    Stop-AllOwnedProcesses
    foreach ($c in @($t.Children)) {
        $p = Get-Process -Id $c.Id -EA SilentlyContinue
        if ($p -and $p.StartTime.ToUniversalTime().Ticks -eq $c.Started) {
            $stop = [IO.Path]::GetFullPath([string]$c.StopFile)
            if ((Split-Path $stop -Parent) -cne $Logs -or (Split-Path $stop -Leaf) -notmatch '\.start\.[0-9a-f]{32}\.stop$') { throw 'invalid child control path in journal' }
            $p | Add-Member -NotePropertyName InstallerStopFile -NotePropertyValue $stop
            Stop-OwnedProcess $p
        }
    }
    if ($t.Phase -eq 'pending') {
        Assert-Snapshot (Join-Path $t.Backup 'profile') $t.HadProfile $t.ProfileHash
        Assert-Snapshot (Join-Path $t.Backup 'bin') $t.HadBin $t.BinHash
        Assert-Snapshot (Join-Path $t.Backup 'state') $t.HadState $t.StateHash
        Assert-Snapshot (Join-Path $t.Backup 'manifest') $t.HadManifest $t.ManifestHash
        Finish-RuntimeSwitches $t
        $snapshot = Join-Path $t.Backup 'profile'
        if ($t.HadProfile -and -not (Test-Path -LiteralPath $snapshot -PathType Container)) { throw 'recovery snapshot missing; refusing to discard profile' }
        Assert-NoReparse $ProfileDir; Remove-OwnedTree $ProfileDir
        if ($t.HadProfile) {
            Copy-ProfileTree $snapshot $ProfileDir
            if ((@(Get-TreeSignature $snapshot) -join [Environment]::NewLine) -cne (@(Get-TreeSignature $ProfileDir) -join [Environment]::NewLine)) { throw 'rollback verification failed; journal retained' }
        }
        Restore-SnapshotItem (Join-Path $t.Backup 'bin') $BinDir $t.HadBin
        Restore-SnapshotItem (Join-Path $t.Backup 'state') $StateF $t.HadState
        Restore-SnapshotItem (Join-Path $t.Backup 'manifest') (Join-Path $Root 'manifest.txt') $t.HadManifest
        Note 'previous profile and activation restored'
        $t.Phase = 'restored'
        try { Save-Transaction } catch { $t.Phase = 'pending'; throw }
    }
    if ($t.Phase -eq 'committed') { Finish-RuntimeSwitches $t }
    # Keep the durable verdict until all potentially failing cleanup is done.
    Remove-OwnedTree $t.Backup
    Remove-OwnedTree $ProfileMarker
    Remove-OwnedTree $JournalPath
    $script:Transaction = $null
}
function Finish-RuntimeSwitches($t) {
    # Validate every entry before changing a link or removing a saved directory.
    foreach ($s in @($t.RuntimeSwitches)) {
        if ($s.Name -notin @('node','pnpm','dsh') -or $s.Backup -notmatch '^current\.old\.[0-9a-f]{32}$' -or $s.HadCurrent -isnot [bool]) { throw 'invalid runtime switch journal' }
        Assert-NoReparse (Join-Path $Tools $s.Name)
    }
    $switches = @($t.RuntimeSwitches)
    [array]::Reverse($switches)
    foreach ($s in $switches) {
        $parent = Join-Path $Tools $s.Name
        $link = Join-Path $parent 'current'; $backup = Join-Path $parent $s.Backup
        $saved = Get-Item -LiteralPath $backup -Force -EA SilentlyContinue
        if ($t.Phase -eq 'committed') { Remove-OwnedTree $backup; continue }
        $current = Get-Item -LiteralPath $link -Force -EA SilentlyContinue
        if ($saved -or -not $s.HadCurrent) {
            if ($current -and -not ($current.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'unexpected real current directory during rollback; journal retained' }
            Remove-OwnedTree $link
            if ($saved) { [IO.Directory]::Move($backup, $link) }
        } elseif (-not $current) { throw 'previous runtime current is missing; journal retained' }
    }
}
function Recover-Transaction {
    if (Test-Path -LiteralPath $JournalPath) { $script:Transaction = Get-Content -LiteralPath $JournalPath -Raw | ConvertFrom-Json; Warn 'recovering interrupted transaction before reading installed version'; Restore-Transaction }
    if (Test-Path -LiteralPath $ProfileMarker) { throw "profile has an uncertain transaction owned by another root; recover using $([IO.File]::ReadAllText($ProfileMarker))" }
}
function Complete-Transaction {
    $script:Transaction.Phase = 'committed'
    try { Save-Transaction }
    catch { $script:Transaction.Phase = 'pending'; throw }
    try { Restore-Transaction }
    catch {
        # Commit is durable and activation is verified. Cleanup is recoverable, not
        # a failed install whose deleted snapshots could still be rolled back.
        Warn ('transaction committed; cleanup deferred to next run: ' + $_.Exception.Message)
        $script:Transaction = $null
    }
}
function Assert-ActivationState($state, $want) {
    if (-not $state -or $state -is [array] -or $state.phase -isnot [string] -or $state.plugin.version -isnot [string] -or $state.phase -cne 'ready' -or $state.plugin.version -cne $want) { throw "activation verdict failed: expected version $want and phase ready" }
    if (-not $state.dsh -or $state.dsh.ok -isnot [bool] -or $state.dsh.ok -ne $true) { throw 'DSH compatibility check failed' }
}
function Verify-Activation($want) {
    $listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, 0); $listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()
    $log = Join-Path $Logs 'verify.log'; $saved = $env:DSH_HOME; $env:DSH_HOME = $HomeDir
    try { $p = Start-OwnedProcess $NodeExe @($DshBin,'--profile',$Profile,'--host','127.0.0.1','--port',[string]$port,'--no-open') $log } finally { $env:DSH_HOME = $saved }
    try {
        $token = $null; $deadline = [DateTime]::UtcNow.AddSeconds(180); $next = [DateTime]::UtcNow.AddSeconds(10)
        while ([DateTime]::UtcNow -lt $deadline) {
            if ($p.HasExited) { throw "verifier exited before activation; log: $log" }
            $text = Get-Content -LiteralPath $log -Raw -EA SilentlyContinue
            if ($text -match 'token=([A-Za-z0-9_-]+)') { $token = $Matches[1]; break }
            if ([DateTime]::UtcNow -ge $next) { Note ("{0:HH:mm:ss} waiting for activation token; log: {1}" -f [DateTime]::UtcNow,$log); $next = [DateTime]::UtcNow.AddSeconds(10) }; Start-Sleep -Milliseconds 100
        }
        if (-not $token) { throw "activation token deadline exceeded; log: $log" }
        $session = $null; Invoke-WebRequest -Uri "http://127.0.0.1:$port/?token=$token" -UseBasicParsing -SessionVariable session -TimeoutSec 10 | Out-Null
        $deadline = [DateTime]::UtcNow.AddSeconds(30)
        do {
            $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$port/verme-gate/api/state" -UseBasicParsing -WebSession $session -TimeoutSec 5
            $state = $resp.Content | ConvertFrom-Json
            if ($state.phase -eq 'ready' -or $state.phase -eq 'failed' -or ($state.dsh -and $state.dsh.ok -eq $false)) { break }; Start-Sleep -Milliseconds 200
        } while ([DateTime]::UtcNow -lt $deadline)
        Assert-ActivationState $state $want; Note 'activation confirmed: expected version, compatibility, phase ready'
        # Живой маршрут апдейтера — доказательство, что второй bundle комплекта тоже загрузился.
        $updaterCode = 0
        try { $health = Invoke-WebRequest -Uri "http://127.0.0.1:$port/verme-updater/api/health" -UseBasicParsing -WebSession $session -TimeoutSec 5; $updaterCode = [int]$health.StatusCode }
        catch { $response = $_.Exception.Response; if ($response) { $updaterCode = [int]$response.StatusCode } }
        if ($updaterCode -ne 200) { throw "апдейтер не отвечает на /verme-updater/api/health (HTTP $updaterCode); лог: $log" }
        Note 'апдейтер отвечает: /verme-updater/api/health HTTP 200'
    } finally { Stop-OwnedProcess $p }
}
# Второй bundle комплекта: verme-updater ставится тем же штатным путём (dsh plugin add)
# и проверяется так же, как gate — версия на диске, entrypoint, активация в
# dsh.profile.bundles. Падение апдейтера откатывает установку: молча оставить
# половину комплекта нельзя.
function Invoke-UpdaterChange {
    $want = $MF['updater.version']; $log = Join-Path $Logs 'updater.log'
    $prev = Get-InstalledVersion 'verme-updater'; $listed = Test-BundleListed 'verme-updater'
    $skip = $false
    if ($prev) {
        $cmp = Compare-VersionText $prev $want
        if ($cmp -gt 0) {
            Note "апдейтер $prev новее опубликованного $want; понижение запрещено"
            $skip = $true
        } elseif ($cmp -eq 0 -and $listed -and -not $Repair -and -not $Update) {
            Note "апдейтер $prev уже актуален — переустановка не нужна"
            $skip = $true
        } else { Note "апдейтер: $prev → $want" }
    }
    if (-not $skip) {
        Step "Установка апдейтера $want (dsh plugin add)"
        if ($prev -and -not $listed) {
            Note "снимаю неактивную зависимость апдейтера $prev, чтобы add записал активацию"
            if ((Invoke-Dsh @('plugin','--profile',$Profile,'remove','verme-updater') (Join-Path $Logs 'updater-remove.log')) -ne 0) { throw 'не удалось снять неактивную зависимость апдейтера' }
        }
        Note "установка через pnpm; подробный лог: $log"
        if ((Invoke-Dsh @('plugin','--profile',$Profile,'add',$UpdaterTarball) $log) -ne 0) { throw "plugin add апдейтера завершился ошибкой; установка откатывается — устраните причину ($log) и повторите запуск" }
        if (-not (Test-Path -LiteralPath (Join-Path $ProfileDir 'node_modules/verme-updater/package.json'))) { throw 'апдейтер не установлен' }
        if (-not (Test-Path -LiteralPath (Join-Path $ProfileDir 'node_modules/verme-updater/index.js'))) { throw 'апдейтер установлен без entrypoint' }
        if (-not (Test-BundleListed 'verme-updater')) { throw 'апдейтер не активирован в dsh.profile.bundles' }
        Note 'активация записана: verme-updater в dsh.profile.bundles'
    }
    $installed = Get-InstalledVersion 'verme-updater'
    if (-not $skip -and $installed -cne $want) {
        $shown = 'нет'; if ($installed) { $shown = $installed }
        throw "ожидалась версия апдейтера $want, установлена $shown; смотрите $log"
    }
    if ($installed) { Note "в профиле: verme-updater@$installed" }
    $script:InstalledUpdaterVer = $installed
}

function Invoke-ProfileChange {
    $prev = Get-InstalledVersion; $listed = Test-BundleListed
    $newer = $prev -and ([version]$prev -gt [version]$PluginVer)
    $already = $newer -or ($prev -eq $PluginVer -and $listed -and -not $Repair -and -not $Update)
    if ($already) { Invoke-UpdaterChange; Verify-Activation $prev; $script:InstalledVer = $prev; return }
    if (-not $script:Transaction) { Begin-Transaction }
    try {
        # A working bundle stays activated throughout an ordinary update.
        if ($prev -and -not $listed) { if ((Invoke-Dsh @('plugin','--profile',$Profile,'remove','verme-gate') (Join-Path $Logs 'plugin-remove.log')) -ne 0) { throw 'inactive package removal failed' } }
        if ((Invoke-Dsh @('plugin','--profile',$Profile,'add',$Tarball) (Join-Path $Logs 'plugin.log')) -ne 0) { throw 'plugin add failed' }
        if ((Get-InstalledVersion) -cne $PluginVer -or -not (Test-BundleListed)) { throw 'installed package or bundle does not match requested plugin' }
        Invoke-UpdaterChange
        Verify-Activation $PluginVer; $script:InstalledVer = $PluginVer
    } catch { Stop-AllOwnedProcesses; Restore-Transaction; throw }
}
function Test-PluginAbsent {
    $names = @('verme-gate','verme-updater')
    foreach ($name in $names) {
        $module = Join-Path $ProfileDir "node_modules/$name"
        try { $null = Get-Item -LiteralPath $module -Force -ErrorAction Stop; return $false }
        catch [System.Management.Automation.ItemNotFoundException] { }
    }
    $file = Join-Path $ProfileDir 'package.json'
    if (-not (Test-Path -LiteralPath $file)) { return $true }
    $package = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
    if ($package -isnot [pscustomobject]) { throw 'cannot confirm uninstall: invalid profile package' }
    foreach ($name in $names) { if (@($package.dsh.profile.bundles) -contains $name) { return $false } }
    foreach ($field in @('dependencies','devDependencies','optionalDependencies')) {
        $declarations = $package.$field
        if ($null -ne $declarations) {
            if ($declarations -isnot [pscustomobject]) { throw "cannot confirm uninstall: invalid $field" }
            foreach ($name in $names) { if ($declarations.PSObject.Properties[$name]) { return $false } }
        }
    }
    return $true
}
function Invoke-Uninstall {
    if ($Purge -and -not $Yes) { throw 'Purge requires Yes' }
    $ovl = Get-OverlayArtifacts $HomeDir
    if (@($ovl).Count) { throw 'legacy overlay remains; remove it manually before uninstall' }
    $absent = Test-PluginAbsent
    if (-not $absent -and -not (Test-Path -LiteralPath $DshBin)) { throw 'cannot confirm uninstall without DSH runtime' }
    Begin-Transaction
    try {
        if (-not $absent) {
            # Сначала апдейтер: он не должен пережить снятие gate, за которым следит.
            foreach ($name in @('verme-updater','verme-gate')) {
                if ((Invoke-Dsh @('plugin','--profile',$Profile,'remove',$name) (Join-Path $Logs 'plugin-remove.log')) -ne 0) { throw "remove $name завершился ошибкой; установка сохранена" }
            }
            if (-not (Test-PluginAbsent)) { throw 'remove не удалил пакет/активацию; установка сохранена' }
        }
        foreach ($file in @('verme-gate.cmd','dsh.cmd','pnpm.cmd')) { Remove-OwnedTree (Join-Path $BinDir $file) }; Remove-OwnedTree $StateF
        Complete-Transaction
    } catch { Stop-AllOwnedProcesses; Restore-Transaction; throw }
    Say 'plugins removed; packages and activation absence confirmed'
    if ($Purge) {
        # Keep the lock inode, homes, stores, sessions, and unrelated user data.
        foreach ($p in @($Cache,$Tools,$Releases,$Logs,$BinDir)) { Remove-OwnedTree $p }
        Remove-OwnedTree (Join-Path $Root 'manifest.txt')
        Say 'managed tools and caches purged; home, sessions, stores, lock and unrelated files retained'
    }
}
function ConvertTo-CmdPath([string]$Value) { return $Value.Replace('%','%%') }
function Write-Launchers {
    $node = ConvertTo-CmdPath $NodeExe; $dsh = ConvertTo-CmdPath $DshBin
    $homePath = ConvertTo-CmdPath $HomeDir; $binPath = ConvertTo-CmdPath $BinDir
    $tmpPath = ConvertTo-CmdPath $TmpDir; $nodeDir = ConvertTo-CmdPath (Join-Path $Tools 'node/current')
    $cachePath = ConvertTo-CmdPath (Join-Path $Cache 'npm')
    $store = $DshStore; if (-not $store) { $store = Join-Path $Root 'store' }
    $store = ConvertTo-CmdPath $store
    $portFile = ConvertTo-CmdPath (Join-Path $Cache 'port.txt')
    $portScript = ConvertTo-CmdPath (Join-Path $BinDir 'free-port.js')
    $freePortJs = @'
const fs = require('fs'), net = require('net');
function probe(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(null));
    server.listen(port, '127.0.0.1', () => {
      const chosen = server.address().port;
      server.close(() => resolve(chosen));
    });
  });
}
(async () => {
  const port = (await probe(3080)) || (await probe(0));
  if (process.argv[2]) fs.writeFileSync(process.argv[2], String(port));
  console.log(port);
})();
'@
    Write-AtomicText (Join-Path $BinDir 'free-port.js') $freePortJs
    $common = @('@echo off','setlocal DisableDelayedExpansion','chcp 65001 >nul', ('set "DSH_HOME={0}"' -f $homePath), ('set "PATH={0};{1};%PATH%"' -f $nodeDir,$binPath))
    $lines = $common + @(
        ('set "TMPDIR={0}"' -f $tmpPath), ('set "TEMP={0}"' -f $tmpPath),
        ('set "npm_config_cache={0}"' -f $cachePath), ('set "npm_config_store_dir={0}"' -f $store),
        'set "VGPORT="', 'if "%~1"=="" (',
        ('  "{0}" "{1}" "{2}" >nul 2>nul' -f $node,$portScript,$portFile),
        ('  if exist "{0}" set /p VGPORT=<"{0}"' -f $portFile), ')', 'if defined VGPORT (',
        ('  "{0}" "{1}" --profile "{2}" --port %VGPORT%' -f $node,$dsh,$Profile), ') else (',
        ('  "{0}" "{1}" --profile "{2}" %*' -f $node,$dsh,$Profile), ')',
        'set "RC=%ERRORLEVEL%"', 'if not "%RC%"=="0" (', '  echo DSH failed with exit code %RC%.', '  pause', ')', 'exit /b %RC%'
    )
    Write-AtomicText (Join-Path $BinDir 'verme-gate.cmd') (($lines -join [Environment]::NewLine) + [Environment]::NewLine)
    Write-AtomicText (Join-Path $BinDir 'dsh.cmd') ((($common + ('"{0}" "{1}" %*' -f $node,$dsh)) -join [Environment]::NewLine) + [Environment]::NewLine)
    Write-AtomicText $StateF ((@("ROOT=$Root", "HOME_DIR=$HomeDir", "PROFILE=$Profile", "PLUGIN=$InstalledVer", "UPDATER=$InstalledUpdaterVer", "NODE=$($MF['node.version'])", "PNPM=$($MF['pnpm.version'])", "DSH=$($MF['dsh.version'])", "BASE=$Base") -join [Environment]::NewLine) + [Environment]::NewLine)
    if (Test-Windows) {
        try {
            $desktop = [Environment]::GetFolderPath('Desktop')
            if ($desktop -and (Test-Path -LiteralPath $desktop)) {
                $shell = New-Object -ComObject WScript.Shell
                $shortcut = $shell.CreateShortcut((Join-Path $desktop 'verme-gate.lnk'))
                $shortcut.TargetPath = Join-Path $BinDir 'verme-gate.cmd'; $shortcut.WorkingDirectory = $BinDir
                $shortcut.Description = 'verme-gate'; $shortcut.Save()
            }
        } catch { Warn ('desktop shortcut was not created: ' + $_.Exception.Message) }
    }
}

$RootLock = $null; $ProfileLock = $null; $RunDir = $null; $script:Transaction = $null; $script:OwnedProcesses = @(); $exitCode = 0
try {
    if (-not $Root) {
        if ($env:LOCALAPPDATA) { $Root = Join-Path $env:LOCALAPPDATA 'verme-gate' } elseif ($env:USERPROFILE) { $Root = Join-Path $env:USERPROFILE 'verme-gate' } else { throw 'Root is required' }
    }
    $Root = [IO.Path]::GetFullPath($Root).TrimEnd([IO.Path]::DirectorySeparatorChar)
    if (-not $Root -or $Root -eq [IO.Path]::GetPathRoot($Root) -or $Root -eq $env:USERPROFILE) { throw 'unsafe installation root' }
    if ($Profile -notmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$') { throw 'invalid profile name' }; Assert-NoReparse $Root
    if (-not (Test-Path -LiteralPath $Root)) { New-PrivateDirectory $Root }
    $RootLock = Enter-InstallerLock (Join-Path $Root '.installer.lock')
    $Cache = Join-Path $Root 'cache'; $TmpDir = Join-Path $Root 'tmp'; $Tools = Join-Path $Root 'tools'
    $Releases = Join-Path $Root 'releases'; $Logs = Join-Path $Root 'logs'; $BinDir = Join-Path $Root 'bin'
    $StateF = Join-Path $Root 'verme-gate.state'
    foreach ($p in @($Cache,$TmpDir,$Releases,$Logs,$BinDir)) { Assert-PlainTree $p }
    foreach ($p in @($Tools,$Cache,$TmpDir,$Releases,$Logs,$BinDir)) {
        Assert-NoReparse $p
        New-Item -ItemType Directory -Path $p -Force | Out-Null
    }
    foreach ($name in @('node','pnpm','dsh')) { Assert-CurrentTarget $name }
    $RunDir = Join-Path $TmpDir ('run-' + [Guid]::NewGuid().ToString('N'))
    New-PrivateDirectory $RunDir
    $KitDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }; $JournalPath = Join-Path $Root 'transaction.json'
    Assert-NoReparse $JournalPath
    switch ($DshHome) {
        'isolated' { $HomeDir = Join-Path $Root 'home/.dsh'; $DshStore = Join-Path $Root 'store' }
        'existing' {
            if ($env:DSH_HOME) {
                if (-not (Test-Path -LiteralPath $env:DSH_HOME -PathType Container)) { throw 'explicit DSH_HOME does not exist' }
                $HomeDir = [IO.Path]::GetFullPath($env:DSH_HOME)
            } else {
                $HomeDir = $null
                foreach ($name in @('.dsh-021','.dsh')) {
                    $candidate = Join-Path $env:USERPROFILE $name
                    if (Test-Path -LiteralPath $candidate -PathType Container) { $HomeDir = $candidate; break }
                }
                if (-not $HomeDir) { throw 'existing DSH home not found; use an isolated home' }
            }
        }
        default { $HomeDir = [IO.Path]::GetFullPath($DshHome) }
    }
    $ProfileDir = Join-Path $HomeDir "profiles/$Profile"
    Assert-NoReparse $ProfileDir
    $profileBoundary = [IO.Path]::GetFullPath($ProfileDir).TrimEnd([IO.Path]::DirectorySeparatorChar)
    $pathComparison = if (Test-Windows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
    if ($Root.Equals($profileBoundary, $pathComparison) -or $Root.StartsWith($profileBoundary + [IO.Path]::DirectorySeparatorChar, $pathComparison)) { throw "installation root must not be inside the target profile" }
    $ProfileMarker = Join-Path (Split-Path $ProfileDir -Parent) ('.verme-gate-' + $Profile + '.transaction')
    Assert-NoReparse $ProfileMarker; Assert-NoReparse $StateF
    if ($DryRun -or $Check) {
        if ((Test-Path -LiteralPath $JournalPath) -or (Test-Path -LiteralPath $ProfileMarker)) { throw 'uncertain transaction requires recovery without DryRun/Check' }
        if (-not $Uninstall) {
            $MF = Get-InstallerManifest
            foreach ($what in @('plugin','updater')) {
                $name = $MF["$what.file"]
                $cached = Join-Path $Releases ($MF["$what.version"] + '/' + $name)
                $candidate = Find-VerifiedReleaseArchive $cached (Join-Path $KitDir $name) $MF["$what.sha256"] $what -CheckOnly
                if (-not $candidate -and $Offline) { throw "offline: $what archive is not cached" }
            }
            Note ("поставил бы плагин " + $MF['plugin.version'] + " и апдейтер " + $MF['updater.version'] + " в дом " + $HomeDir + ", профиль " + $Profile)
        }
        Say 'dry-run/check: manifest and paths validated; installation unchanged'
    } else {
        Repair-LegacyAcl $Root
        New-Item -ItemType Directory -Path (Split-Path $ProfileDir -Parent) -Force | Out-Null
        $ProfileLock = Enter-InstallerLock (Join-Path (Split-Path $ProfileDir -Parent) ('.verme-gate-' + $Profile + '.lock'))
        Recover-Transaction
        if ($DshHome -ne 'isolated') { $DshStore = Get-HomeStore $HomeDir }
        $NodeExe = Join-Path $Tools 'node/current/node.exe'
        $DshBin = Join-Path $Tools 'dsh/current/node_modules/@deepseek-ai/dsh/lib/bin.js'
        $env:TMPDIR = $RunDir; $env:TEMP = $RunDir; $env:TMP = $RunDir
        $env:npm_config_cache = Join-Path $Cache 'npm'; $env:npm_config_prefix = ''; $env:PNPM_HOME = Join-Path $Tools 'pnpm'
        if ($Offline) {
            $env:npm_config_offline = 'true'; $env:npm_config_prefer_offline = 'true'
            $env:npm_config_update_notifier = 'false'; $env:npm_config_ignore_scripts = 'true'
        }
        if ($Uninstall) { Invoke-Uninstall }
        else {
            $MF = Get-InstallerManifest
            $ovl = Get-OverlayArtifacts $HomeDir
            if (@($ovl).Count) { Show-OverlayArtifacts $ovl; throw 'legacy overlay remains; remove manually' }
            $mods = Join-Path $ProfileDir 'node_modules/.modules.yaml'
            if (Test-Path -LiteralPath $mods) {
                $match = Select-String -LiteralPath $mods -Pattern 'packageManager": "pnpm@([^"]+)"' | Select-Object -First 1
                if ($match -and ($match.Matches[0].Groups[1].Value.Split('.')[0] -ne $MF['pnpm.version'].Split('.')[0])) { throw 'profile pnpm major version differs; use an isolated home' }
            }
            $PluginVer = $MF['plugin.version']; $UpdaterVer = $MF['updater.version']
            $Tarball = Get-ReleaseArchive 'plugin'
            $UpdaterTarball = Get-ReleaseArchive 'updater'
            Begin-Transaction
            Ensure-Node; Ensure-Pnpm; Ensure-Dsh
            Invoke-ProfileChange
            Write-Launchers
            Write-AtomicText (Join-Path $Root 'manifest.txt') $script:ManifestContents
            Complete-Transaction
            Say "installed verme-gate@$InstalledVer; profile=$Profile; home=$HomeDir"
            Say "апдейтер verme-updater@$InstalledUpdaterVer (страница /verme-updater)"
        }
    }
} catch { Warn $_.Exception.Message; Note $_.ScriptStackTrace; $exitCode = 1 }
finally {
    try { Stop-AllOwnedProcesses; if ($script:Transaction) { Restore-Transaction } }
    catch { Warn ("cleanup/recovery incomplete; journal retained: " + $_.Exception.Message); $exitCode = 1 }
    if ($RunDir) { Remove-OwnedTree $RunDir }
    if ($ProfileLock) { $ProfileLock.Dispose() }
    if ($RootLock) { $RootLock.Dispose() }
}
exit $exitCode
