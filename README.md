# Happy Path: React + NestJS microservices on AWS

A full-stack platform: sign-in with **role-based access control (RBAC)**, a **sales order management**
microservice, and **OpenTelemetry** logging and tracing. It runs on serverless containers (ECS Fargate) and is
deployed by GitHub Actions. The AWS project name is **happy-path**.

| Layer | Tech |
|---|---|
| Frontend | React 19, Vite 8, TypeScript, Tailwind CSS 4, TanStack Query, React Router 8 |
| Identity service (`apps/api`) | NestJS 12 (Node.js 26 LTS): sign-in, Google OAuth2, users, groups, roles, permissions, audit log |
| Sales service (`apps/orders`) | NestJS 12: customers, products, sale orders with an approval workflow |
| Shared package (`packages/platform`) | Permission catalog, auth guard, errors, pagination, JSON logging, OpenTelemetry bootstrap |
| Data | Amazon DynamoDB (on-demand), one table per service |
| Auth | ES256 access tokens signed by **AWS KMS**, rotating refresh tokens, argon2id passwords |
| Events | Transactional outbox: DynamoDB Streams → EventBridge Pipes → EventBridge bus |
| Observability | OpenTelemetry SDK → ADOT collector sidecar → **AWS X-Ray** (traces) + **CloudWatch** (metrics, JSON logs) |
| Hosting | CloudFront + S3 (SPA), ALB + ECS Fargate (both services), Secrets Manager |
| IaC / CI | AWS CDK (TypeScript) with cdk-nag, GitHub Actions (OIDC to AWS) |

```
Browser --> CloudFront --+-- /*            --> S3 (React build, private, OAC + KMS)
                         +-- /api/*        --> ALB --+-- /api/sales/* --> Sales service    --> Orders table --stream--> Pipe --> EventBridge
                                                     +-- /api/*       --> Identity service --> Identity table, KMS (token signing)
                                     every task: app container + ADOT collector --> X-Ray, CloudWatch
```

The SPA and both services share one origin (the Vite proxy locally, CloudFront in AWS), so the session cookies
are first-party and no CORS is needed. Diagrams, request flows, the data model and the security controls are in
**[docs/architecture.md](docs/architecture.md)**.

> **Current state of dev:** the AWS account cannot create CloudFront distributions until AWS Support
> verifies it, so dev runs in the temporary `hosting=alb` mode (plain HTTP, no CloudFront).
> See [Temporary: dev without CloudFront](#temporary-dev-without-cloudfront-hostingalb).

## Features

**Sign-in and sessions** (identity service)
- Local accounts (argon2id, OWASP parameters) and optional **Sign in with Google** (links by verified email)
- Access token: ES256 JWT, 15 minutes, signed by a KMS key whose private half never leaves KMS. Every service
  verifies it with the public key only, so no service except identity can mint tokens
- Refresh token: random, 7 days, stored hashed, **rotated on every use**; re-using an old one (token theft)
  signs the user out everywhere
- Disable a user or "sign out everywhere": refresh stops immediately; access tokens expire within 15 minutes

**RBAC** (identity service, `/api/iam/*`)
- **Permissions** are defined in code ([packages/platform/src/permissions.ts](packages/platform/src/permissions.ts)), with wildcards (`sales.*`, `*`)
- **Roles** group permissions. System roles come from code and are read-only; custom roles are managed through the API
- **Groups** carry roles; members inherit them. Effective permissions = direct roles + group roles
- Guard rails: no privilege escalation (you cannot grant what you do not hold), no self-disable, cannot remove
  the last administrator, system roles cannot change, unique names, roles and groups cannot be deleted while in use
- **Audit log** of every IAM change (who, what, when), kept ~13 months
- Deny by default: every route needs a valid token unless it is marked `@Public()`, plus the permissions in `@RequirePermissions()`

| System role | Permissions |
|---|---|
| `admin` | `*` |
| `iam-admin` | `iam.*` |
| `sales-manager` | `sales.*` |
| `sales-rep` | customers read/write, products read, own orders: read, create, update, submit |
| `viewer` | customers, products and all orders: read only |

**Sales** (sales service, `/api/sales/*`)
- Customers, a product catalog, and sale orders with server-side pricing (integer minor units, 7 % VAT by default)
- Workflow: `DRAFT → SUBMITTED → APPROVED → FULFILLED`, plus reject (back to DRAFT) and cancel, both with a reason
- Reps see and edit only their own orders; **separation of duties**: nobody approves their own order
- Optimistic locking (`version`, HTTP 409 on conflict) and **idempotent order creation** (`Idempotency-Key` header)
- Domain events (`OrderCreated`, `OrderSubmitted`, `OrderApproved`, ...) via a **transactional outbox**: the event
  is saved in the same DynamoDB transaction as the order, so no event is ever lost or published for a change that was not saved

**Observability**
- OpenTelemetry auto-instrumentation (HTTP, Express, AWS SDK) with X-Ray-compatible trace IDs and propagation,
  plus business metrics (`sales.orders.created`, `sales.orders.transitions`, `sales.orders.value`)
- JSON logs with `trace_id` / `aws.xray.trace_id` on every line, so you can jump from a log line to its trace;
  one access-log line per request (route, status, duration, user ID; never bodies or tokens)

## Repository layout

```
apps/
  api/                Identity service (port 3000)
    src/auth/           sign-in, sessions, KMS/local token signer, Google OAuth
    src/iam/            users/groups/roles admin, RBAC rules, audit log, system roles
    src/users/          User entity + repositories (DynamoDB, in-memory)
    src/web-hosting.ts  serves the SPA from the API (hosting=alb only)
    Dockerfile          image: identity service + built SPA (build context = repo root)
  orders/             Sales service (port 3001)
    src/customers/ src/products/ src/orders/   controllers + services
    src/storage/        repositories (DynamoDB, in-memory) incl. the outbox
    Dockerfile
  web/                React SPA (src/hooks/useAuth.ts, src/lib/api.ts)
packages/
  platform/           shared: permissions, AccessTokenGuard, errors, pagination, JsonLogger, telemetry, DynamoDB helpers
infra/                CDK app: app stack per environment + one-time GitHub OIDC stack
docs/                 architecture.md (diagrams)
.github/workflows/    CI: lint, typecheck, test, build, cdk synth; deploy dev on main
docker-compose.yml    DynamoDB Local
```

## Prerequisites

- Node.js 26 LTS (`.nvmrc`) and pnpm 12: `npm i -g pnpm@12` (or `npx pnpm@12 ...`)
- Optional: Docker or Rancher Desktop (DynamoDB Local; also needed for a manual `cdk deploy` of the app stack)
- For deploys: AWS CLI v2 with `aws login` (or SSO) access to the target account

> **Corporate network / TLS inspection (Zscaler):** tools that ship their own certificate list fail with
> `unable to get local issuer certificate`. Never disable TLS checks; trust the corporate root instead:
>
> | Tool | Fix |
> |---|---|
> | Node, npm, pnpm, CDK | `setx NODE_USE_SYSTEM_CA 1` (uses the Windows certificate store) |
> | git | `git config --global http.sslBackend schannel` |
> | AWS CLI v2 | `setx AWS_CA_BUNDLE %USERPROFILE%\.aws\ca-bundle.pem`. The bundle is the CLI's own `cacert.pem` plus the Zscaler root CA |
>
> Open a new terminal after `setx`.

## Run locally

```bash
pnpm install
pnpm dev        # identity :3000, sales :3001, web http://localhost:5173 (no Docker, no .env needed)
```

Both services default to the in-memory store locally (data is lost on restart), and the identity service signs
tokens with a temporary key (restarting it signs everyone out). The sales service fetches that key from
`http://localhost:3000/api/auth/jwks.json`.

**Become an administrator:** add your email to `apps/api/.env` (copy `apps/api/.env.example` if it does not exist):

```
BOOTSTRAP_ADMIN_EMAILS=you@example.com
```

Restart, then register or sign in with that email: you get the `admin` role. Give other users roles with the IAM API
(for example `PUT /api/iam/users/<userId>/roles/sales-rep`). They see the new permissions after their next token
refresh (at most 15 minutes, or immediately after signing in again).

To use DynamoDB Local instead of memory:

```bash
pnpm db:local        # docker compose up DynamoDB Local on :8000
pnpm db:init         # create both tables
# in apps/api/.env and apps/orders/.env: DB_DRIVER=dynamodb
```

To see traces locally, run any OTLP collector (for example Jaeger: `docker run -p 4318:4318 -p 16686:16686 jaegertracing/all-in-one`)
and set `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` in both `.env` files.

If `pnpm dev` fails with `EADDRINUSE`, an old dev server is still running:
`netstat -ano | findstr :3000`, then `taskkill /PID <pid> /T /F` (same for 3001).

### Enable Google sign-in (optional)

1. Google Cloud Console → APIs & Services → Credentials → **Create OAuth client ID** → *Web application*.
2. Authorized redirect URIs: `http://localhost:5173/api/auth/google/callback`
   (and, after deploying with CloudFront, the `GoogleRedirectUri` stack output).
3. Put the client ID and secret into `apps/api/.env` (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`) and restart.

## API

All routes need a signed-in user (cookie from the browser, or `Authorization: Bearer <access token>`) unless marked **public**.
List endpoints take `?limit=` (max 100) and `?cursor=` (from `nextCursor`).

**Identity service: auth**

| Method | Path | Permission | Description |
|---|---|---|---|
| GET | `/api/health` | public | ALB health check |
| GET | `/api/auth/providers` | public | `{ local: true, google: boolean }` |
| GET | `/api/auth/jwks.json` | public | public key for verifying access tokens |
| POST | `/api/auth/register` | public | `{ email, password, name }` → `{ user, permissions }` + session cookies |
| POST | `/api/auth/login` | public | `{ email, password }` → `{ user, permissions }` + session cookies |
| POST | `/api/auth/refresh` | public (refresh cookie) | rotates the refresh token, issues a new access token |
| POST | `/api/auth/logout` | public | revokes the refresh token, clears cookies (204) |
| GET | `/api/auth/me` | signed in | current user with roles, groups and effective permissions |
| GET | `/api/auth/google`, `/api/auth/google/callback` | public | Google sign-in (404 when not configured) |

**Identity service: IAM**

| Method | Path | Permission |
|---|---|---|
| GET | `/api/iam/permissions` | `iam.roles.read` (the catalog) |
| GET | `/api/iam/users`, `/api/iam/users/:id` | `iam.users.read` (detail includes effective permissions) |
| PATCH | `/api/iam/users/:id/status` `{ status: active \| disabled }` | `iam.users.manage` |
| POST | `/api/iam/users/:id/revoke-sessions` | `iam.users.manage` |
| PUT / DELETE | `/api/iam/users/:id/roles/:roleId` | `iam.assignments.manage` |
| GET | `/api/iam/roles`, `/api/iam/roles/:id` | `iam.roles.read` |
| POST / PATCH / DELETE | `/api/iam/roles[/:id]` `{ name, description, permissions }` | `iam.roles.manage` |
| GET | `/api/iam/groups`, `/api/iam/groups/:id`, `/api/iam/groups/:id/members` | `iam.groups.read` |
| POST / PATCH / DELETE | `/api/iam/groups[/:id]` `{ name, description }` | `iam.groups.manage` |
| PUT / DELETE | `/api/iam/groups/:id/members/:userId`, `/api/iam/groups/:id/roles/:roleId` | `iam.assignments.manage` |
| GET | `/api/iam/audit?month=YYYY-MM` | `iam.audit.read` |

**Sales service**

Money is an integer in minor units (`12900` = 129.00 THB). Updates send the `version` they read.

| Method | Path | Permission |
|---|---|---|
| GET | `/api/sales/health` | public |
| GET | `/api/sales/customers[/:id]` | `sales.customers.read` |
| POST / PATCH | `/api/sales/customers[/:id]` | `sales.customers.write` |
| DELETE | `/api/sales/customers/:id?version=` | `sales.customers.delete` |
| GET | `/api/sales/products[/:id]` (`?includeInactive=true`) | `sales.products.read` |
| POST / PATCH | `/api/sales/products[/:id]` (deactivate with `active: false`) | `sales.products.write` |
| GET | `/api/sales/orders` (`?status=`, `?customerId=`, `?mine=true`) | `sales.orders.read`; without `read_all` you only get your own |
| GET | `/api/sales/orders/:id` | `sales.orders.read` (own) or `read_all` |
| POST | `/api/sales/orders` `{ customerId, items: [{ productId, quantity }], notes }` + optional `Idempotency-Key` header | `sales.orders.create` |
| PATCH | `/api/sales/orders/:id` (DRAFT only) | `sales.orders.update` (own) or `update_all` |
| POST | `/api/sales/orders/:id/submit` | `sales.orders.submit` (own) |
| POST | `/api/sales/orders/:id/approve`, `/reject` (reason required) | `sales.orders.approve`, never your own order |
| POST | `/api/sales/orders/:id/fulfill` | `sales.orders.fulfill` |
| POST | `/api/sales/orders/:id/cancel` (reason required) | `sales.orders.cancel` |

Add an endpoint: put `@RequirePermissions('some.permission')` on it (add the permission to the catalog first) and
read the caller with `@CurrentPrincipal()`.

## Quality gates

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm build
pnpm synth            # builds web, then cdk synth (fails on unacknowledged cdk-nag errors)
```

## Deploy to AWS

Region: **ap-southeast-2** (Sydney). An organization SCP blocks CloudFormation in ap-southeast-1.

| Stack | Deployed by | Contents |
|---|---|---|
| `happy-path-github-oidc` | you, once per account, from a laptop | GitHub OIDC provider + role `happy-path-github-deploy` |
| `happy-path-dev` | GitHub Actions on every push to `main` | VPC, two DynamoDB tables, KMS signing key, EventBridge bus + pipe, ECS cluster with two services, ALB, and CloudFront + S3 unless `hosting=alb` |

Deploys to UAT and prod go through the pipeline. From a laptop, only run the one-time setup and **dev** in a sandbox account.

### One-time setup (laptop, `aws login`)

```powershell
winget install Amazon.AWSCLI                 # AWS CLI v2, then open a new terminal
aws login                                    # sign in with your console credentials; choose ap-southeast-2
aws sts get-caller-identity                  # check that the account is the right one
cd infra
pnpm exec cdk bootstrap                      # once per account/region
pnpm exec cdk deploy happy-path-github-oidc  # prints the output DeployRoleArn
```

Before deploying, check these values in `infra/cdk.json`:

- `githubSubjectPrefix`: the start of the GitHub OIDC token's `sub` claim. This repo uses GitHub's
  immutable subject format (`repo:<owner>@<id>/<repo>@<id>`). Look it up with
  `gh api repos/<owner>/<repo>/actions/oidc/customization/sub` (field `sub_claim_prefix`).
  If this is wrong, the deploy job fails with `Not authorized to perform sts:AssumeRoleWithWebIdentity`.
- `githubOidcProviderArn`: set it if the account already has a GitHub OIDC provider
  (IAM → Identity providers → `token.actions.githubusercontent.com`). Only one is allowed per account.
- `bootstrapAdminEmails`: the email(s) that become administrator on first sign-in in AWS.

Then, in GitHub → repo **Settings** (or with the `gh` CLI):

1. **Environments** → *New environment* `dev`, with deployment branches restricted to `main`.
2. **Secrets and variables → Actions → Variables**:
   - `AWS_DEPLOY_ROLE_ARN` = the `DeployRoleArn` output (`arn:aws:iam::<account>:role/happy-path-github-deploy`)
   - `AWS_REGION` = `ap-southeast-2`
   - `HOSTING` (optional) = `alb`, see below
   - `GOOGLE_SECRET_NAME` (optional) = `happy-path/dev/google-oauth`

Push to `main` (or *Actions → ci → Run workflow*). The `deploy-dev` job deploys `happy-path-dev`, and the app URL
is shown on the run summary.

The deploy role can only assume the CDK bootstrap roles, and only from this repo's `dev` environment.
No AWS keys are stored in GitHub.

> **Upgrading an existing dev stack to the RBAC + sales version** replaces the old users table with the new
> identity table (new key schema), so existing dev accounts are deleted. Register again after the deploy.

### Where to look in AWS

| What | Where |
|---|---|
| Traces, service map, latency | CloudWatch → **X-Ray traces** / **Trace map** (services `identity`, `sales`) |
| Logs | CloudWatch Logs: `IdentityLogs…`, `SalesLogs…` log groups (JSON; search by `trace_id`, `userId`, `route`) |
| Metrics | CloudWatch → Metrics → namespace **HappyPath** (HTTP latency per route, `sales.orders.*`); Container Insights for CPU/memory |
| Order events | EventBridge → event bus `happy-path-dev` (source `happy-path.sales`, 30-day archive for replay); failed deliveries in the `OrderEventsDlq` SQS queue |

### Temporary: dev without CloudFront (`hosting=alb`)

New AWS accounts can be blocked from creating CloudFront distributions ("Your account must be verified
before you can add new CloudFront resources"). Until AWS Support verifies the account, dev can run without
CloudFront and S3:

```
Browser --HTTP--> ALB --+-- /api/sales/* --> Sales service
                        +-- everything else --> Identity service (also serves the React build)
```

- **Turn on:** set the GitHub repo variable `HOSTING=alb` (or pass `-c hosting=alb` locally). It is refused for uat and prod.
- **Limits:** plain HTTP, so use test accounts and test passwords only. There are no CloudFront security headers or edge cache.
  Google login does not work, because Google needs an https redirect URI.
- **Turn off:** delete the `HOSTING` variable and re-run the workflow. CloudFront and S3 come back, and the app URL
  changes to `https://<id>.cloudfront.net`.

### Optional: Google login in AWS

Store the OAuth client in Secrets Manager (never in code or CDK context):

```bash
aws secretsmanager create-secret --name happy-path/dev/google-oauth \
  --secret-string '{"clientId":"<id>","clientSecret":"<secret>"}'
```

### Manual deploy of dev (laptop; Docker must be running to build the images)

```bash
pnpm --filter web build
pnpm --filter infra exec cdk deploy happy-path-dev -c env=dev -c googleSecretName=happy-path/dev/google-oauth
```

Stack outputs: `AppUrl` (open it), `GoogleRedirectUri`, `IdentityTableName`, `OrdersTableName`, `EventBusName`,
`TokenSigningKeyArn`, `AlbDnsName`.

To stop paying for dev when it is not in use: `cd infra; pnpm exec cdk destroy happy-path-dev`
(the next push to `main` recreates it, with empty tables).

### CDK context

| Key | Default | Purpose |
|---|---|---|
| `projectName` | `happy-path` | Stack names, role name, `Project` tag, CloudWatch namespace |
| `env` | `dev` | `dev` / `uat` / `prod`. Prod: 2-10 tasks per service, 2 NAT gateways, 10 % trace sampling, RETAIN data, deletion protection |
| `hosting` | `cloudfront` | `alb` = temporary dev-only mode without CloudFront (see above) |
| `bootstrapAdminEmails` | none | Comma-separated emails that get the `admin` role on first sign-in |
| `githubRepo` | `teetat-nit/AWS-Start-POC-Applicaton` | Repo allowed to deploy (enables the `-github-oidc` stack) |
| `githubSubjectPrefix` | `repo:<githubRepo>` | Start of the OIDC `sub` claim (immutable subject format, see above) |
| `githubEnvironments` | `dev` | Comma-separated GitHub environments trusted by the deploy role |
| `githubOidcProviderArn` | none | Reuse an existing GitHub OIDC provider instead of creating one |
| `googleSecretName` | none | Secrets Manager secret `{clientId, clientSecret}`; enables Google login |
| `albCertificateArn` + `apiOriginDomain` | none | HTTPS from CloudFront to the ALB (recommended beyond the POC) |
| `tags` | see `cdk.json` | `Owner`, `CostCenter` (+ `Project`, `Environment`) on every resource |

### CI/CD (GitHub Actions)

`.github/workflows/ci.yml` runs all gates on every PR. On `main` it deploys `happy-path-dev` when the repo variable
`AWS_DEPLOY_ROLE_ARN` is set (see the one-time setup above). Optional variables: `AWS_REGION`, `HOSTING`,
`GOOGLE_SECRET_NAME`.

## Scalability, performance and security notes

- **Stateless services** on Fargate scale out on CPU (60 %) and on requests per task (1000); authorization needs no
  database call per request because permissions travel in the signed access token
- **DynamoDB on-demand**, one table per service, with access patterns served by keys and GSIs (no scans);
  cursor pagination everywhere; AWS SDK keep-alive connections; DynamoDB traffic stays in the VPC (gateway endpoint)
- **Least privilege per service**: separate task roles; only identity can `kms:Sign`; sales can only read the public key
  and its own table; the CI role can only assume the CDK bootstrap roles
- **Defense in depth**: deny-by-default guard, input validation (unknown fields rejected), rate limiting, Helmet
  headers, httpOnly/SameSite cookies, no secrets in env vars or code, cdk-nag in CI

## Production hardening (before going beyond the POC)

cdk-nag findings acknowledged for the POC (see `addNagSuppressions` in `infra/lib/poc-stack.ts`) and known gaps:

- [ ] Ask AWS Support to verify the account for CloudFront, then remove the `HOSTING=alb` variable
- [ ] Custom domain + ACM certificate on CloudFront; set `albCertificateArn`/`apiOriginDomain` for TLS to the ALB
- [ ] AWS WAF on CloudFront (rate-based + AWS managed rules)
- [ ] Access logs for ALB, CloudFront and S3
- [ ] Rotate the origin-verify secret; plan KMS signing-key rotation (asymmetric keys have no automatic rotation:
      create a new key, publish both public keys, switch signing, retire the old key)
- [ ] Account lockout and email verification for local sign-up; MFA for administrators
- [ ] Distributed rate limiting (the current throttler is per task, in memory) or WAF rate rules
- [ ] CloudWatch alarms (5xx, latency, unhealthy hosts, DynamoDB throttles, pipe DLQ depth) and dashboards
- [ ] Hot partitions at very high volume: the order-status index (`STATUS#<status>`) and the order-number counter
      are single partitions; shard them if one status receives more than ~1000 writes per second
- [ ] Admin UI for users, groups and roles (the API is complete; the SPA only shows your permissions today)

## Deviations from the WGCL standard stack

This POC uses **NestJS** (standard: FastAPI) and **React** (standard: Nuxt; React needs Tech Lead approval),
and app-managed accounts with self-built RBAC (standard: Amazon Cognito federated with Entra ID). Get Tech Lead
sign-off before production use. Moving sign-in to Cognito later replaces `apps/api/src/auth`; the RBAC model,
the permission guard and the sales service stay the same, because they only depend on the access-token claims.
