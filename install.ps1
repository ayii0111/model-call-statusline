# model-call-statusline 安裝（Windows）：找到 Git Bash 與原始碼後執行 install.sh，實際工作都在 install.sh
# 可重跑：重跑即更新；裝過 Windows 專用版（model-call-statusline-win）會自動遷移，config.sh 保留

# 包在 script block 內並以 throw 中止：用 irm | iex 執行時，exit 會關掉使用者的視窗
& {
  $ErrorActionPreference = 'Stop'
  $Name = 'model-call-statusline'
  $Script = 'install.sh'

  # 執行外部程式：PowerShell 5.1 在 Stop 模式下，外部程式寫 stderr 就可能中止，所以改看 exit code
  function Invoke-Native([string]$Exe, [string[]]$Arguments, [string]$Failure) {
    $ErrorActionPreference = 'Continue'
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "✗ $Failure" }
  }

  function Find-GitBash {
    $cands = @()
    if ($env:CLAUDE_CODE_GIT_BASH_PATH) { $cands += $env:CLAUDE_CODE_GIT_BASH_PATH }
    $git = Get-Command git.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($git) {
      # ...\Git\cmd\git.exe、...\Git\bin\git.exe 或 ...\Git\mingw64\bin\git.exe
      $d = Split-Path $git.Source
      foreach ($up in @('..', '..\..')) { $cands += Join-Path $d "$up\bin\bash.exe" }
    }
    $cands += "$env:ProgramFiles\Git\bin\bash.exe", "$env:LOCALAPPDATA\Programs\Git\bin\bash.exe"
    foreach ($c in $cands) { if ($c -and (Test-Path -LiteralPath $c)) { return (Resolve-Path -LiteralPath $c).Path } }
  }

  if ($env:OS -ne 'Windows_NT') { throw "✗ 這是 Windows 用的腳本，macOS 請執行 $Script" }
  $Bash = Find-GitBash
  if (-not $Bash) { throw '✗ 找不到 Git Bash，請先安裝 Git for Windows（Claude Code 也需要它）。' }

  $tmp = $null
  $oldEncoding = $null
  try {
    if ($PSScriptRoot -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot $Script))) {
      $root = $PSScriptRoot
    } else {
      # irm | iex 時本機沒有原始碼：先 clone（私人 repo，git 經 gh 認證）
      if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw '✗ 需要 git。' }
      $tmp = Join-Path ([IO.Path]::GetTempPath()) ("$Name-" + [guid]::NewGuid().ToString('N'))
      Invoke-Native git @('clone', '-q', '--depth', '1', "https://github.com/ayii0111/$Name.git", $tmp) `
        'git clone 失敗。這是私人 repo，請先執行 gh auth login 與 gh auth setup-git。'
      $root = $tmp
    }
    # 腳本輸出 UTF-8，主控台預設是系統字碼頁
    try {
      $previous = [Console]::OutputEncoding
      [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
      $oldEncoding = $previous
    } catch { }
    Invoke-Native $Bash @((Join-Path $root $Script).Replace('\', '/')) "$Script 執行失敗，原因見上方訊息。"
  } finally {
    if ($oldEncoding) { try { [Console]::OutputEncoding = $oldEncoding } catch { } }
    if ($tmp -and (Test-Path -LiteralPath $tmp)) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
  }
}
