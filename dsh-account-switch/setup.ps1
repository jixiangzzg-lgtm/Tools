param(
  [switch]$NoPause,
  [switch]$NoElevate
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}
try { chcp 65001 > $null } catch {}

function Write-Step([string]$Text) { Write-Host "  $Text" -ForegroundColor Cyan }
function Write-Ok([string]$Text) { Write-Host "  [OK] $Text" -ForegroundColor Green }
function Write-Warn([string]$Text) { Write-Host "  [!]  $Text" -ForegroundColor Yellow }

# ---- 自提升 ----
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin -and -not $NoElevate) {
  Write-Host ''
  Write-Host '  创建文件软链接需要管理员权限，正在请求提升…' -ForegroundColor Yellow
  $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $PSCommandPath))
  Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $arguments
  exit
}
if (-not $isAdmin) {
  Write-Host '  非管理员模式：优先尝试软链接，失败时自动回退目录 junction。' -ForegroundColor Yellow
}

$root = Split-Path -Parent $PSCommandPath
$userHome = [Environment]::GetFolderPath('UserProfile')
$codexDir = Join-Path $userHome '.codex'
$dshDir = Join-Path $userHome '.dsh'
$linksDir = Join-Path $root 'links'
$dataDir = Join-Path $root 'data'
$backupDir = Join-Path $dataDir 'backups'

Write-Host ''
Write-Host '  DSH 账号切换 · 一次性安装' -ForegroundColor White
Write-Host '  --------------------------------'

# ---- 检查来源 ----
$required = [ordered]@{
  'DSH profile' = Join-Path $dshDir 'profiles\desktop\cordis.patch.yml'
  'DSH 凭据库'  = Join-Path $dshDir '.credentials.yaml'
}
$missing = @()
foreach ($name in $required.Keys) {
  if (Test-Path -LiteralPath $required[$name]) { Write-Ok "$name 存在" }
  else { Write-Warn "$name 缺失：$($required[$name])"; $missing += $name }
}
if ($missing.Count -gt 0) {
  throw "DSH 配置不完整，已中止：$($missing -join '、')"
}

# Codex 是可选来源：迁移到没有安装 Codex 的机器时，只跳过 codex 账号
$codexConfig = Join-Path $codexDir 'config.toml'
$codexAuth = Join-Path $codexDir 'auth.json'
$codexAvailable = (Test-Path -LiteralPath $codexConfig) -and (Test-Path -LiteralPath $codexAuth)
if ($codexAvailable) {
  Write-Ok 'Codex 配置存在（config.toml + auth.json）'
} else {
  Write-Warn '未找到 Codex 配置，将跳过 codex 链接；百炼 / DeepSeek 等账号不受影响'
}

New-Item -ItemType Directory -Path $linksDir -Force | Out-Null
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null

function Test-SameTarget([object]$item, [string]$target) {
  $targets = @($item.Target)
  foreach ($candidate in $targets) {
    if ($candidate -eq $target) { return $true }
  }
  return $false
}

function Get-LinkItem([string]$path) {
  try { return Get-Item -LiteralPath $path -Force -ErrorAction Stop } catch { return $null }
}

function New-FileLink([string]$linkPath, [string]$target) {
  $item = Get-LinkItem $linkPath
  if ($item) {
    if ($item.LinkType -eq 'SymbolicLink') {
      if (Test-SameTarget $item $target) { return $false }
      Remove-Item -LiteralPath $linkPath -Force
    } else {
      # 普通文件占用了链接位（旧版本写入时的产物）：先留档再重建软链接
      $stage = Join-Path $root 'data\backups\orphan'
      New-Item -ItemType Directory -Path $stage -Force | Out-Null
      $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
      Move-Item -LiteralPath $linkPath -Destination (Join-Path $stage ("{0}.{1}" -f $item.Name, $stamp)) -Force
      Write-Warn "$($item.Name) 原是普通文件，已留档到 data\backups\orphan 并重建软链接"
    }
  } elseif (Test-Path -LiteralPath $linkPath) {
    # 从其它机器复制来的失效链接：先删链接再重建
    Remove-Item -LiteralPath $linkPath -Force -ErrorAction SilentlyContinue
  }
  New-Item -ItemType SymbolicLink -Path $linkPath -Target $target | Out-Null
  return $true
}

function New-DirJunction([string]$linkPath, [string]$target) {
  $item = Get-LinkItem $linkPath
  if ($item) {
    if ($item.LinkType -eq 'Junction' -or $item.LinkType -eq 'SymbolicLink') {
      if (Test-SameTarget $item $target) { return $false }
      # 只删链接本身，不动目标内容
      cmd /c rmdir "$linkPath" | Out-Null
    } else {
      throw "目标已存在且不是链接，已跳过：$linkPath"
    }
  } elseif (Test-Path -LiteralPath $linkPath) {
    cmd /c rmdir "$linkPath" | Out-Null
  }
  New-Item -ItemType Junction -Path $linkPath -Target $target | Out-Null
  return $true
}

$symlinkFailed = $false
$fileLinks = @()
if ($codexAvailable) {
  $fileLinks += @{ Name = 'codex-config.toml'; Target = $codexConfig }
  $fileLinks += @{ Name = 'codex-auth.json'; Target = $codexAuth }
}
$fileLinks += @{ Name = 'dsh-credentials.yaml'; Target = (Join-Path $dshDir '.credentials.yaml') }

Write-Host ''
Write-Step '创建单文件软链接…'
try {
  foreach ($link in $fileLinks) {
    if (New-FileLink (Join-Path $linksDir $link.Name) $link.Target) { Write-Ok $link.Name } else { Write-Ok "$($link.Name)（已存在）" }
  }
} catch {
  $symlinkFailed = $true
  Write-Warn "软件链接创建失败：$($_.Exception.Message)"
  Write-Warn '改用目录 junction 回退（功能等价，链接粒度更粗）。'
  # 清理可能已创建的部分单文件链接，统一走目录 junction
  foreach ($link in $fileLinks) {
    $partial = Join-Path $linksDir $link.Name
    if (Test-Path -LiteralPath $partial) {
      $partialItem = Get-Item -LiteralPath $partial -Force
      if ($partialItem.LinkType -eq 'SymbolicLink') { Remove-Item -LiteralPath $partial -Force }
    }
  }
}

Write-Host ''
Write-Step '创建 profile 目录链接…'
try {
  if ($symlinkFailed) {
    $oldProfile = Join-Path $linksDir 'dsh-profile'
    if (Test-Path -LiteralPath $oldProfile) {
      $oldItem = Get-Item -LiteralPath $oldProfile -Force
      if ($oldItem.LinkType -eq 'Junction' -or $oldItem.LinkType -eq 'SymbolicLink') { cmd /c rmdir "$oldProfile" | Out-Null }
    }
    if (New-DirJunction (Join-Path $linksDir 'dsh-home') $dshDir) { Write-Ok 'dsh-home → .dsh' } else { Write-Ok 'dsh-home（已存在）' }
    if ($codexAvailable) {
      if (New-DirJunction (Join-Path $linksDir 'codex-home') $codexDir) { Write-Ok 'codex-home → .codex' } else { Write-Ok 'codex-home（已存在）' }
    }
  } else {
    if (New-DirJunction (Join-Path $linksDir 'dsh-profile') (Join-Path $dshDir 'profiles\desktop')) { Write-Ok 'dsh-profile → .dsh\profiles\desktop' } else { Write-Ok 'dsh-profile（已存在）' }
    # 清理旧的回退 junction，避免两套链接并存
    foreach ($fallback in @('codex-home', 'dsh-home')) {
      $fallbackPath = Join-Path $linksDir $fallback
      if (Test-Path -LiteralPath $fallbackPath) {
        $fallbackItem = Get-Item -LiteralPath $fallbackPath -Force
        if ($fallbackItem.LinkType -eq 'Junction' -or $fallbackItem.LinkType -eq 'SymbolicLink') {
          cmd /c rmdir "$fallbackPath" | Out-Null
          Write-Ok "已清理旧回退链接 $fallback"
        }
      }
    }
  }
} catch {
  Write-Warn "目录链接创建失败：$($_.Exception.Message)"
  throw
}

# ---- 首次备份 ----
$patch = Join-Path $dshDir 'profiles\desktop\cordis.patch.yml'
$initialBackup = Join-Path $backupDir 'cordis.patch.yml.initial.bak'
if (-not (Test-Path -LiteralPath $initialBackup)) {
  Copy-Item -LiteralPath $patch -Destination $initialBackup
  Write-Ok '已备份初始 profile 到 data\backups'
}

# ---- 验证 ----
Write-Host ''
Write-Step '验证链接…'
$checks = @(
  @{ Path = (Join-Path $linksDir 'dsh-credentials.yaml'); Name = 'DSH 凭据库' },
  @{ Path = (Join-Path $linksDir 'dsh-profile'); Name = 'DSH profile' }
)
if ($codexAvailable) {
  $checks += @{ Path = (Join-Path $linksDir 'codex-config.toml'); Name = 'Codex 配置' }
  $checks += @{ Path = (Join-Path $linksDir 'codex-auth.json'); Name = 'Codex 认证' }
}
$broken = @()
foreach ($check in $checks) {
  if (Test-Path -LiteralPath $check.Path) { Write-Ok "$($check.Name) 可访问" } else { Write-Warn "$($check.Name) 不可访问"; $broken += $check.Name }
}
if ($broken.Count -gt 0) { throw "链接验证失败：$($broken -join '、')" }

Write-Host ''
Write-Host '  安装完成。' -ForegroundColor Green
Write-Host '  下一步：双击 start.cmd 打开切换面板。' -ForegroundColor White
Write-Host ''
if (-not $NoPause) { Read-Host '按回车关闭' | Out-Null }