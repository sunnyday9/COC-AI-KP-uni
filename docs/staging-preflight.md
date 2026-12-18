# Shared staging preflight

The preflight checks HTTP readiness, login, the WebSocket handshake, and a verified snapshot of the same room through two gateway origins. It requires both sockets to remain open at the end and both logins to resolve to the same account. The room may be a lobby.

## Keep a local deployment in Docker Desktop

With Docker Desktop running, build, create, and test the project from the repository root. The setup uses Git for Windows OpenSSL by default. On other hosts, make OpenSSL available or set `AIKP_OPENSSL`.

```powershell
npm run staging:docker
```

Open Docker Desktop's **Containers** view and find **aikp-local-staging**. Use the project controls to stop or start its containers. The PostgreSQL volume preserves the synthetic account data and room. The generator runs a preflight when it starts and exits with the result. An exit code of zero is expected. Open the generator's logs to see the latest result. When an existing room's subscription is temporarily rejected after restart, the generator retries within a bounded window and records the attempts in `reports/run.json`.

Find both published ports in the `edge` container's **Ports** column, or run `docker port aikp-local-staging-edge-1`. Docker assigns the host ports on IPv4 loopback. Append `/health/ready` to each HTTPS origin for a readiness check. The generator trusts the local certificate automatically. On Windows, the setup stores configuration and reports under `%LOCALAPPDATA%/AI-COC-KP/docker-local-staging/`. Use `tls/cert.pem` from that directory for command-line HTTPS checks. The preflight writes `reports/preflight.json` and `reports/run.json`.

This project runs a synthetic lobby with a mock Keeper. Use the temporary rehearsal below to check that the probe identifies an unavailable gateway and succeeds after its replacement.

## Verify a single-room worker takeover

Use this opt-in check for the pending-receipt worker recovery regression. It creates a uniquely named Docker Compose project with its own PostgreSQL volume, image tag, runtime files, and loopback HTTPS port. It skips the generator and uses a mock Keeper. The existing `staging:docker` command keeps its persistent staging behavior.

```powershell
$report = Join-Path $env:TEMP ('aikp-worker-takeover-' + [guid]::NewGuid().ToString('N'))
npm run staging:docker:worker-takeover -- --output $report
```

Give `--output` a new directory. The command compares the pending WebSocket receipt with PostgreSQL, stops only the fixture room worker, verifies the pending receipt while it is stopped, then checks lease takeover, live completion on the original WebSocket, and replay of the same action ID and content. It writes `verification.json`, `timeline.jsonl`, and `exit-code.txt`. It removes the disposable Compose project, PostgreSQL volume, image tag, credentials, and TLS files on success or failure. The command requires a local Docker context and verifies that the published HTTPS port binds to IPv4 loopback. Its mock data is synthetic and does not exercise capacity or real BYOK behavior.

## Start and test the local deployment

Run Docker locally, install the locked dependencies with `npm ci`, and make OpenSSL available. Git for Windows includes OpenSSL at its default installation path. Set `AIKP_OPENSSL` to use a different executable.

```powershell
npm run staging:local
```

This command starts a disposable PostgreSQL 16 container, two gateways, and one worker with a mock Keeper. It creates synthetic accounts and one lobby. A separate generator runs the same preflight over HTTPS and WSS. The command drains gateway B and restarts it at the original address. The expected probe exit codes are 0, 1, and 0. Child services and the PostgreSQL container stop after the rehearsal. The generator trusts the temporary certificate for this run.

Read the printed path to `verification.json` and the three probe JSON files. The command places the report directory in the system temporary directory by default. Pass `-- --output <new-directory>` to choose a location. For a PostgreSQL fixture you already manage, use the manual entry below.

## Run the local rehearsal

Use Node 24 and install the repository's locked dependencies with `npm ci`. Supply a new PostgreSQL 16 fixture on IPv4 loopback. The database and its role use the same `stage126_<10 hex digits>` name, and the `public` schema starts empty. Use a fresh database for every run. This example uses a disposable Docker container. The launcher also accepts a PostgreSQL fixture started by another local tool.

```powershell
$id = [guid]::NewGuid().ToString('N').Substring(0,10)
$db = "stage126_$id"
$container = "aikp-preflight-$id"
$pgPassword = [guid]::NewGuid().ToString('N')
$port = 55432
docker run --detach --rm --name $container --publish "127.0.0.1:${port}:5432" --env "POSTGRES_USER=$db" --env "POSTGRES_PASSWORD=$pgPassword" --env "POSTGRES_DB=$db" postgres:16
if ($LASTEXITCODE -ne 0) { throw "Could not start $container" }
try {
    $ready = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        docker exec $container pg_isready -q -h 127.0.0.1 -U $db -d $db
        if ($LASTEXITCODE -eq 0) { $ready = $true; break }
        Start-Sleep -Seconds 1
    }
    if (-not $ready) { throw 'PostgreSQL did not become ready' }
    $env:STAGING_PREFLIGHT_DATABASE_URL = "postgresql://${db}:${pgPassword}@127.0.0.1:${port}/$db"
    $output = Join-Path ([IO.Path]::GetTempPath()) "aikp-preflight-results-$id"
    node e2e/staging-preflight-local.mjs --output $output
    if ($LASTEXITCODE -ne 0) { throw "Read $output/verification.json" }
} finally {
    Remove-Item Env:STAGING_PREFLIGHT_DATABASE_URL -ErrorAction SilentlyContinue
    docker stop $container
}
```

Use a different free port if 55432 is in use. The launcher starts two gateway processes and one room worker with `MOCK_AI=1`, registers synthetic accounts, and puts the test member in one lobby. A separate Node process runs each probe. The launcher drains gateway B, probes while B is down, and starts a new B process at the original address. The three probe exit codes are `0`, `1`, and `0`. B reports `http_readiness` in the middle run, while A passes.

Read `verification.json` for the checkout revision, process IDs, drain result, probe exit codes, and per-process telemetry samples. The output directory also contains each probe's original JSON and the application logs. The launcher stops its processes and removes their scratch directories. The caller owns the PostgreSQL fixture. This lobby check covers shared account and room routing with PostgreSQL. It leaves Keeper turns, private object storage, and story preparation for the next rehearsal.

## Run from a staging traffic generator

Provide an already joined synthetic account through `STAGING_PREFLIGHT_USERNAME` and `STAGING_PREFLIGHT_PASSWORD` in the generator's environment. Use addresses that route to distinct replicas. Obtain each replica ID and revision from the deployment controller.

```powershell
node e2e/staging-preflight.mjs --gateway-a $gatewayA --gateway-b $gatewayB --room $roomId --revision $revision --instance-a $instanceA --instance-b $instanceB > preflight.json
$LASTEXITCODE
```

The script accepts HTTP and HTTPS origins and derives `ws` or `wss` from them. Use HTTPS for staging. Pass `--timeout-ms` to change the per-step timeout of 3,500 ms. Stdout contains one JSON object. Exit `0` means both gateways passed, exit `1` means a check failed, and exit `2` means the inputs were invalid. A gateway failure includes `failureStep`, a sanitized error code, and any steps it blocked. Revision and instance ID flags annotate the report with operator-supplied values. Verify replica placement independently through the controller.

## Connect staging lifecycle controls and telemetry

The staging controller owns lifecycle actions. Give the traffic generator the addresses and credentials it needs to use the normal HTTP and WebSocket APIs. Join controller events and telemetry using the run ID, revision, replica ID, and UTC timestamps. Add the `actionId` when a fault is tied to an action.

| Interface | Evidence to keep |
| --- | --- |
| Resolve and start replicas | Record the revision, role, replica ID, host, resource limits, and gateway origin. Poll gateway `GET /health/ready`. Capture the room worker's startup signal and the preparation worker's claim signal when preparation is enabled. |
| Drain and replace one gateway | Record the drain request and acknowledgment, old instance exit, replacement instance ID, and readiness. Run the preflight through the surviving and replacement replicas to verify the original room. |
| Stop and replace one room worker | Arm the synthetic fault at the acknowledged-action or staged-effect barrier. Record the exact worker and `actionId`, stop it, and link the replacement lease epoch to the terminal receipt and committed rule effect. The local synthetic preload uses IPC. Adapt its barrier messages to the staging launcher for this later rehearsal. |
| Collect per-replica telemetry | Sample RSS and event-loop delay by replica. Capture room queue age and Keeper admission pressure. When configured, the worker's token-protected `GET /health/keeper` is on its loopback metrics port. Collect PostgreSQL pool occupancy, lock waits, CPU and I/O, object-store latency, and generator send timing. |

The local launcher samples process telemetry through the existing synthetic IPC channel. The standalone preflight does not operate the staging controller. Use the [staging workload and acceptance budgets](scale-out-staging.md) for capacity, fault recovery, and separately approved live BYOK acceptance.

## Programmatic runner and local TLS placement fixture

`runStagingPreflight` in `e2e/staging/preflight-runner.mjs` starts `e2e/staging-preflight.mjs` as a separate child process. Synthetic credentials are passed only through the child environment as `STAGING_PREFLIGHT_USERNAME` and `STAGING_PREFLIGHT_PASSWORD`; `caPath`, when supplied, becomes `NODE_EXTRA_CA_CERTS` for that child. The result preserves the child's raw stdout JSON as `rawJson` and returns the exact `exitCode` (0 passed, 1 failed, 2 invalid input), status, duration, and stderr byte count. Exit codes outside 0, 1, and 2, mismatched report metadata, oversized output, timeouts, and invalid inputs fail closed; credentials are never returned in the result. For exit codes 0 and 1 it requires the matching `roomId` and `revision`, exactly one `A` and one `B` gateway entry with matching origin/instance and internally consistent pass/fail status, and a `crossGatewaySubscription` status and failure details consistent with the report and exit code.

```powershell
$output = Join-Path $env:TEMP ('aikp-target-placement-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
node e2e/staging/target-placement-local.mjs --output $output
```

The placement fixture runs the wrapper against temporary CA-signed `https://127.0.0.1` and `wss://127.0.0.1` origins backed by two local gateway processes, one room worker, a disposable loopback PostgreSQL 16 container, and a loopback HTTPS lifecycle controller adapter. It expects preflight exit codes `0`, `1`, and `0` for both gateways up, gateway B drained, and gateway B replaced, and checks that each connected origin resolves to the exact controller replica and instance identity.

Use a new output directory. The fixture writes `verification.json`, `telemetry.json`, and the raw `preflight-both-up.json`, `preflight-gateway-b-down.json`, and `preflight-after-replace.json` files. It removes its own container and scratch directory and exits nonzero if a check, cleanup proof, or secret scan fails. It uses synthetic accounts and a mock Keeper; it does not exercise capacity, real providers, live BYOK, or production deployment.
