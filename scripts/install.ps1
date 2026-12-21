# agent_search_gateway 一键安装器（Windows，PowerShell 5.1+）
#
# 用法：
#   irm https://raw.githubusercontent.com/djasdh/agent_search_gateway/master/scripts/install.ps1 | iex
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Dir C:\Users\me\agent_search_gateway
#
# 引导脚本只负责：准备 Node、下载 Release 完整包、校验、解压、切换 current；
# 配置/依赖/浏览器/自启交给包内的 scripts/install/cli.mjs。

$ErrorActionPreference = "Stop"
$Platform = "win32-x64"

# 不用 param 块：`irm ... | iex` 时 PowerShell 5.1 可能无法识别脚本参数块。
# 统一从 $args 解析，兼容 `-File install.ps1 -Dir ...` 与 `irm | iex` 两种方式。
$Dir = "$env:USERPROFILE\agent_search_gateway"
$Repo = "djasdh/agent_search_gateway"
$Version = ""
$Rest = @()

for ($i = 0; $i -lt $args.Count; $i++) {
  $arg = [string]$args[$i]
  if ($arg -eq "-Dir" -or $arg -eq "--dir") {
    $i++
    if ($i -lt $args.Count) { $Dir = [string]$args[$i] }
  } elseif ($arg -eq "-Repo" -or $arg -eq "--repo") {
    $i++
    if ($i -lt $args.Count) { $Repo = [string]$args[$i] }
  } elseif ($arg -eq "-Version" -or $arg -eq "--version") {
    $i++
    if ($i -lt $args.Count) { $Version = [string]$args[$i] }
  } elseif ($arg -eq "-h" -or $arg -eq "--help") {
    Write-Host "用法: install.ps1 [-Dir <目录>] [-Repo <owner/name>] [-Version <v>] [cli 选项]"
    return
  } else {
    $Rest += $arg
  }
}

function Write-Log([string]$Message) {
  Write-Host "[install] $Message"
}

function Fail([string]$Message) {
  Write-Host "[install] 错误: $Message" -ForegroundColor Red
  # 用 throw 而不是 exit：`irm ... | iex` 时 exit 会关闭用户的 PowerShell 会话。
  throw $Message
}

function Download-File([string]$Url, [string]$Dest) {
  if ($Url -notmatch '^https://') { throw "只允许 https 下载: $Url" }
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Dest) | Out-Null
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curl) {
    $proxy = $env:HTTPS_PROXY
    if (-not $proxy) { $proxy = $env:HTTP_PROXY }
    $curlArgs = @('-fsSL', '--retry', '2', '--connect-timeout', '20', '-o', $Dest, $Url)
    if ($proxy) {
      $curlArgs = @('-fsSL', '--retry', '2', '--connect-timeout', '20', '--proxy', $proxy, '-o', $Dest, $Url)
    }
    & $curl.Source @curlArgs
    if ($LASTEXITCODE -eq 0) { return }
  }
  Invoke-WebRequest -Uri $Url -OutFile $Dest -UseBasicParsing
}

function Get-Sha256([string]$File) {
  return (Get-FileHash -Algorithm SHA256 -LiteralPath $File).Hash.ToLower()
}

function Test-NodeSqlite([string]$NodePath) {
  if (-not $NodePath -or -not (Test-Path -LiteralPath $NodePath)) { return $false }
  $probe = "const sqlite=process.getBuiltinModule('node:sqlite');const db=new sqlite.DatabaseSync(':memory:');db.close();"
  try {
    & $NodePath -e $probe *> $null
    return ($LASTEXITCODE -eq 0)
  } catch {
    return $false
  }
}

$Root = [System.IO.Path]::GetFullPath($Dir)
$Toolchain = Join-Path $Root "data\toolchain\node"
$NodeBin = $null

# 优先可用的本地 toolchain，其次 PATH 上的系统 Node；候选必须实际支持内置 node:sqlite。
$cmdNode = Get-Command node -ErrorAction SilentlyContinue
if (Test-NodeSqlite (Join-Path $Toolchain "node.exe")) {
  $NodeBin = Join-Path $Toolchain "node.exe"
} elseif ($cmdNode -and (Test-NodeSqlite $cmdNode.Source)) {
  $NodeBin = $cmdNode.Source
}

if (-not $NodeBin) {
  Write-Log "未找到支持内置 node:sqlite（DatabaseSync）的 Node.js，下载官方 LTS ..."
  $tmpNode = Join-Path $env:TEMP ("asg-node-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $tmpNode | Out-Null
  try {
    $sumsUrl = "https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt"
    $sumsFile = Join-Path $tmpNode "SHASUMS256.txt"
    Download-File $sumsUrl $sumsFile
    $line = Select-String -LiteralPath $sumsFile -Pattern 'node-v[\d.]+-win-x64\.zip' | Select-Object -First 1
    if (-not $line) { throw "无法确定 Node.js 包名" }
    $nodeFile = ($line.Line -split '\s+')[-1]
    $expected = ($line.Line -split '\s+')[0].ToLower()
    $nodeZip = Join-Path $tmpNode $nodeFile
    Download-File "https://nodejs.org/dist/latest-v22.x/$nodeFile" $nodeZip
    if ((Get-Sha256 $nodeZip) -ne $expected) { throw "Node.js 包 SHA256 校验失败" }
    $extract = Join-Path $tmpNode "extract"
    Expand-Archive -LiteralPath $nodeZip -DestinationPath $extract -Force
    $inner = Get-ChildItem -LiteralPath $extract -Directory | Select-Object -First 1
    if (-not $inner) { throw "Node.js 压缩包结构异常" }
    if (Test-Path $Toolchain) { Remove-Item -LiteralPath $Toolchain -Recurse -Force }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Toolchain) | Out-Null
    Move-Item -LiteralPath $inner.FullName -Destination $Toolchain
    $NodeBin = Join-Path $Toolchain "node.exe"
    if (-not (Test-NodeSqlite $NodeBin)) { throw "下载的 Node.js 不支持内置 node:sqlite（DatabaseSync）" }
    Write-Log "Node.js 已安装: $(& $NodeBin -v)"
  } finally {
    Remove-Item -LiteralPath $tmpNode -Recurse -Force -ErrorAction SilentlyContinue
  }
}

if ($Version) {
  $tag = "v" + ($Version -replace '^v', '')
  $runtimeUrl = "https://github.com/$Repo/releases/download/$tag/runtime.json"
} else {
  $tag = "latest"
  $runtimeUrl = "https://github.com/$Repo/releases/latest/download/runtime.json"
}

New-Item -ItemType Directory -Force -Path (Join-Path $Root "data") | Out-Null
$runtimeFile = Join-Path $Root ("data\.runtime-" + [guid]::NewGuid().ToString("N") + ".json")
try {
  Download-File $runtimeUrl $runtimeFile
  $runtime = Get-Content -LiteralPath $runtimeFile -Raw | ConvertFrom-Json
  $asset = $runtime.assets.$Platform
  if (-not $asset) { Fail "runtime.json 中没有 $Platform 资产" }
  $runtimeVersion = [string]$runtime.version
  $assetName = [string]$asset.name
  $assetSha = ([string]$asset.sha256).ToLower()
  if (-not $runtimeVersion -or -not $assetName) { Fail "runtime.json 解析失败" }
  if ($tag -eq "latest") { $tag = "v" + ($runtimeVersion -replace '^v', '') }
} finally {
  Remove-Item -LiteralPath $runtimeFile -Force -ErrorAction SilentlyContinue
}

Write-Log "安装版本: $runtimeVersion（$Platform）"
$releases = Join-Path $Root "data\releases"
$target = Join-Path $releases "$runtimeVersion-$Platform"
$cache = Join-Path $Root "data\download-cache"
New-Item -ItemType Directory -Force -Path $releases, $cache | Out-Null
$archive = Join-Path $cache $assetName
Write-Log "下载 $assetName ..."
Download-File "https://github.com/$Repo/releases/download/$tag/$assetName" $archive
$actualSha = Get-Sha256 $archive
if ($assetSha -and $assetSha -ne $actualSha) { Fail "安装包 SHA256 校验失败" }
Write-Log "SHA256 校验通过"

# 防御：确认资产真的是 zip（历史 CI 曾把 tar 误命名为 .zip）
$stream = [System.IO.File]::OpenRead($archive)
try {
  $header = New-Object byte[] 4
  $null = $stream.Read($header, 0, 4)
} finally {
  $stream.Dispose()
}
if ($header.Length -lt 4 -or $header[0] -ne 0x50 -or $header[1] -ne 0x4B) {
  Fail "安装包不是有效 zip（文件头不是 PK）：$assetName"
}

$tmpExtract = Join-Path $env:TEMP ("asg-extract-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tmpExtract | Out-Null
try {
  Expand-Archive -LiteralPath $archive -DestinationPath $tmpExtract -Force
  $pkg = Get-ChildItem -LiteralPath $tmpExtract -Directory |
    Where-Object { (Test-Path (Join-Path $_.FullName "dist")) -or (Test-Path (Join-Path $_.FullName "version.json")) } |
    Select-Object -First 1
  if (-not $pkg) { $pkg = Get-ChildItem -LiteralPath $tmpExtract -Directory | Select-Object -First 1 }
  if (-not $pkg) { Fail "安装包结构不符合约定" }
  if (Test-Path $target) { Remove-Item -LiteralPath $target -Recurse -Force }
  Move-Item -LiteralPath $pkg.FullName -Destination $target
} finally {
  Remove-Item -LiteralPath $tmpExtract -Recurse -Force -ErrorAction SilentlyContinue
}

# 切换 current（Windows 只用 current.json，不依赖符号链接）
$currentJson = @{
  dir = $target
  version = $runtimeVersion
  previousDir = $null
  previousVersion = $null
  updatedAt = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
} | ConvertTo-Json
Set-Content -LiteralPath (Join-Path $Root "data\current.json") -Value $currentJson -Encoding UTF8

# 稳定入口
$binDir = Join-Path $Root "bin"
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$launcher = Join-Path $target "bin\asg.mjs"
if (Test-Path $launcher) {
  Copy-Item -LiteralPath $launcher -Destination (Join-Path $binDir "asg.mjs") -Force
}

Write-Log "运行安装配置 ..."
$cli = Join-Path $target "scripts\install\cli.mjs"
$env:ASG_REPO = $Repo
if ($Rest -and $Rest.Count -gt 0) {
  & $NodeBin $cli --install-root $Root @Rest
} else {
  & $NodeBin $cli --install-root $Root
}
if ($LASTEXITCODE -ne 0) {
  throw "安装配置失败（退出码 $LASTEXITCODE）"
}
