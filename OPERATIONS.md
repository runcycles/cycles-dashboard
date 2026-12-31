# Operations guide

Operator-facing runbook for running `cycles-dashboard` in production. Covers
deployment, reverse-proxy wiring, CORS, auth, capability gating, admin-server
version compatibility, and the common troubleshooting paths.

Assumes you are deploying via the published Docker image
(`ghcr.io/runcycles/cycles-dashboard:<version>`) or the compose stack. If you
haven't set that up yet, see the Deployment section of
[`README.md`](README.md) first.

The dashboard is a **static SPA** served by nginx. It has no server-side
state, no metrics endpoint, and no persistence. All data comes from the two
backend planes:

- **Governance plane** (`cycles-admin-server`) on port 7979 — owns tenants,
  budgets, policies, API keys, webhooks, events, audit. Operational runbook:
  [cycles-server-admin/OPERATIONS.md](https://github.com/runcycles/cycles-server-admin/blob/main/OPERATIONS.md).
- **Runtime plane** (`cycles-server`) on port 7878 — owns reservations and
  commits. Used only by the Reservations view for admin-on-behalf-of force-
  release during incident response.
  [cycles-server/OPERATIONS.md](https://github.com/runcycles/cycles-server/blob/main/OPERATIONS.md).

## Table of contents

1. [Deployment](#deployment)
2. [Reverse-proxy wiring](#reverse-proxy-wiring)
3. [CORS](#cors)
4. [Admin-server version compatibility](#admin-server-version-compatibility)
5. [Upgrades and rollback](#upgrades-and-rollback)
6. [Backup and restore](#backup-and-restore)
7. [Auth and session](#auth-and-session)
8. [Capability gating](#capability-gating)
9. [Cross-surface correlation](#cross-surface-correlation-trace--request--correlation)
10. [Troubleshooting](#troubleshooting)

---

## Deployment

Two supported modes.

**Compose stack (recommended for single-host deployments).** The published
`docker-compose.prod.yml` brings up cycles-admin + cycles-server + Redis +
dashboard on one network. Dashboard talks to both planes via nginx reverse
proxy in the same container. The baseline pinned in the current compose file
is authoritative; see the badge in README.md or the release entry in
[`CHANGELOG.md`](CHANGELOG.md) for the current version.

**Behind a reverse proxy (Caddy / cloud load balancer).** The dashboard
container exposes port 80 and serves static assets + internal nginx reverse
proxy for `/v1/*`. For TLS, terminate at the edge proxy and forward to the
container. `nginx-ssl.conf.example` ships as a reference; `Caddyfile.example`
covers the Caddy path. Health-check path: `GET /` (returns the SPA shell).

The container is stateless — scale horizontally for availability. There is no
session-affinity requirement; the API key lives in the operator's browser
(`sessionStorage`), not the dashboard.

**Dev stack ports are loopback-only.** `docker-compose.yml` (the dev stack)
binds every published port to `127.0.0.1` — it runs a passwordless Redis and
a default admin key, so nothing in it may be reachable from other hosts. Use
a local override file if you knowingly need wider exposure.

**Memory limits (prod).** `docker-compose.prod.yml` caps each service via
`deploy.resources.limits.memory`. The caps are env-parameterized:
`CYCLES_SERVER_MEM_LIMIT` / `CYCLES_ADMIN_MEM_LIMIT` /
`CYCLES_EVENTS_MEM_LIMIT` (default 2g each), `REDIS_MEM_LIMIT` (default
768m); dashboard and caddy stay fixed at 256m. *Memory sizing:* the
defaults suit small/mid fleets. The JVMs size their heap as 75% of the
container limit (`-XX:MaxRAMPercentage=75`), so a 2g cap ≈ 1.5g heap —
raise the three JVM knobs together with tenant/key/webhook volume. Redis
additionally runs with `--maxmemory` (`REDIS_MAXMEMORY`, default 512mb)
and `--maxmemory-policy noeviction`: governance data must never be
silently evicted, so hitting the cap surfaces as visible Redis write
errors instead of a kernel OOM-kill → AOF-replay crash loop that takes
down all three planes. Always keep `REDIS_MAXMEMORY` comfortably below
`REDIS_MEM_LIMIT` (the defaults leave 256m headroom) — AOF rewrites and
persistence forks need memory beyond the dataset; raise the two together.
Requires Docker Compose v2 (the `docker compose` plugin), which applies
`deploy.resources.limits` outside swarm mode.

**Further hardening (deliberate non-defaults).** The stock nginx and caddy
images need root at startup (port bind, config render, privilege drop), so
the compose files stop at `no-new-privileges` + memory limits. `read_only`
rootfs with tmpfs mounts and `cap_drop` are the next steps if your platform
needs them — they require image-specific tuning and are intentionally not
shipped as defaults.

## Reverse-proxy wiring

The container bundles its own nginx reverse proxy — there is **no separate
proxy to deploy**. `default.conf.template` inside the image routes `/v1/*` to
the two backend planes:

- `/v1/reservations/*` → runtime plane (default `http://cycles-server:7878`)
- `/v1/evidence/*` and `/v1/.well-known/cycles-jwks.json` → runtime plane
  (added v0.1.25.62 — the Evidence viewer fetches signed envelopes + signer
  keys from the runtime server, same origin so the CSP `connect-src 'self'`
  allows it)
- `/v1/*` (everything else) → governance plane (default `http://cycles-admin:7979`)

The two upstreams are configurable at deploy time via environment variables —
**no file edit and no image rebuild required:**

| Variable | Default | Purpose |
|----------|---------|---------|
| `ADMIN_UPSTREAM` | `http://cycles-admin:7979` | Governance-plane base (`/v1/*` except the runtime routes below) |
| `RUNTIME_UPSTREAM` | `http://cycles-server:7878` | Runtime-plane base (`/v1/reservations/*`, `/v1/evidence/*`, `/v1/.well-known/cycles-jwks.json`) |

The stock nginx entrypoint renders `default.conf.template` through `envsubst`
at container start, filling these two placeholders while leaving nginx's own
runtime variables (`$host`, `$request_uri`, `$upstream`, …) intact. Defaults
match the bundled compose service names, so the image works out of the box;
override them when the admin / runtime servers live on different hosts or
ports (split deployments, external endpoints). Include the scheme — e.g.
`ADMIN_UPSTREAM=https://admin.internal:7979`.

Service names resolve via Docker's internal DNS resolver (127.0.0.11). Both
planes must be reachable from the dashboard container — the browser never
calls them directly, so no CORS or CSP changes are needed when retargeting.

`proxy_pass` uses `$request_uri` (not a literal `/v1/` suffix) so the full
original path + query string is preserved. Do not edit this. A prior regression
(`v0.1.25.22 → v0.1.25.23` hotfix) stripped the path for non-reservations
endpoints; the variable form is the fix.

**Cache headers.** The bundled nginx serves `index.html` with
`Cache-Control: no-cache` (revalidate on every load) and `/assets/*` with
`public, max-age=31536000, immutable`. The build embeds SRI hashes
(vite-plugin-sri-gen), so a stale cached `index.html` referencing purged
hashed assets would both 404 and hard-fail integrity after a deploy — the
`no-cache` header prevents that failure class. An edge proxy or CDN in
front should pass these headers through (it may cache `/assets/*`
aggressively; it must not cache `index.html` beyond revalidation).

**X-Forwarded-Proto trust.** The bundled nginx passes an incoming
`X-Forwarded-Proto` through to the backends verbatim (falling back to its
own scheme only when the header is absent). That is trustworthy only behind
a TLS terminator that overwrites forwarded headers from untrusted clients —
the shipped topologies do (Caddy replaces incoming `X-Forwarded-*` by
default; `nginx-ssl.conf.example` sets the header explicitly). Exposing the
dashboard container directly makes the header client-controlled — a
plain-HTTP caller can spoof `https` — so direct exposure is dev-only (the
dev compose binds to loopback).

**Security headers** live in `/etc/nginx/snippets/security-headers.conf`
inside the image. `security-headers.conf` in this repo is a build template:
after Vite emits `dist/index.html`, the Docker build computes the SHA-256 of
the exact inline SRI import map and replaces `__CSP_IMPORTMAP_HASH__` in the
served snippet. This permits only that generated inline script; it does not
enable `'unsafe-inline'`. The build fails closed if either the import map or
placeholder is missing or duplicated. The generated headers
are re-`include`d in every location that sets its own header because
nginx's `add_header` does not merge across levels — a location-level
`add_header` silently drops all inherited headers. Keep that invariant
when editing the template.

**JSON errors on proxy failure.** When an upstream plane is down or
unreachable, the proxy answers 502/503/504 with a JSON body
(`{"error": "UPSTREAM_UNAVAILABLE", "message": …}`, served from
`/50x.json` with the original status code) instead of nginx's HTML error
page, so `/v1/*` callers can always parse the error. Error bodies produced
by the upstreams themselves pass through unmodified
(`proxy_intercept_errors` stays off).

## CORS

**Production (same-origin):** with the reverse-proxy wiring above, the browser
calls the dashboard's own origin for `/v1/*`, so no CORS preflight happens.
Admin still checks the `Origin` header that browsers send on writes and nginx
forwards: set `DASHBOARD_ORIGIN` (passed to admin as `DASHBOARD_CORS_ORIGIN`)
to the public dashboard origin, e.g. `https://admin.example.com`, or writes
fail with 403 `Invalid CORS request`.

**Development (Vite):** `npm run dev` serves on `:5173` and proxies runtime
paths (`/v1/reservations`, `/v1/evidence`, the signer JWKS) to `:7878` and the
rest of `/v1` to admin on `:7979`. The proxy rewrites `Host` but forwards the
browser's `Origin` header, which browsers send on writes (POST, PUT, PATCH,
DELETE). Admin's CORS filter therefore sees `http://localhost:5173` and rejects
the write with 403 unless that origin is in `DASHBOARD_CORS_ORIGIN`
(comma-separated, alongside `:8080` for the bundled dashboard). The runtime has
no CORS filter and does not read `DASHBOARD_CORS_ORIGIN`.

Example compose override:

```yaml
cycles-admin:
  environment:
    - DASHBOARD_CORS_ORIGIN=http://localhost:8080,http://localhost:5173
```

**CORS failure signature:** the admin server answers 403 with
`Invalid CORS request` (through the Vite proxy) or the preflight OPTIONS
returns 403 (cross-origin) in the browser Network tab. A failed preflight
surfaces in JavaScript as a generic TypeError; the real diagnosis is the 403. Always check Network before assuming
the dashboard code is at fault.

## Admin-server version compatibility

The governance spec pin (e.g. `v0.1.25.26`) names the spec version the
dashboard exercises end-to-end. The admin-server minimum is higher — it
reflects the oldest admin version that ships every endpoint the dashboard
calls.

See [`AUDIT.md`](AUDIT.md) "Baseline requirements" table for the authoritative
current matrix. High-level rules:

- **Pre-`.27` admins** silently ignore unknown filter params per the
  additive-parameter guarantee. The dashboard's filter UI stays visible but
  filters apply client-side only — slower on large datasets, but functional.
- **Pre-`.28` admins** emit the legacy `<unauthenticated>` sentinel instead
  of `__unauth__` / `__admin__`. The dashboard's `TenantLink.isSystem` guard
  accepts both conventions — no regression.
- **Pre-`.29` admins** 404 `POST /v1/admin/budgets/bulk-action`. The
  BudgetsView row-select fund flow continues to work. The filter-apply
  bulk button will surface a 404 toast on submit.

**Upgrade path:** see [Upgrades and rollback](#upgrades-and-rollback). The
dashboard image does not need to change for an admin-only version bump.

## Upgrades and rollback

The bundled stack pins runtime `0.1.25.67`, admin `0.1.25.66`, and events
`0.1.25.36`. The commands below pull whatever your `docker-compose.prod.yml`
pins, so first set its image pins to these versions, or take the new file and
reapply your changes.

### Before starting the new events worker

These checks apply if any events worker, in this bundle or outside it, is older
than `.33`. Dashboard 0.1.25.88 and later ship `.33` or newer. Events `.27`,
`.28`, `.30` and `.31` cannot run beside older workers, and admin `.57` must ship
with events `.31` or later.

- **Allowlist host wildcards (admin `.57`, events `.31`).** A host `*` in
  `allowed_url_patterns` now stays inside the hostname. A target that matched
  only because the wildcard reached into its path, query or user-info is
  rejected on create, on updates that supply `url`, and at delivery. Review
  your patterns first, and upgrade admin and events in the same window.
- **Older events workers.** Stop every events worker outside this Compose
  project. Compose runs one events replica and starts the new container only
  after the old one has stopped. If exact first-send order across the cutover
  matters, pause every producer, including the runtime's scheduled
  reservation-expiry events as well as API traffic, and let the old worker
  drain `dispatch:pending`, `dispatch:retry` and `dispatch:processing`. Keep
  producers paused until the new worker is running.
- **Redis ACLs.** The bundled Redis uses a password, not per-key ACLs. If you
  run the worker as a restricted ACL user, apply the grants in the events
  [worker upgrade notes](https://github.com/runcycles/cycles-server-events/blob/v0.1.25.33/OPERATIONS.md#upgrading-dispatch-workers) and
  [terminal-write ACL table](https://github.com/runcycles/cycles-server-events/blob/v0.1.25.33/OPERATIONS.md#redis-acl-for-terminal-delivery-writes),
  and also allow `HEXISTS` on `dispatch:send:members` and `ZSCORE` on
  `dispatch:recovery:staged`, which events `.33` reads.

### API clients that use YAML

This check applies on every upgrade path to this fleet. Since runtime `.67` and
admin `.66`, the API reads and writes JSON only. A request body sent as
`application/yaml` gets 415 `INVALID_REQUEST`, and response bodies under `/v1`
are always `application/json`, whatever the `Accept` header asks for. Before
upgrading, change clients that send YAML to send JSON; fields that the API does
not know were ignored in YAML and get 400 in JSON. Clients that ask for YAML, or
for a type such as `application/vnd.example+json`, must accept
`application/json`. The dashboard and the Cycles clients already do. See the
[runtime](https://github.com/runcycles/cycles-server/releases/tag/v0.1.25.67) and
[admin](https://github.com/runcycles/cycles-server-admin/releases/tag/v0.1.25.66)
notes.

### From the 0.1.25.93 bundle

Dashboard 0.1.25.93 shipped runtime `0.1.25.66`, admin `0.1.25.64` and the same
events image. After the [YAML check](#api-clients-that-use-yaml) above, upgrade the two
servers. No upgrade order is required:

```bash
set -e
docker compose -f docker-compose.prod.yml pull cycles-admin cycles-server
docker compose -f docker-compose.prod.yml up -d --wait --no-deps cycles-admin cycles-server
```

Then update the dashboard with the commands under **Dashboard bump** below.

### From the 0.1.25.92 bundle

Dashboard 0.1.25.92 shipped runtime `0.1.25.65`, admin `0.1.25.63` and events
`0.1.25.35`. The three new images update Jackson, which fixes
CVE-2026-142547: crafted JSON could use excessive CPU. Upgrade soon. In this
bundle, requests without a valid key are rejected before their JSON is read, and
the dashboard does not forward `/actuator`. If you also expose the runtime or admin server another
way, no key is needed there: their public liveness and readiness probes parse a
request body, so block `/actuator` until you upgrade. This update needs only the
[YAML check](#api-clients-that-use-yaml) above, and no upgrade order:

```bash
set -e
docker compose -f docker-compose.prod.yml pull cycles-events cycles-admin cycles-server
docker compose -f docker-compose.prod.yml up -d --wait --no-deps cycles-events cycles-admin cycles-server
```

Then update the dashboard with the commands under **Dashboard bump** below.

### From the 0.1.25.91 bundle

Dashboard 0.1.25.91 shipped runtime `0.1.25.64`, admin `0.1.25.60` and events
`0.1.25.34`. All three new images update Spring Boot and Jackson. Admin `.61`, `.62` and
`.63` also change behaviour, so check these first, together with the
[YAML check](#api-clients-that-use-yaml) above:

- **Bare `*` scope filters (admin `.61`).** A `*` entry in an API key's
  `scope_filter` now matches nothing. Keys that relied on it get 403
  `FORBIDDEN` on some policy, budget and balance requests. Review key filters
  (`GET /v1/admin/api-keys`) and use an entry that names a segment of the
  scope, such as `tenant:acme`.
- **Filtered keys that read events (admin `.62`).** `GET /v1/events` now applies
  the key's `scope_filter`. Such a key no longer sees events outside its filter,
  or events without a scope, including all `tenant.*` events. Use a key with an
  empty `scope_filter` for integrations that need them. A filter entry with
  uppercase letters matches no event. In a busy tenant, a filtered query without
  `correlation_id` can now return 400 `LIMIT_EXCEEDED`, because left-out events
  count towards the 5,000-event scan limit; use a smaller `limit` or a narrower
  `from`/`to`.
- **Filtered keys that use webhooks (admin `.63`).** On `/v1/webhooks`, a key
  with a `scope_filter` can create and use only a subscription whose own
  `scope_filter` stays within the key's filter. It gets 403 `FORBIDDEN` for any
  other subscription of its tenant, including one without a `scope_filter`, and
  the list leaves those out. Existing subscriptions keep delivering. If tenants
  use filtered keys, select **Show disabled** on the Webhooks page, export the
  list to CSV and check its `scope_filter` column for tenant subscriptions where
  the value is missing or too wide.

Dashboard 0.1.25.90 shipped the same runtime and events images with admin `.59`.
From there, also do the **Scope matching** check in the
[next section](#from-the-012589-bundle).

See the [admin 0.1.25.61 to 0.1.25.63 notes](https://github.com/runcycles/cycles-server-admin/blob/v0.1.25.63/CHANGELOG.md).
No upgrade order is required:

```bash
set -e
docker compose -f docker-compose.prod.yml pull cycles-events cycles-admin cycles-server
docker compose -f docker-compose.prod.yml up -d --wait --no-deps cycles-events cycles-admin cycles-server
```

Then update the dashboard with the commands under **Dashboard bump** below.

### From the 0.1.25.89 bundle

Dashboard 0.1.25.89 shipped runtime `0.1.25.62`, admin `0.1.25.58` and events
`0.1.25.33`, and so did 0.1.25.88. Admin `.59` and events `.34` only silence a Redis client warning.
The runtime changes behaviour, so check these first, together with the admin
`.61` to `.63` checks [above](#from-the-012591-bundle) and the
[YAML check](#api-clients-that-use-yaml):

- **API key scope filters (runtime `.63`).** A key with a `scope_filter` can
  now act only on subjects inside it; other requests return 403 `FORBIDDEN`.
  Review key filters (`GET /v1/admin/api-keys`) before upgrading. Such a key must
  also restart sorted reservation lists from the first page.
- **Budget-level overage policy (runtime `.64`).** A reservation or event that
  omits `overage_policy` now follows the budget's `commit_overage_policy`
  before the tenant default, so review budgets that set `REJECT`. A numeric
  `overage_policy` value now gets 400.
- **Scope matching (admin `.60`).** Budget and balance requests compare
  `scope_filter` entries with the lowercase scope path, so rewrite entries that
  contain uppercase letters. `scope_prefix` matches whole path segments.

See the [runtime 0.1.25.63 and 0.1.25.64 notes](https://github.com/runcycles/cycles-server/blob/v0.1.25.64/CHANGELOG.md).
No upgrade order is required:

```bash
set -e
docker compose -f docker-compose.prod.yml pull cycles-events cycles-admin cycles-server
docker compose -f docker-compose.prod.yml up -d --wait --no-deps cycles-events cycles-admin cycles-server
```

Then update the dashboard with the commands under **Dashboard bump** below.

### From the 0.1.25.87 bundle

Dashboard 0.1.25.87 shipped runtime `0.1.25.61`, admin `0.1.25.56` and events
`0.1.25.26`. If you completed its encrypted-header cutover (older admin
writers retired and the startup reconciliation run), complete the checks
above, then upgrade events first and admin and runtime after it is healthy:

```bash
set -e
docker compose -f docker-compose.prod.yml pull cycles-events cycles-admin cycles-server
docker compose -f docker-compose.prod.yml up -d --wait --no-deps cycles-events
docker compose -f docker-compose.prod.yml up -d --wait --no-deps cycles-admin cycles-server
```

Then update the dashboard with the commands under **Dashboard bump** below.

If you ran events `.28`–`.32` outside this bundle, a tenant's deliveries can be
stranded by a lost wakeup that `.33` prevents but does not repair. After the
last older worker has exited, run `tools/repair/readmit-stranded-tenant-head.lua`
from the events release once per stranded tenant list. See the
[events 0.1.25.33 release notes](https://github.com/runcycles/cycles-server-events/releases/tag/v0.1.25.33).

**Events rollback.** Re-pinning the events image below `.28` is not enough.
The new worker keeps deliveries in queues the older worker cannot read. Follow
the events [rollback procedure](https://github.com/runcycles/cycles-server-events/blob/v0.1.25.33/OPERATIONS.md#rolling-back-tenant-ordered-dispatch):
pause producers, drain with the upgraded worker, check again after stopping
it, and remove the migration counter before the older worker starts.

### From a bundle with admin before 0.1.25.56

Use a maintenance window for the first upgrade to admin `0.1.25.56` or later.
Complete the [events checks](#before-starting-the-new-events-worker) and the
[YAML check](#api-clients-that-use-yaml) before step 1, which starts the new
runtime and events worker. The new images also bring the runtime and admin
changes listed under [0.1.25.89](#from-the-012589-bundle) and
[0.1.25.91](#from-the-012591-bundle), so do those checks too. Since runtime
`.60`, API key permissions are enforced on runtime endpoints: check older keys
for missing permissions, or set `cycles.auth.enforce-permissions=false` on the
runtime while you migrate them.

Events `.24` changed the internal members of `evidence:processing` from
raw source JSON to claim IDs. If evidence signing is enabled and you run an
older worker, first let the older workers drain or recover
`evidence:processing`, then stop every one of them before starting the new
worker; records in `evidence:pending` may remain queued.

Before starting events `.25` or admin `.54`, set one persistent base64-encoded
32-byte `WEBHOOK_SECRET_ENCRYPTION_KEY` for both services. Production Compose
sets `WEBHOOK_SECRET_ALLOW_PLAINTEXT=false` explicitly. Events `.25` also
blocks loopback, RFC 1918, link-local, metadata, CGNAT, and IPv6 ULA webhook
destinations by default; replace private production targets with appropriately
routed public endpoints rather than enabling the local-only bypass. Existing
plaintext secrets remain readable during migration, while new writes are
encrypted.

1. Upgrade every runtime producer and delivery worker. Wait for both to become healthy.
2. Drain traffic to all older admin instances and stop them, including scheduled
   admin jobs and replicas outside this Compose project. An older writer can
   erase encrypted headers during an unrelated edit.
3. Take a Redis backup. The example below streams a consistent RDB snapshot
   into the Redis container, then copies it to the host.
4. Start the new admin and restore traffic after readiness. Its default startup
   sweep encrypts existing headers. If you override the defaults, set
   `webhook.category-boundary.reconcile-on-startup=true` and
   `webhook.category-boundary.reconcile-dry-run=false`.

```bash
set -e
docker compose -f docker-compose.prod.yml pull cycles-server cycles-events cycles-admin
docker compose -f docker-compose.prod.yml up -d --wait --no-deps cycles-server cycles-events
# Drain admin traffic and stop any other admin replicas and jobs before continuing.
docker compose -f docker-compose.prod.yml stop cycles-admin
snapshot="pre-admin-0.1.25.56-$(date -u +%Y%m%dT%H%M%SZ).rdb"
docker compose -f docker-compose.prod.yml exec -T redis sh -ec \
  'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli --rdb "/tmp/$1"' sh "$snapshot"
docker compose -f docker-compose.prod.yml cp "redis:/tmp/$snapshot" "./$snapshot"
docker compose -f docker-compose.prod.yml exec -T redis rm "/tmp/$snapshot"
docker compose -f docker-compose.prod.yml up -d --wait --no-deps cycles-admin
```

After admin starts encrypting headers, rollback requires a compatible admin
writer or coordinated restoration of the pre-upgrade snapshot. Restoring the
snapshot also rewinds subsequent ledger and reservation activity.

Fresh deployments and fleets with evidence signing disabled have no
`evidence:processing` migration, but still require the shared webhook-secret
key and must satisfy the events `.25` destination policy.

**Subsequent admin-only bumps.** After completing the encrypted-header cutover, edit the `cycles-server-admin` image pin in
`docker-compose.prod.yml`, then recycle just that service:

```bash
docker compose -f docker-compose.prod.yml pull cycles-admin
docker compose -f docker-compose.prod.yml up -d cycles-admin
```

**Dashboard bump.** Same pattern with the `dashboard` service pin
(`ghcr.io/runcycles/cycles-dashboard:<version>`). Check the release entry in
[`CHANGELOG.md`](CHANGELOG.md) for an admin-server minimum bump first — if
the minimum moved, bump admin in the same maintenance window:

```bash
docker compose -f docker-compose.prod.yml pull dashboard
docker compose -f docker-compose.prod.yml up -d dashboard
```

Operators with an open tab pick up the new build on their next page load —
`index.html` is served `Cache-Control: no-cache`, so no hard refresh is
needed.

**Rollback.** Every image in the stack is pinned by tag, so rollback is
editing the pin back to the previous version and re-running `up -d` — compose
recreates only the changed service. Previous dashboard versions are listed in
[`CHANGELOG.md`](CHANGELOG.md); published tags are never reused. Roll back
the dashboard alone unless the release notes say the admin minimum moved.
For the first `.56` admin migration, use the compatible-writer or snapshot
rollback procedure above. Older admin writers can erase encrypted headers.
Events is an exception. Rolling the bundled worker back to `.26` needs the
[events rollback](#from-the-012587-bundle) procedure, and a rollback to an
intermediate release still needs upgraded workers to drain retry checkpoints
(to `.30` or earlier) and pending subscription-health updates (to `.29` or earlier) first;
see the events [worker upgrade notes](https://github.com/runcycles/cycles-server-events/blob/v0.1.25.33/OPERATIONS.md#upgrading-dispatch-workers).

## Backup and restore

**All governance state lives in the `redis-data` volume** — tenants, budgets,
policies, API keys, webhooks, events, audit; both planes share the one Redis.
Dashboard and caddy containers are stateless. The compose volumes are the
only persistence on the host.

Take a short maintenance window for backups. Redis is configured with AOF
enabled, and Redis 7 stores AOF data as a manifest plus multiple files. Tarring
the volume while Redis is running can race an AOF rewrite and capture a file set
that does not match the manifest. Stop the writers first, force an RDB snapshot,
then stop Redis before a throwaway container reads the volume:

```bash
docker compose -f docker-compose.prod.yml stop \
  cycles-admin cycles-server cycles-events
docker compose -f docker-compose.prod.yml exec redis \
  sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli SAVE'
docker compose -f docker-compose.prod.yml stop redis
docker run --rm -v <project>_redis-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/redis-data-$(date +%F).tar.gz -C /data .
docker compose -f docker-compose.prod.yml up -d
```

`REDISCLI_AUTH` is set inside the Redis container, so the command uses the
password Compose supplied from `.env` even when the host shell did not export
`REDIS_PASSWORD`. If any backup step fails after services are stopped, run the
final `up -d` command to restore the stack before investigating.

Restore into a stopped stack:

```bash
docker compose -f docker-compose.prod.yml down
docker run --rm -v <project>_redis-data:/data -v "$PWD":/backup alpine \
  sh -c "rm -rf /data/* && tar xzf /backup/redis-data-<date>.tar.gz -C /data"
docker compose -f docker-compose.prod.yml up -d
```

`<project>` is the compose project name — `docker volume ls` shows the exact
volume name.

**`caddy-data` persists the Let's Encrypt certificates.** Deleting it forces
re-issuance on next start, which can trip Let's Encrypt rate limits (5
duplicate certificates per week). Leave it in place across redeploys; include
it in backups if you rebuild hosts often.

## Auth and session

The dashboard uses `X-Admin-API-Key` header authentication. No cookies, no
server-side session.

- Key is stored in **`sessionStorage`** — survives page refresh, cleared on
  tab close. Not `localStorage`.
- **Idle timeout**: 30 minutes of no `mousedown` / `keydown` / `touchstart`.
  Check runs every 15s. Passive scrolling intentionally does not extend a
  session.
- **Absolute timeout**: 8 hours from login. Enforced regardless of activity.
- On 401 from the admin plane, the dashboard redirects to `/login` with
  `?redirect=<current-path>` so the operator lands back where they were.
- The `/v1/auth/introspect` endpoint on the admin plane returns the
  capability set for the supplied key. The dashboard uses this to drive
  capability gating (see next section).
- Introspection clears a stored key only on explicit credential rejection
  (`401`/`403` or `authenticated: false`). A fetch failure, malformed response,
  or proxy/upstream 5xx keeps the key for retry and shows a service-unavailable
  message. Those failures do not advance the invalid-key login lockout.

The login screen displays a "session expired" banner when redirected from an
expired idle/absolute timeout. Manual logout clears `sessionStorage` and
redirects to `/login` without the banner.

## Capability gating

`/v1/auth/introspect` returns a `capabilities` object of boolean flags. The dashboard
hides / disables operator actions that the current key cannot perform:

| Capability | What it gates |
|---|---|
| `admin:tenant:manage` | TenantsView create / edit / suspend / reactivate / close, Emergency Freeze |
| `admin:budget:manage` | Create budget, Freeze/Unfreeze, Fund, bulk budget-action |
| `admin:apikey:manage` | Create / edit / revoke API keys |
| `admin:policy:manage` | Create / edit policies |
| `admin:webhook:manage` | Create / edit / pause / resume / delete webhooks |
| `admin:audit:read` | AuditView (hidden entirely when absent) |
| `runtime:reservation:admin` | ReservationsView force-release |

A read-only operator key (only the `:read` caps) sees every list view but no
write actions — kebabs are empty or disabled with a tooltip. This is the
intended shape; do not "open up" actions client-side if the server will 403
them anyway.

## Cross-surface correlation (trace / request / correlation)

Every HTTP-originated event and audit entry on admin **v0.1.25.31+**
carries a W3C Trace Context `trace_id` (32 hex chars). The admin plane
also emits an `X-Cycles-Trace-Id` response header on every response
(2xx / 4xx / 5xx), and honors inbound `traceparent` → `X-Cycles-Trace-Id`
→ server-generated (in that precedence order) so callers can stitch an
existing distributed trace through the governance plane.

**Operator pivots in the dashboard:**

- AuditView expanded row → **Trace ID** chip → pivots to EventsView
  filtered by `trace_id` (all events emitted by that single HTTP
  request). Use when you have an audit entry and want the events it
  produced.
- EventsView expanded row → **Trace ID** chip → pivots to AuditView
  filtered by `trace_id` (the originating audit entry). Use when you
  have an event and want the operation that caused it.
- **Request ID** chip on either view refilters the same view by
  `request_id` (typically 0–1 row — primary diagnostic lookup).
- All three chips (`trace_id` / `request_id` / `correlation_id`) carry
  a copy-to-clipboard button; tooltip shows the full untruncated value.

Filter inputs on both views accept a pasted `trace_id` (32 hex chars)
or `request_id` directly. `?trace_id=…` and `?request_id=…` URL
deep-links work too — useful for cross-referencing from ticket links.

Against a pre-`v0.1.25.31` admin, the new filter params are silently
ignored per the additive-parameter guarantee, and rows simply render
no trace chip (the field is absent). No regression.

## Troubleshooting

**Login loops back to `/login` on every action.** Idle timeout fired, or the
admin plane 401'd a request. Check admin-plane logs for the 401 reason —
usually a key revoke or a clock skew issue on the admin side. The dashboard
cannot help you diagnose this.

**"Session expired" banner on every login.** `sessionStorage` is being
cleared between page loads. Usually an incognito/private-window artifact, or
a browser extension clearing storage. Use a normal window.

**"Unable to reach the admin server" on login or restore.** The dashboard
retains the submitted/saved key because a network or 5xx failure does not prove
the credential is invalid. Restore admin-plane connectivity, then retry; an
explicit authentication rejection will still clear the key.

**Read-only operator sees blank pages.** Some views require a specific
capability to even render the table (AuditView, ReservationsView). This is
intentional. Check the key's capabilities via `/v1/auth/introspect` and
compare against the table above.

**All list views empty, no error.** Usually the admin plane is up but
returning `total=0`. Check the admin plane directly
(`curl -H "X-Admin-API-Key: ..." http://admin:7979/v1/admin/tenants`). If
that's empty too, the seed data never loaded.

**"A row I know exists isn't showing up in the list."** As of **v0.1.25.46**
terminal-state rows (tenants/budgets `CLOSED`, webhooks `DISABLED`, api-keys
`REVOKED` / `EXPIRED`) are hidden by default on every list view. Check the
**"Show &lt;verb&gt;"** toggle in the filter row — the count next to it
(`Show closed (3)`) tells you how many are currently hidden. Flip it on, or
pick the terminal value in the status dropdown (auto-reveals those rows
even with the toggle off). Toggle state mirrors to `?include_terminal=1` so
a deep-linked list URL carries the operator's preference.

**"A tenant is missing from a tenant dropdown."** As of **v0.1.25.86** the
Budgets, API Keys, Webhooks, and Reservations tenant pickers load the whole
tenant directory (cursor walk, 100 per page) instead of the API's 50-row
default page. The walk is capped at 1,000 tenants; on a larger fleet, tenants
past the cap are absent from the dropdowns. Reach them by deep link
(`/reservations?tenant_id=<id>`, `/budgets?tenant_id=<id>`) or the command
palette — Reservations keeps a deep-linked tenant even when it is beyond the
cap.

**"Budget Activity shows no audit entries."** Before **v0.1.25.86** the row
action filtered on the budget scope, which matches nothing. The admin server
records budget audit entries under two ids: `ledger_id` for create / update /
freeze / unfreeze, and `<scope>:<UNIT>` for funding. The row menu now has two
links, **Activity** and **Funding activity**, one per id. To query by hand:
Audit → Resource type `budget` → Resource ID set to either value.

**"Overview shows `10+` on Budgets with debt / Frozen budgets."** The cards
start with ten rows and request more when closed tenants leave fewer than five
eligible budgets. `N+` means more rows are available. If a request fails or
the page cap is reached before any eligible debt is found, the debt card shows
"Debt details are incomplete." Use **View all** to inspect the budget list.

**"Exported CSV is missing some rows."** Terminal-row cause, as above. Export follows the
visible list — if terminals are hidden, they are not in the export. This
is deliberate ("export what I see"). Flip the toggle on before exporting
if you need the terminals included.

**One list view empty, inline error banner.** The dashboard uses
`Promise.allSettled` on OverviewView so one failing endpoint does not blank
the landing page. Expand the banner to see the failing endpoint. Usually a
version-skew issue — admin plane below the minimum version for a new filter
param or endpoint.

**CORS 403 on writes in dev.** `DASHBOARD_CORS_ORIGIN` on the admin plane
does not include `http://localhost:5173`. See [CORS](#cors).

**"The budget-status donut on Overview isn't drawing."** Two cases. (1) The
fleet is empty — if `budget_counts.{active,frozen,closed,over_limit}` are
all zero, the donut block is intentionally hidden (no empty-chart
placeholder). Create or fund a budget and refresh. (2) The ECharts chunk
failed to load — the chart is lazy-split (`BaseChart-*.js`, ~142 KB gz).
DevTools → Network → look for a failed JS fetch; the Overview shell still
renders its counter strip and attention cards regardless. The container
itself serves `/assets/*` with correct immutable cache headers — a failed
chunk fetch points at an edge proxy / CDN in front rewriting `/assets/*.js`
paths or caching a stale `index.html` in violation of its
`Cache-Control: no-cache` header.

**"Dark-mode palette on a chart looks wrong after a theme toggle."** The
chart theme reactively rebinds when `isDark` flips. If colors look frozen
on the old palette, the browser's service worker may be serving a stale
`BaseChart-*.js` from before a deployment. Hard-refresh (Ctrl+Shift+R)
clears it. (`index.html` is served `no-cache`, so a normal reload picks up
the new asset manifest — persistent staleness means an extension/service
worker or an edge cache ignoring the container's cache headers.)

**Bulk action "N failed" with no dialog.** Older bulk paths (pre-v0.1.25.37
extension) dropped failures to browser console. Open DevTools Console for the
per-row failure reasons. As of v0.1.25.37 extension every bulk surface opens
`BulkActionResultDialog` on any failure.

**Row-select bulk mix-state selection shows all-success toast.** By design —
Tenants/Webhooks/Budgets pre-filter the selection to only rows whose state
would actually change (drops already-in-target-state rows silently to avoid
noisy 409s). If you need to exercise the dialog during testing, use DevTools
Network → Block request URL for the PATCH endpoint.

**Triaging a failing webhook delivery.** Open WebhookDetailView for the
subscription. The delivery-history grid shows the last delivery attempts
with Status / HTTP / Tries / Event ID / **Error** / Time columns. The
`Error` column carries the server's `error_message` — the two most common
values are the receiver's response body (e.g. `HTTP 405` when the endpoint
rejects POST) and `Subscription not active: DISABLED` (emitted after 10
consecutive failures trigger auto-disable). `RETRYING` is yellow, `FAILED`
is red; a `FAILED` row with `HTTP -` typically means the receiver never
responded (timeout / DNS / connection refused) rather than a 2xx. Click
**Copy JSON** on any row to grab `response_status` + `response_time_ms` +
`next_retry_at` + `trace_id` for cross-referencing into EventsView.

**Triaging a bulk action from the audit trail.** Open AuditView, filter by
`operation=bulkActionTenants` (or `…Webhooks` / `…Budgets`), and expand the
row. With admin-server **v0.1.25.30+** the entry renders a structured summary
(header + filter echo + succeeded/failed/skipped sections with per-row error
codes). The raw metadata JSON is available under the "Raw metadata" collapse
for wire-level inspection. Earlier admin versions fall back to the legacy
inline JSON block — upgrade admin to `.30` for the scannable view.

**Triaging a cascade-incomplete tenant.** A CLOSED tenant with non-terminal
owned objects renders an amber **"Cascade incomplete"** banner at the top
of TenantDetailView, above the tombstone. The banner enumerates per-axis
pending counts ("N budgets, N webhooks, N API keys are still non-terminal").
Two populations produce this state: tenants closed on admin **pre-v0.1.25.35**
(cascade semantics did not yet exist) and partial-failure cascades on
`.35+` (admin crash mid-loop, Redis blip between the tenant-status flip
and the per-child writes). Click **Re-run cascade** → confirm in the
dialog. The dashboard re-PATCHes `{"status":"CLOSED"}` on the already-CLOSED
tenant, which is a tenant-level no-op per spec v0.1.25.31 Rule 1(b)
idempotency and drives remaining non-terminal children to their terminal
states per Rule 1(c) convergence. On success the banner disappears. On
failure the dialog surfaces the server error and stays open for retry; if
a specific child repeatedly fails to transition, check the admin plane
logs for the per-child write error (usually a Redis connection issue or a
stale DISABLED-but-not-closed webhook). Operators without
`manage_tenants` see the banner (so they can escalate) but not the
button.
