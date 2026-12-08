<#
  support.ps1 - диагностический архив verme-gate для удалённой поддержки.

  Что делает: читает установку verme-gate и складывает версии, состояние, логи, конфиги
  профиля и ответы локальных маршрутов в один zip. Ничего не устанавливает, не меняет,
  никуда не отправляет - готовый архив человек передаёт поддержке сам.

  Чего в архиве нет: файла секретов (.credentials.yaml), ключа LiteLLM, токенов DSH,
  переписки (sessions/), вложений (attachments/), переменных окружения.
  Строки, похожие на секреты, вырезаются из логов и конфигов.

  Запуск:
    powershell -ExecutionPolicy Bypass -File .\support.ps1
    powershell -ExecutionPolicy Bypass -File .\support.ps1 -Yes                # согласие уже дано
    powershell -ExecutionPolicy Bypass -File .\support.ps1 -Root "C:\Users\<user>\AppData\Local\verme-gate"
    powershell -ExecutionPolicy Bypass -File .\support.ps1 -NoCheck -NoHttp   # без сети
#>
[CmdletBinding()]
param(
    [string]$Root = $env:VERME_GATE_ROOT,
    [string]$Out,
    [string]$KitDir = $PSScriptRoot,
    [switch]$Yes,
    [switch]$NoCheck,
    [switch]$NoHttp,
    [int]$MaxLogBytes = 2000000,
    [int]$Port = 0
)

$ErrorActionPreference = 'Stop'
$NL = [Environment]::NewLine
$script:Problems = New-Object System.Collections.ArrayList

function Write-Step([string]$Text) { Write-Host ('== ' + $Text) }
function Write-Note([string]$Text) { Write-Host ('   ' + $Text) }
function Add-Problem([string]$Text) { [void]$script:Problems.Add($Text); Write-Host ('   [проблема] ' + $Text) }

$script:Redactions = @(
    @{ P = '(?i)(token=)[A-Za-z0-9_\-\.]+'; R = '$1<redacted>' },
    @{ P = '(?i)sk-[A-Za-z0-9_\-]{4,}'; R = '<redacted-key>' },
    @{ P = '(?i)(bearer\s+)[A-Za-z0-9_\-\.]+'; R = '$1<redacted>' },
    @{ P = '(?i)((?:api[_-]?key|apikey|secret|password|passwd|credential)s?\s*[:=]\s*)("[^"]*"|''[^'']*''|[^\s,;}]+)'; R = '$1<redacted>' },
    @{ P = '(?i)(LITELLM_API_KEY\s*[:=]\s*)\S+'; R = '$1<redacted>' },
    @{ P = '(?i)(MCP_ACCESS_[A-Z0-9_]*\s*[:=]\s*)\S+'; R = '$1<redacted>' },
    @{ P = '(?i)([?&](?:key|api_key|access_token|token)=)[^&\s]+'; R = '$1<redacted>' }
)

function Protect-Text([string]$Text) {
    if ([string]::IsNullOrEmpty($Text)) { return $Text }
    foreach ($r in $script:Redactions) { $Text = [regex]::Replace($Text, $r.P, $r.R) }
    return $Text
}

function Save-Text([string]$Relative, [string]$Text) {
    $dst = Join-Path $script:Work $Relative
    $dir = Split-Path -Path $dst -Parent
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    [IO.File]::WriteAllText($dst, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

function Copy-Redacted([string]$Source, [string]$Relative) {
    try {
        $text = [IO.File]::ReadAllText($Source)
        if ($text.Length -gt $script:MaxLogBytes) {
            $text = '# файл обрезан: показаны последние ' + $script:MaxLogBytes + ' символов' + $NL + $text.Substring($text.Length - $script:MaxLogBytes)
        }
        Save-Text $Relative (Protect-Text $text)
    } catch {
        Add-Problem ('не удалось прочитать ' + $Source + ': ' + $_.Exception.Message)
    }
}

function Find-InstallRoot([string]$Explicit) {
    $candidates = New-Object System.Collections.ArrayList
    if ($Explicit) { [void]$candidates.Add($Explicit) }
    if ($env:LOCALAPPDATA) { [void]$candidates.Add((Join-Path $env:LOCALAPPDATA 'verme-gate')) }
    if ($env:USERPROFILE) { [void]$candidates.Add((Join-Path $env:USERPROFILE 'verme-gate')) }
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath (Join-Path $c 'verme-gate.state'))) { return [IO.Path]::GetFullPath($c) }
    }
    return $null
}

function Get-StateValue([string[]]$Lines, [string]$Key) {
    foreach ($l in $Lines) { if ($l -like ($Key + '=*')) { return $l.Substring($Key.Length + 1) } }
    return ''
}

function Get-FreeSpaceGb([string]$Path) {
    try {
        $drive = New-Object IO.DriveInfo ([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Path)))
        return [math]::Round($drive.AvailableFreeSpace / 1GB, 2)
    } catch { return 'неизвестно' }
}

function Test-Route([string]$Url) {
    $code = 0; $detail = ''
    try {
        $r = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 5 -MaximumRedirection 0 -ErrorAction Stop
        $code = [int]$r.StatusCode
    } catch {
        $resp = $_.Exception.Response
        if ($resp) { try { $code = [int]$resp.StatusCode } catch { $code = -1 } } else { $code = -1 }
        $detail = $_.Exception.Message
    }
    return ('{0} -> HTTP {1} {2}' -f $Url, $code, $detail).TrimEnd()
}

function Test-Remote([string]$Url) {
    try {
        $r = Invoke-WebRequest -Uri $Url -Method Head -UseBasicParsing -TimeoutSec 8 -MaximumRedirection 0 -ErrorAction Stop
        return ('{0} -> прямое соединение: HTTP {1}' -f $Url, [int]$r.StatusCode)
    } catch {
        return ('{0} -> прямое соединение: ошибка: {1}' -f $Url, $_.Exception.Message)
    }
}

# --- 1. Где установка -------------------------------------------------------
$installRoot = Find-InstallRoot $Root
if (-not $installRoot) {
    Write-Host 'Установка verme-gate не найдена.'
    Write-Host 'Искал: LOCALAPPDATA\verme-gate и USERPROFILE\verme-gate (файл verme-gate.state).'
    Write-Host 'Если каталог другой - укажите его: -Root "C:\путь\verme-gate"'
    exit 2
}
$Root = $installRoot
if (-not $Out) { $Out = Join-Path $Root 'support' }
if (-not (Test-Path -LiteralPath $Out)) { New-Item -ItemType Directory -Path $Out -Force | Out-Null }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$zipPath = Join-Path $Out ('verme-gate-support-' + $env:COMPUTERNAME + '-' + $stamp + '.zip')

# --- 2. Согласие ------------------------------------------------------------
if (-not $Yes) {
    Write-Host ''
    Write-Host 'Диагностический архив verme-gate для поддержки.'
    Write-Host 'Скрипт ничего не устанавливает, не меняет и никуда не отправляет.'
    Write-Host ''
    Write-Host 'В архив попадут:'
    Write-Host '  - версии Windows/PowerShell, node/pnpm/DSH из установки;'
    Write-Host '  - verme-gate.state и версии плагина/апдейтера;'
    Write-Host '  - логи установки и проверки (logs/), конфиги профиля (cordis.patch.yml, package.json);'
    Write-Host '  - коды ответов локальных веб-маршрутов DSH и доступность раздачи по сети;'
    Write-Host '  - результат read-only проверки install.ps1 -Check (если файл рядом).'
    Write-Host ''
    Write-Host 'В архив НЕ попадут: ключ LiteLLM, файл .credentials.yaml, токены,'
    Write-Host 'переписка (sessions/), вложения (attachments/), переменные окружения.'
    Write-Host 'Похожие на секреты строки вырезаются из логов и конфигов.'
    Write-Host ''
    Write-Host ('Архив будет здесь: ' + $zipPath)
    Write-Host 'Передать его поддержке нужно вручную.'
    Write-Host ''
    $answer = Read-Host 'Продолжить? Введите "да" и Enter'
    if ($answer -notmatch '^(да|yes|y)$') { Write-Host 'Отменено, ничего не собрано.'; exit 3 }
}

# --- 3. Рабочий каталог -----------------------------------------------------
$script:Work = Join-Path ([IO.Path]::GetTempPath()) ('vgsupport-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $script:Work -Force | Out-Null
try {
    Write-Step ('Установка: ' + $Root)

    $stateFile = Join-Path $Root 'verme-gate.state'
    $stateLines = @()
    if (Test-Path -LiteralPath $stateFile) { $stateLines = [IO.File]::ReadAllLines($stateFile) }
    $homeDir = Get-StateValue $stateLines 'HOME_DIR'
    $profile = Get-StateValue $stateLines 'PROFILE'
    if (-not $profile) { $profile = 'web' }

    # --- 4. Система ---
    Write-Step 'Система'
    $sys = New-Object System.Collections.ArrayList
    [void]$sys.Add('время: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'))
    [void]$sys.Add('компьютер: ' + $env:COMPUTERNAME + '; пользователь: ' + $env:USERNAME)
    [void]$sys.Add('PowerShell: ' + $PSVersionTable.PSVersion.ToString())
    if (Get-Command Get-CimInstance -ErrorAction SilentlyContinue) {
        try {
            $os = Get-CimInstance Win32_OperatingSystem
            [void]$sys.Add('ОС: ' + $os.Caption + ' ' + $os.Version + ' build ' + $os.BuildNumber)
            [void]$sys.Add('свободно ОЗУ, МБ: ' + [math]::Round($os.FreePhysicalMemory / 1KB))
        } catch { Add-Problem ('не удалось прочитать Win32_OperatingSystem: ' + $_.Exception.Message) }
    }
    [void]$sys.Add('свободно на диске установки, ГБ: ' + (Get-FreeSpaceGb $Root))
    [void]$sys.Add('каталог установки: ' + $Root)
    Save-Text 'system.txt' ($sys -join $NL)

    # --- 5. Состояние установки ---
    Write-Step 'Состояние установки'
    if (Test-Path -LiteralPath $stateFile) { Copy-Redacted $stateFile 'install/verme-gate.state' } else { Add-Problem 'нет файла verme-gate.state' }
    foreach ($n in @('transaction.json', 'manifest.txt', 'SHA256SUMS')) {
        $p = Join-Path $Root $n
        if (Test-Path -LiteralPath $p) { Copy-Redacted $p ('install/' + $n) }
    }
    $versions = New-Object System.Collections.ArrayList
    if (Test-Path -LiteralPath $stateFile) { [void]$versions.Add('state: ' + ((Get-Content -LiteralPath $stateFile -Raw) -replace ([Environment]::NewLine), ' | ')) }
    if ($homeDir) {
        $profileDir = Join-Path $homeDir ('profiles/' + $profile)
        foreach ($pkg in @('verme-gate', 'verme-updater')) {
            $pj = Join-Path $profileDir ('node_modules/' + $pkg + '/package.json')
            if (Test-Path -LiteralPath $pj) {
                try { $j = Get-Content -LiteralPath $pj -Raw | ConvertFrom-Json; [void]$versions.Add($pkg + ': ' + $j.version) }
                catch { Add-Problem ('не удалось прочитать ' + $pj) }
            } else { [void]$versions.Add($pkg + ': пакет не найден в ' + $profileDir) }
        }
        $pkgs = Join-Path $profileDir 'package.json'
        if (Test-Path -LiteralPath $pkgs) {
            try {
                $j = Get-Content -LiteralPath $pkgs -Raw | ConvertFrom-Json
                $bundles = @()
                if ($j.dsh -and $j.dsh.profile -and $j.dsh.profile.bundles) { $bundles = @($j.dsh.profile.bundles) }
                [void]$versions.Add('bundles: ' + ($bundles -join ', '))
                if ($j.dependencies) { [void]$versions.Add('dependencies: ' + (($j.dependencies.PSObject.Properties | ForEach-Object { $_.Name + '@' + $_.Value }) -join ', ')) }
            } catch { Add-Problem ('не удалось прочитать ' + $pkgs) }
        }
    } else { Add-Problem 'в verme-gate.state нет HOME_DIR' }
    Save-Text 'versions.txt' ($versions -join $NL)

    # --- 6. Логи ---
    Write-Step 'Логи'
    $logsDir = Join-Path $Root 'logs'
    if (Test-Path -LiteralPath $logsDir) {
        $logFiles = @(Get-ChildItem -LiteralPath $logsDir -File -Recurse -ErrorAction SilentlyContinue)
        foreach ($f in $logFiles) {
            $rel = $f.FullName.Substring($logsDir.Length).TrimStart('\', '/')
            Copy-Redacted $f.FullName ('logs/' + $rel)
        }
        Write-Note ('' + $logFiles.Count + ' файл(ов)')
    } else { Add-Problem 'нет каталога logs' }

    # --- 7. Конфиги профиля (без секретов) ---
    Write-Step 'Конфиги'
    if ($homeDir) {
        $cfg = @(
            @{ P = (Join-Path $homeDir 'cordis.patch.yml'); R = 'config/home-cordis.patch.yml' },
            @{ P = (Join-Path $homeDir ('profiles/' + $profile + '/cordis.patch.yml')); R = 'config/profile-cordis.patch.yml' },
            @{ P = (Join-Path $homeDir ('profiles/' + $profile + '/package.json')); R = 'config/profile-package.json' }
        )
        foreach ($c in $cfg) { if (Test-Path -LiteralPath $c.P) { Copy-Redacted $c.P $c.R } }
    }
    $portFile = Join-Path $Root 'cache/port.txt'
    if (Test-Path -LiteralPath $portFile) { Copy-Redacted $portFile 'install/port.txt' }
    $layout = New-Object System.Collections.ArrayList
    [void]$layout.Add('верхний уровень каталога установки:')
    foreach ($d in Get-ChildItem -LiteralPath $Root -Force -ErrorAction SilentlyContinue) { [void]$layout.Add('  ' + $d.Name) }
    Save-Text 'layout.txt' ($layout -join $NL)

    # --- 8. Локальные маршруты ---
    if (-not $NoHttp) {
        Write-Step 'Локальные маршруты'
        $http = New-Object System.Collections.ArrayList
        $p = $Port
        if ($p -le 0 -and (Test-Path -LiteralPath $portFile)) { $p = [int]((Get-Content -LiteralPath $portFile -Raw).Trim()) }
        if ($p -le 0) { $p = 3080 }
        [void]$http.Add('порт: ' + $p)
        foreach ($path in @('/', '/verme-gate', '/verme-gate/api/state', '/verme-gate/api/update', '/verme-updater/api/health')) {
            [void]$http.Add((Test-Route ('http://127.0.0.1:' + $p + $path)))
        }
        [void]$http.Add((Test-Remote 'https://ai-labs.verme.ru/dsh-verme-gate/dsh/manifest.txt'))
        Save-Text 'http.txt' ($http -join $NL)
    }

    # --- 9. Процессы ---
    Write-Step 'Процессы'
    $procs = New-Object System.Collections.ArrayList
    if (Get-Command Get-CimInstance -ErrorAction SilentlyContinue) {
        try {
            foreach ($proc in @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue)) {
                [void]$procs.Add(('pid {0}; запущен {1}; командная строка: {2}' -f $proc.ProcessId, $proc.CreationDate, (Protect-Text ([string]$proc.CommandLine))))
            }
        } catch { Add-Problem ('не удалось перечислить процессы: ' + $_.Exception.Message) }
    }
    if ($procs.Count -eq 0) { [void]$procs.Add('node.exe не запущен') }
    Save-Text 'processes.txt' ($procs -join $NL)

    # --- 10. Read-only проверка установщика ---
    if (-not $NoCheck) {
        $checkScript = Join-Path $KitDir 'install.ps1'
        if (Test-Path -LiteralPath $checkScript) {
            Write-Step 'Проверка install.ps1 -Check (read-only)'
            $checkOut = Join-Path $script:Work 'check.txt'
            $checkErr = Join-Path $script:Work 'check.stderr.txt'
            try {
                $sp = Start-Process -FilePath 'powershell' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $checkScript, '-Check') -RedirectStandardOutput $checkOut -RedirectStandardError $checkErr -PassThru -WindowStyle Hidden
                if (-not $sp.WaitForExit(240000)) { try { $sp.Kill() } catch { } }
                Write-Note ('код возврата: ' + $sp.ExitCode)
            } catch { Add-Problem ('не удалось запустить -Check: ' + $_.Exception.Message) }
        } else { Write-Note 'install.ps1 рядом не найден, -Check пропущен' }
    }

    # --- 11. Сборка архива ---
    Write-Step 'Архив'
    if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory($script:Work, $zipPath, [IO.Compression.CompressionLevel]::Optimal, $false)
    $item = Get-Item -LiteralPath $zipPath
    $sha = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLower()
    Write-Host ''
    Write-Host 'Готово.'
    Write-Host ('  файл:   ' + $zipPath)
    Write-Host ('  размер: ' + [math]::Round($item.Length / 1KB, 1) + ' КБ')
    Write-Host ('  sha256: ' + $sha)
    if ($script:Problems.Count -gt 0) {
        Write-Host ''
        Write-Host 'Не всё удалось собрать:'
        foreach ($x in $script:Problems) { Write-Host ('  - ' + $x) }
    }
    Write-Host ''
    Write-Host 'Передайте этот файл поддержке (почта/чат) и не удаляйте его до конца разбора.'
    exit 0
}
catch {
    Write-Host ''
    Write-Host ('Ошибка: ' + $_.Exception.Message)
    Write-Host ('Где: ' + $_.InvocationInfo.PositionMessage)
    exit 1
}
finally {
    if ($script:Work -and (Test-Path -LiteralPath $script:Work)) { Remove-Item -LiteralPath $script:Work -Recurse -Force -ErrorAction SilentlyContinue }
}
