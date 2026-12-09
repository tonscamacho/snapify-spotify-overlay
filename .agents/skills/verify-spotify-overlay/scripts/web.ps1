
$root = Split-Path (Split-Path (Split-Path (Split-Path $PSScriptRoot)))
Push-Location $root
try {
  npm run test --silent
  if ($LASTEXITCODE -ne 0) { echo "FAIL vitest exit $LASTEXITCODE"; exit 1 }
  npx playwright test -c playwright.config.ts
  if ($LASTEXITCODE -ne 0) { echo "FAIL playwright exit $LASTEXITCODE"; exit 1 }
  echo "WEB_OK unit + web suites"
} finally { Pop-Location }
