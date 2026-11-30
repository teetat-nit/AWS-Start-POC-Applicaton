# CLAUDE.md

pnpm workspace: `apps/api` (identity service: auth + RBAC, NestJS 12), `apps/orders` (sales service, NestJS 12),
`packages/platform` (shared code), `apps/web` (React 19 + Vite 8), `infra` (AWS CDK). See README.md and docs/architecture.md.

## Commands
- Install: `pnpm install` (on the corporate network set `NODE_USE_SYSTEM_CA=1`; never disable strict-ssl)
- Dev: `pnpm dev` (identity :3000, sales :3001, web :5173 with `/api/sales` and `/api` proxies). Both services default to the in-memory store locally; optional config in `apps/*/.env` (copy `.env.example`)
- Gates: `pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm synth` (root scripts build `@happy-path/platform` first; run `pnpm build:platform` after changing it when working inside one app)
- `main` is protected: work on a branch and open a pull request (CI `verify` must pass)

## Conventions
- Services: controllers thin → services (business rules) → repositories (abstract class + DynamoDB + in-memory implementation). Throw `DomainError` subclasses (generic ones from `@happy-path/platform`, service-specific ones declare `httpStatus`); `DomainExceptionFilter` maps them, never throw Nest HTTP exceptions from services.
- Authorization: the global `AccessTokenGuard` denies by default. Mark public routes `@Public()`, protect others with `@RequirePermissions(...)`, read the caller with `@CurrentPrincipal()`. New permissions go in `packages/platform/src/permissions.ts`; built-in roles in `apps/api/src/iam/system-roles.ts`. Resource rules (ownership, separation of duties) live in the service.
- Never weaken the RBAC guard rails in `IamService` (no privilege escalation, no lock-out, audit every change).
- DTOs use class-validator; the global ValidationPipe rejects unknown fields. DTO instances define every property, so drop `undefined` before spreading into entities.
- DynamoDB: one table per service, single-table design (`pk`/`sk`, `gsiNpk`/`gsiNsk`, `ttl`); keys documented at the top of each `dynamodb-*.repository.ts`. Use conditional writes / transactions, never scans. Sales changes write their outbox `EVENT` item in the same transaction.
- Money is an integer in minor units. Updates use optimistic locking (`version`).
- Config only via `loadAppConfig` / `loadSalesConfig`, injected with `@Inject(APP_CONFIG | SALES_CONFIG)`. Add new env vars there, in `.env.example`, and in the CDK task definition (secrets via Secrets Manager).
- Never return `User` to clients; use `toPublicUser` / `toAdminUserView`. Never log tokens, passwords or request bodies.
- Telemetry: `src/tracing.ts` must stay the first import in `main.ts`. Log through Nest's `Logger` (JSON with trace IDs in AWS).
- Module format follows the Nest 12 starter: `module: nodenext`, CommonJS output; Jest runs with `--experimental-vm-modules`.
- TypeScript is pinned to `~6.0` (TS 7 not yet supported by ts-jest / typescript-eslint).
- pnpm keeps its 1-day `minimumReleaseAge` guard: widen version ranges rather than adding excludes. Keep one NestJS version across the workspace (`pnpm -r update "@nestjs/*"`).
- Web: server state through TanStack Query hooks in `src/hooks`, HTTP only through `src/lib/api.ts` (handles token refresh).
- Infra: cdk-nag v3 (`Validations.of(...)`); acknowledge findings with a reason, never disable the plugin. The ADOT collector image is pinned in `poc-stack.ts`.
