# Starts Agent Graph (all your projects) with the right settings.
# Usage:  .\start.ps1                      start with the projects you added before
#         .\start.ps1 C:\path\to\project   also add that project
#         .\start.ps1 3005                 use another port (default 3000)
Set-Location $PSScriptRoot

# Claude Code: use the installed command-line tool and its login.
if (-not $env:CLAUDE_BIN) {
  $c = Get-Command claude -ErrorAction SilentlyContinue
  if ($c) { $env:CLAUDE_BIN = $c.Source }
}
# Gemini / DeepSeek keys: read them from your user environment if this window doesn't have them yet.
foreach ($k in 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY') {
  if (-not (Test-Path "env:$k")) {
    $v = [Environment]::GetEnvironmentVariable($k, 'User')
    if ($v) { Set-Item "env:$k" $v }
  }
}
node hub.mjs @args
