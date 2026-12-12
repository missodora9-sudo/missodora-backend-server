# Tests HTTP des campagnes flash.
# Emulateurs locaux uniquement. Aucune cle reelle, aucune production.

$ErrorActionPreference = 'Stop'
Set-Location -Path $PSScriptRoot

function Stop-Securite([string]$message) {
    Write-Host "SECURITE : $message" -ForegroundColor Red
    exit 1
}

if (-not (Test-Path '.\firebase.emulators-test.json')) {
    Stop-Securite 'configuration des emulateurs introuvable.'
}

if (-not (Test-Path '.\test-flash-campaigns-http.mjs')) {
    Stop-Securite 'script HTTP introuvable.'
}

Remove-Item Env:GOOGLE_APPLICATION_CREDENTIALS -ErrorAction SilentlyContinue

$env:MISSODORA_ENV = 'test'
$env:GCLOUD_PROJECT = 'demo-no-project'
$env:GOOGLE_CLOUD_PROJECT = 'demo-no-project'
$env:FIREBASE_PROJECT_ID = 'demo-no-project'
$env:FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080'
$env:FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099'
$env:STRIPE_SECRET_KEY = 'sk_test_missodora_flash_http_not_a_real_key'

if ($env:MISSODORA_ENV -ne 'test') {
    Stop-Securite 'MISSODORA_ENV doit valoir test.'
}

foreach ($nom in @('GCLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'FIREBASE_PROJECT_ID')) {
    if ([Environment]::GetEnvironmentVariable($nom) -ne 'demo-no-project') {
        Stop-Securite "$nom doit valoir demo-no-project."
    }
}

if ($env:FIRESTORE_EMULATOR_HOST -ne '127.0.0.1:8080') {
    Stop-Securite 'Firestore doit etre 127.0.0.1:8080.'
}

if ($env:FIREBASE_AUTH_EMULATOR_HOST -ne '127.0.0.1:9099') {
    Stop-Securite 'Auth doit etre 127.0.0.1:9099.'
}

if ($env:GOOGLE_APPLICATION_CREDENTIALS) {
    Stop-Securite 'GOOGLE_APPLICATION_CREDENTIALS est encore present.'
}

if (-not $env:STRIPE_SECRET_KEY.StartsWith('sk_test_')) {
    Stop-Securite 'la cle Stripe factice doit commencer par sk_test_.'
}

if ($env:STRIPE_SECRET_KEY.StartsWith('sk_live_')) {
    Stop-Securite 'une cle Stripe live est refusee.'
}

$listener = $null
try {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = $listener.LocalEndpoint.Port
    $listener.Stop()
    $listener = $null

    $verification = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, [int]$port)
    $verification.Start()
    $verification.Stop()
    $env:PORT = "$port"
} catch {
    if ($listener) { $listener.Stop() }
    Stop-Securite 'aucun port HTTP libre n a pu etre reserve.'
}

Write-Host 'Mode          : test isole'
Write-Host 'Projet        : demo-no-project'
Write-Host 'Firestore     : 127.0.0.1:8080'
Write-Host 'Auth          : 127.0.0.1:9099'
Write-Host "Port HTTP     : $($env:PORT)"
Write-Host 'Cle Firebase  : absente'
Write-Host 'Stripe        : cle factice sk_test_'

firebase emulators:exec --config .\firebase.emulators-test.json --only firestore,auth --project demo-no-project "node .\test-flash-campaigns-http.mjs"

if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}
