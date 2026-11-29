# BE-8 — CodeQL rate-limit manual triage

**Verified:** 29 November 2026  
**Scope:** Backend rate-limiting findings only. This document records control evidence; it does not dismiss, suppress, or reclassify CodeQL alerts.

## Scanner evidence

CodeQL run [#46224546483](https://github.com/azaleaforge-ctrl/AzaleaRouter/actions/runs/46224546483) on PR #39 and the latest PR #41 CodeQL run [#46225032746](https://github.com/azaleaforge-ctrl/AzaleaRouter/actions/runs/46225032746) on code/test head `c33c2ac41340139aaae08b8d93e726068e57a951` report the same findings:

- Seven `js/missing-rate-limiting` route sinks in `apps/api/src/routes/auth.ts`: lines 116, 196, 221, 255, 263, 274 and 314.
- One `js/missing-rate-limiting` sink at the gateway route registration in `apps/api/src/routes/gateway.ts:124`.
- One separate frontend `js/identity-replacement` result at `src/components/user/playground.tsx:68`, outside this backend PR.

The query does not model the application's PostgreSQL/HMAC-backed custom limiter. The seven auth-route findings have explicit runtime controls; the gateway finding exposed a real pre-authentication gap and is now covered by PR #41's pre-auth middleware and tests. The latest CodeQL run still reports eight backend sinks (seven auth routes plus the gateway route) and one separate frontend finding. GitHub Advanced Security left an unresolved bot review thread on PR #41 at `apps/api/src/routes/gateway.ts:155` (comment ID `4730020503`); a control-evidence reply was posted, but the thread and alert remain open for independent review. All findings remain visible in SARIF; none has been dismissed or suppressed.

## Auth route control map

| Route | Persistent bucket | Order |
|---|---|---|
| `POST /auth/register` | `signup`, socket peer + normalized email | Before Turnstile and identity-provider/database work |
| `POST /auth/login` | `login`, socket peer + normalized email | Before Turnstile and identity-provider/database work |
| `POST /auth/email/verify` | `verify-email`, socket peer | Before identity-provider verification |
| `POST /auth/email/resend` | `resend-verification`, socket peer + normalized email | Before Turnstile and email-provider work |
| `POST /auth/password/forgot` | `password-reset`, socket peer + normalized email | Before Turnstile and email-provider work |
| `POST /auth/password/reset` | `password-reset-verify`, socket peer | Before identity-provider verification and account mutation |
| `POST /auth/logout` | `logout`, authenticated user ID + socket peer | After session/CSRF verification, before session revocation |

Implementation: `apps/api/src/auth/auth-rate-limiter.ts` uses HMAC-SHA256 over scope and normalized identity, then an atomic PostgreSQL `INSERT ... ON CONFLICT DO UPDATE ... RETURNING` against the unique bucket/window key. Raw email, user ID and IP values are not stored in the rate-limit row. Auth runtime configuration uses 10 hits per 300-second fixed window. `clientAddress` deliberately uses `request.socket.remoteAddress` and does not trust caller-supplied `X-Forwarded-For`.

Existing executable evidence:

- `apps/api/test/auth-rate-limiter.test.ts`: threshold behavior at the limiter unit boundary (fake database).
- `apps/api/test/auth-route-rate-limit.test.ts`: all six public auth operations reject with 429 before Turnstile, provider or account work.
- `apps/api/test/auth-logout-rate-limit.test.ts`: logout consumes its limiter before session revocation.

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
