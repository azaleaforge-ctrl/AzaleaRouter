# BE-8 — CodeQL rate-limit manual triage

**Verified:** 2 December 2026  
**Scope:** Backend rate-limiting findings only. This document records control evidence; it does not dismiss, suppress, or reclassify CodeQL alerts.

## Scanner evidence

Historical CodeQL runs [#46224546483](https://github.com/azaleaforge-ctrl/AzaleaRouter/actions/runs/46224546483) on PR #39 and [#46225032746](https://github.com/azaleaforge-ctrl/AzaleaRouter/actions/runs/46225032746) on PR #41 reported the original findings. The current PR #45 CodeQL run [#46348920301](https://github.com/azaleaforge-ctrl/AzaleaRouter/actions/runs/46348920301) on head `5dd7a720c47c0d046dda35783383efec71a79873` still reports the same nine SARIF results, now at these locations:

- Seven `js/missing-rate-limiting` route sinks in `apps/api/src/routes/auth.ts`: lines 126, 207, 233, 267, 276, 288 and 328.
- One `js/missing-rate-limiting` sink at the gateway route registration in `apps/api/src/routes/gateway.ts:124`.
- One separate frontend `js/identity-replacement` result at `src/components/user/playground.tsx:68`, outside this backend PR.

The query does not model the application's PostgreSQL/HMAC-backed custom limiter. PR #45 now adds an independent persistent socket-peer bucket (60/300s) before all six public auth POST handlers and separate email buckets for registration, login, resend and recovery, closing the prior IP-plus-email rotation bypass. The seven auth-route findings remain in SARIF because CodeQL does not model the custom limiter. The gateway finding exposed a real pre-authentication gap and is now covered by PR #41's pre-auth middleware and tests. The current PR #45 run still reports eight backend sinks (seven auth routes plus the gateway route) and one separate frontend finding. GitHub Advanced Security left an unresolved bot review thread on PR #41 at `apps/api/src/routes/gateway.ts:155` (comment ID `4730020503`); a control-evidence reply was posted, but the thread and alert remain open for independent review. All findings remain visible in SARIF; none has been dismissed or suppressed.

PR #45 exact-head evidence: workspace CI [#46348920288](https://github.com/azaleaforge-ctrl/AzaleaRouter/actions/runs/46348920288) passed frozen install, moderate/high/critical dependency audit, lint, frontend typecheck/build/tests, PostgreSQL schema/migrations, database/catalog/billing/API/OpenAPI/worker checks. API suite: 74 passed, 0 failed; worker suite: 15 passed, 0 failed. The new auth shared-IP, per-email and logout ordering tests passed, as did the PostgreSQL auth-limiter integration test. Gitleaks [#46348920292](https://github.com/azaleaforge-ctrl/AzaleaRouter/actions/runs/46348920292) passed. CodeQL [#46348920301](https://github.com/azaleaforge-ctrl/AzaleaRouter/actions/runs/46348920301) completed successfully but uploaded the nine findings listed above; workflow success is not a zero-finding or independent security sign-off.

## Newly surfaced critical dependency advisory — 2 December 2026

PR #47's documentation-inclusive head `eda27347bd3ec5ca31a910761d4a35990655c2a8` exposed a new critical dependency audit failure in workspace CI [#46804255100](https://github.com/azaleaforge-ctrl/AzaleaRouter/actions/runs/46804255100). The lockfile resolved `cross-spawn@7.0.6` through the `foreground-child@3.3.1` and ESLint dependency snapshots. GitHub-reviewed advisory [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) / CVE-2026-137199 describes Windows command injection when batch-file arguments are forwarded through `cmd.exe`; affected versions are `>=7.0.0 <7.1.0`, with 7.1.0 listed as the first patched version. The advisory is Critical (CVSS 9.2). This is a dependency-audit blocker; workflow success on the previous code/test head does not waive it.

The remediation branch `security/cross-spawn-7-1-2-be8` adds a root pnpm override from the locked 7.0.6 selector to 7.1.2 and updates both the package and snapshot references in `pnpm-lock.yaml`. The selected registry tarball is `https://registry.npmjs.org/cross-spawn/-/cross-spawn-7.1.2.tgz`, with integrity `sha512-8BPK2r+sKWC8sDinRwLwrFMq2lXTBBwzYYEB9LiCznfMurOi4FOvQflq3XOLGG+HPdMSVpe+k/s96+AtDEOgPg==`; its published dependency set remains `path-key`, `shebang-command`, and `which`. The exact-head frozen install and moderate/high/critical audit have not yet run on this remediation head; do not mark the advisory fixed until those checks pass and the lockfile contains no affected cross-spawn copy.

## Auth route control map

| Route | Persistent buckets | Order |
|---|---|---|
| All six public auth POST routes | `auth:ip`, socket peer, 60 hits / 300 seconds | After allowed-origin check and before request-body schema, Turnstile, provider, or account work |
| `POST /auth/register` | `signup:email`, normalized email, 5 hits / 300 seconds | After shared IP bucket and schema validation |
| `POST /auth/login` | `login:email`, normalized email, 10 hits / 300 seconds | After shared IP bucket and schema validation |
| `POST /auth/email/verify` | Shared `auth:ip` bucket only | Before identity-provider verification |
| `POST /auth/email/resend` | `resend-verification:email`, normalized email, 5 hits / 300 seconds | Before Turnstile and email-provider work |
| `POST /auth/password/forgot` | `password-reset:email`, normalized email, 5 hits / 300 seconds | Before Turnstile and email-provider work |
| `POST /auth/password/reset` | Shared `auth:ip` bucket only | Before identity-provider verification and account mutation |
| `POST /auth/logout` | Shared `auth:ip` (60 / 300 seconds) plus `logout:user` (30 / 300 seconds) | After session/CSRF verification, before session revocation |

Implementation: `apps/api/src/auth/auth-rate-limiter.ts` uses HMAC-SHA256 over scope and normalized identity, then an atomic PostgreSQL `INSERT ... ON CONFLICT DO UPDATE ... RETURNING` against the unique bucket/window key. Raw email, user ID and IP values are not stored in the rate-limit row. The default per-identity threshold remains 10 hits per 300-second fixed window; `consume()` accepts an explicit positive safe-integer override for the shared IP (60) and logout-user (30) buckets. `clientAddress` deliberately uses `request.socket.remoteAddress` and does not trust caller-supplied `X-Forwarded-For`.

### 30 November — close the IP-plus-email rotation bypass

The previous identity key combined socket peer and email in one bucket. An attacker could rotate email values to obtain a fresh bucket on every attempt, so it did not impose an independent per-IP ceiling. Public auth POST routes now consume a shared `auth:ip` bucket (60 / 300 seconds) before schema validation and external identity work, then apply separate normalized-email buckets for register (5), login (10), resend verification (5), and password recovery (5). Email verification/password reset are covered by the shared IP bucket; logout applies the shared IP bucket plus a separate user bucket. Both dimensions remain persistent, atomic, HMAC-only PostgreSQL records across API instances. This is defense-in-depth and does not trust forwarded headers before D-02 proxy approval.

Existing executable evidence:

- `apps/api/test/auth-rate-limiter.test.ts`: threshold behavior at the limiter unit boundary (fake database).
- `apps/api/test/auth-route-rate-limit.test.ts`: all six public auth operations reject on the shared IP bucket before Turnstile, provider or account work; a separate login test verifies the email bucket is applied after the IP bucket and before Turnstile/provider work.
- `apps/api/test/auth-rate-limiter.test.ts`: explicit shared-IP threshold override is tested independently from the default identity threshold.
- `apps/api/test/auth-logout-rate-limit.test.ts`: logout consumes shared IP and user buckets before session revocation.

### 2 December — align pre-parser allowlist with Express route matching

The early public-auth guard must match the router's actual path semantics. Express defaults to case-insensitive routing and non-strict trailing-slash handling. A literal lowercase/no-trailing-slash set check therefore allowed route variants such as `/API/V1/AUTH/LOGIN/` to reach the same auth handler while skipping the pre-parser IP bucket; the route-level fallback still ran, but only after JSON parsing.

PR #51 normalizes only the request path used for this six-route allowlist: lowercase plus bounded trailing-slash removal. The allowlist itself and HTTP method gate remain unchanged. Regression tests send malformed JSON to uppercase/trailing-slash and trailing-slash variants and assert the shared `auth:ip` bucket returns 429 before the JSON parser can return 400. The normalizer uses a simple bounded loop, not an attacker-controlled regular expression.

## Gateway finding and remediation

Before PR #41, the gateway registered API-key authentication as its first route middleware. The per-key `UsageService.preflight()` ran only after successful API-key authentication, so invalid-key attempts could reach the API-key hash lookup without an IP-level pre-auth limit. That is a real gap; the per-key RPM control alone does not protect the authentication lookup.

PR #41 adds:

1. A readiness guard before authentication. A disabled/unapproved/unsettled gateway returns 503 without performing an API-key lookup.
2. A persistent `gateway-auth` IP bucket before `createApiKeyAuthentication`, using the socket peer address.
3. A 60-second fixed window with a 600-attempt ceiling per socket peer. This is a conservative pre-auth ceiling; authenticated traffic remains governed by each key's configured RPM and concurrency limits.
4. Startup validation requiring `AUTH_RATE_LIMIT_HASH_KEY` whenever `GATEWAY_ENABLED=true`.
5. A fail-closed router construction check when the gateway is otherwise ready but the pre-auth limiter is absent.

After successful API-key authentication, `UsageService.preflight()` still locks the API-key row, revalidates owner/status/expiry, increments the persistent per-key RPM window, and checks active concurrency leases before catalog lookup. `UsageService.begin()` repeats the authoritative concurrency check inside the reservation transaction.

PR #41 exact-head test evidence — code/test head `c33c2ac41340139aaae08b8d93e726068e57a951`:

- Gateway HTTP test verifies the pre-auth limiter rejects before API-key authentication and that a spoofed `X-Forwarded-For` value is not trusted.
- Gateway construction test verifies ready configuration fails closed without a persistent pre-auth limiter; the readiness guard returns 503 before auth when the gateway is not enabled/approved/settled.
- DATABASE_URL-gated PostgreSQL integration test executed (not skipped): 12 concurrent attempts to a 3-hit window produced exactly 3 accepted and 9 rejected, the persisted HMAC digest contained no raw identity, and the next fixed window started with a fresh count. The test passed in 453.6 ms.
- Exact-head workspace CI [#46225032750](https://github.com/azaleaforge-ctrl/AzaleaRouter/actions/runs/46225032750), CodeQL [#46225032746](https://github.com/azaleaforge-ctrl/AzaleaRouter/actions/runs/46225032746) and Gitleaks [#46225032842](https://github.com/azaleaforge-ctrl/AzaleaRouter/actions/runs/46225032842) passed on the code/test head. The API suite reported 68 tests, 0 failures and 0 skipped. Workspace CI also passed frozen-lockfile installation, moderate/high/critical dependency audit, lint, typecheck, build, database schema/migrations, frontend, catalog, billing, OpenAPI and worker checks.
- CodeQL workflow success means analysis/SARIF upload completed; it is not a zero-findings result or independent security approval.

Existing gateway evidence:

- `apps/api/test/gateway.test.ts`: per-key preflight rejection before catalog lookup and single-count handoff to usage reservation.
- `packages/billing/test/usage-preflight.integration.test.ts`: five concurrent PostgreSQL preflights against a two-RPM key yield exactly two accepted and three rejected, and a revoked key is rejected.

## Limitations and launch gates

- The 600/minute gateway pre-auth ceiling is a reversible technical default and must be tuned from observed traffic before public traffic is enabled.
- D-02 proxy topology remains OPEN. Because forwarded headers are not trusted, users behind one reverse proxy may share its socket-peer bucket until a trusted-proxy topology is explicitly designed and reviewed. Do not enable proxy-header trust as an unreviewed workaround.
- The gateway remains disabled unless the upstream commercial approval reference, upstream secret, wallet/usage settlement and other existing startup gates are satisfied. This PR does not enable the gateway or paid traffic.
- The seven auth findings may remain in CodeQL because the query does not recognize the custom persistent limiter. Preserve the SARIF results and this evidence for independent security review; do not suppress or dismiss them solely on this basis.
- The separate frontend identity-replacement finding is not changed in this backend PR and requires a separately scoped frontend fix.
- Independent threat modeling and penetration review remain outstanding. A passing workflow is not a penetration-test sign-off.
