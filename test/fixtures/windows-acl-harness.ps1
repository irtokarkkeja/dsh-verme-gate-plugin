param([Parameter(Mandatory=$true)][string]$Source)
# Windows ACL contract for the installer: private directories grant the current user, SYSTEM
# (S-1-5-18) and Administrators (S-1-5-32-544); a legacy owner-only root is repaired additively.
# Kept as a fixture so the node test can run it under Windows PowerShell 5.1 and PS7.
$ErrorActionPreference = 'Stop'
$fail = 0
function Check($name, $cond) { if ($cond) { Write-Host ("PASS " + $name) } else { Write-Host ("FAIL " + $name); $script:fail++ } }
function Get-FunctionText([string]$Path, [string]$Name) {
    $pattern = "(?ms)^function\s+" + [regex]::Escape($Name) + "\b[^\r\n]*\{\r?\n.*?^\}"
    $m = [regex]::Match([IO.File]::ReadAllText($Path), $pattern)
    if (-not $m.Success) { throw "function not found: $Name" }
    return $m.Value
}
function Test-Windows { return [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT }
foreach ($fn in @('Assert-NoReparse','Get-SystemFullControlSids','New-PrivateAcl','Save-DirectoryAcl','Read-DirectoryAcl','Test-AclGrantsFullControl','Add-FullControlGrants','New-PrivateDirectory')) {
    . ([scriptblock]::Create((Get-FunctionText $Source $fn)))
}
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$system = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
$admins = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')
$users = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-545')
$root = Join-Path $env:TEMP ('vg-acl-test-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
[IO.Directory]::CreateDirectory($root) | Out-Null
try {
    $legacy = New-Object Security.AccessControl.DirectorySecurity
    $legacy.SetAccessRuleProtection($true, $false)
    $legacy.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($me, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
    [IO.Directory]::SetAccessControl($root, $legacy)
    $child = Join-Path $root 'staging'
    [IO.Directory]::CreateDirectory($child) | Out-Null
    Check 'legacy root lacks SYSTEM' (-not (Test-AclGrantsFullControl (Get-Acl -LiteralPath $root) $system))
    Check 'legacy child lacks SYSTEM' (-not (Test-AclGrantsFullControl (Get-Acl -LiteralPath $child) $system))
    Check 'repair reports a change' ((Add-FullControlGrants $root (Get-SystemFullControlSids)) -eq $true)
    $acl = Get-Acl -LiteralPath $root
    Check 'root grants SYSTEM' (Test-AclGrantsFullControl $acl $system)
    Check 'root grants Administrators' (Test-AclGrantsFullControl $acl $admins)
    Check 'root keeps owner access' (Test-AclGrantsFullControl $acl $me)
    Check 'root stays protected' ($acl.AreAccessRulesProtected)
    Check 'root does not grant Users' (-not (Test-AclGrantsFullControl $acl $users))
    Check 'repair is idempotent' ((Add-FullControlGrants $root (Get-SystemFullControlSids)) -eq $false)
    Check 'child inherits SYSTEM' (Test-AclGrantsFullControl (Get-Acl -LiteralPath $child) $system)
    $fresh = Join-Path $root 'fresh'
    New-PrivateDirectory $fresh
    $freshAcl = Get-Acl -LiteralPath $fresh
    Check 'new directory grants SYSTEM' (Test-AclGrantsFullControl $freshAcl $system)
    Check 'new directory grants Administrators' (Test-AclGrantsFullControl $freshAcl $admins)
    Check 'new directory keeps owner access' (Test-AclGrantsFullControl $freshAcl $me)
    Check 'new directory does not grant Users' (-not (Test-AclGrantsFullControl $freshAcl $users))
    Check 'new directory does not inherit' ($freshAcl.AreAccessRulesProtected)
}
finally { try { [IO.Directory]::Delete($root, $true) } catch { Write-Host ("WARN cleanup: " + $_.Exception.Message) } }
Write-Host ("RESULT failures=" + $fail)
exit $fail
