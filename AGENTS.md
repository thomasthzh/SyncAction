# SyncAction — Agent & Automation Guidelines

## Disjoint Loop Domains (Do Not Collide Across Parallel PRs)

Split automated/parallel PRs strictly along non-overlapping workspace boundaries:

- **Browser Extension**: `apps/extension/` (UI, replica persistence, drawing/annotation runtime,
  idle & tab-storm performance)
- **Superadmin Console**: `apps/superadmin/` (admin console UI and hardening tests)
- **Realtime Sync Services**: `packages/sync/` (room sequencer, presence, pointer, annotation, media
  group services)
- **Server & Identity**: `apps/server/` and `packages/identity/` (authentication, revocation
  outbox/relay, WebSocket lifecycle)

**Collision Rules**:

- Never open parallel PRs that simultaneously edit `apps/server/src/sync-socket.ts` or
  `packages/sync/src/presence-service.ts`.
- Avoid mixing cross-domain refactors (e.g., `packages/identity/` + `apps/extension/`) inside a
  single automated PR unless required to keep the build and integration suite green.

## Mandatory Verification Gate

Every PR must pass `.github/workflows/ci.yml` (Ubuntu + PostgreSQL 17). Run the full gate before
opening or updating a PR:

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm test:integration # requires PostgreSQL 17 via TEST_DATABASE_URL
```

Release tooling contracts (`pnpm test:tooling`) are included in `pnpm test` and verified separately
in CI.

## Repeatable Performance & Regression Targets

Prefer scoped, measurable improvements against these existing suites:

- `apps/extension/test/vnext-idle-performance.test.ts`
- `apps/extension/test/vnext-ui-performance.test.tsx`
- `apps/extension/test/realtime-performance.test.ts`
- `apps/extension/test/annotation-replica.test.ts`
- `packages/sync/test/presence-service.test.ts`
- `packages/sync/test/presence-service.integration.test.ts`

## Identity Revocation & Session Validation Contract

- Persist account/session revocation events transactionally into `identity_revocation_outbox` and
  dispatch cross-instance notifications via `PostgresIdentityRevocationPublisher` /
  `IdentityRevocationRelay` (`LISTEN/NOTIFY`). Never re-introduce
  `NULL_IDENTITY_REVOCATION_EVENT_SINK` in production wiring (`apps/server/src/main.ts`,
  `apps/superadmin/src/main.ts`).
- Keep monotonic `users.authorization_version` increments
  (`authorization_version = authorization_version + 1`) on password initialization, password change,
  password reset completion, and logout/revocation paths (preserving only the caller's session token
  family where intended).
- Route all session-state checks through `resolveActiveDeviceSession` (`@syncaction/identity`) and
  `requireActiveDeviceSession` (`@syncaction/sync`) with fail-closed bounded revalidation and
  two-phase socket eviction in `apps/server/src/sync-socket.ts`. Do not add redundant route-level
  token re-lookups.
- Suspended/revoked accounts must reject sync operations with `SYNC_AUTH_REQUIRED` (not
  `ROOM_NOT_FOUND`).
