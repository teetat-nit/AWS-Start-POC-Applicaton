# Happy Path: Cloud Architecture

This document describes how the Happy Path platform (this repository) runs on AWS: the services, the
infrastructure, how requests, tokens and events flow, how code gets deployed, and which security controls are in
place. Everything here is defined in code. The source of truth is [`infra/lib/poc-stack.ts`](../infra/lib/poc-stack.ts),
[`infra/lib/github-oidc-stack.ts`](../infra/lib/github-oidc-stack.ts) and [`.github/workflows/ci.yml`](../.github/workflows/ci.yml).

The diagrams use Mermaid and render on GitHub and in VS Code (with a Mermaid preview extension).

| | |
|---|---|
| AWS project name | `happy-path` |
| Region | `ap-southeast-2` (Sydney) |
| Environments | `dev` (deployed), `uat` and `prod` (defined in code, not deployed yet) |
| Stacks | `happy-path-<env>` (application), `happy-path-github-oidc` (CI access, one per account) |
| Hosting modes | `cloudfront` (target design), `alb` (temporary, dev only, used today) |

---

## 1. System overview

```mermaid
flowchart LR
    user(["User<br/>web browser"])
    google["Google<br/>OAuth 2.0 / OIDC<br/>(optional)"]
    dev(["Developer"])
    gh["GitHub<br/>repo + Actions"]
    consumers["Future consumers<br/>invoicing, notifications, reporting"]

    subgraph aws["AWS account · ap-southeast-2"]
        spa["React SPA"]
        identity["Identity service<br/>sign-in · RBAC · audit"]
        sales["Sales service<br/>customers · products · orders"]
        bus["EventBridge bus<br/>order events"]
        obs["X-Ray + CloudWatch<br/>traces · metrics · logs"]
    end

    user -- "HTTPS, one origin" --> spa
    spa -- "/api/auth, /api/iam" --> identity
    spa -- "/api/sales" --> sales
    user -. "Sign in with Google" .-> google
    google -. "redirect with auth code" .-> identity
    sales -- "OrderCreated, OrderApproved, ..." --> bus
    bus -.-> consumers
    identity --> obs
    sales --> obs
    dev -- "git push / pull request" --> gh
    gh -- "OIDC role, cdk deploy" --> aws
```

| Component | Code | Responsibility | Data |
|---|---|---|---|
| React SPA | `apps/web` | UI; refreshes the session automatically on 401 | none (cookies only) |
| Identity service | `apps/api` | Sign-in (password, Google), sessions, users, groups, roles, permissions, audit log | Identity table, KMS signing key |
| Sales service | `apps/orders` | Customers, product catalog, sale orders and their workflow, order events | Orders table |
| Platform package | `packages/platform` | Shared permission catalog, access-token guard, errors, pagination, JSON logger, OpenTelemetry | none |

The browser talks to both services on the **same origin**, so the httpOnly session cookies are first-party and no
CORS is needed. Services never share a table; they share only the permission catalog (code) and the token format.

---

## 2. AWS architecture: target design (`hosting=cloudfront`)

This is the intended design for all environments. It needs CloudFront to be enabled on the account
(see [section 3](#3-aws-architecture-current-dev-hostingalb) for today's dev setup).

```mermaid
flowchart TB
    user(["Browser"])

    subgraph edge["Edge (global)"]
        cf["CloudFront<br/>HTTPS · security headers<br/>SPA rewrite"]
    end

    subgraph region["AWS region ap-southeast-2"]
        s3[("S3 web bucket<br/>private · KMS · OAC")]

        subgraph vpc["VPC · 2 Availability Zones"]
            subgraph pub["Public subnets"]
                alb["Application Load Balancer<br/>default 403 · forwards only with X-Origin-Verify<br/>/api/sales/* → sales · /api/* → identity"]
                nat["NAT gateway"]
            end
            subgraph priv["Private app subnets"]
                subgraph idTask["Identity task (Fargate)"]
                    idApp["identity :3000"]
                    idOtel["ADOT collector"]
                end
                subgraph salesTask["Sales task (Fargate)"]
                    salesApp["sales :3001"]
                    salesOtel["ADOT collector"]
                end
            end
            gwe["DynamoDB gateway endpoint"]
        end

        idTable[("Identity table<br/>users · roles · groups<br/>sessions · audit")]
        ordersTable[("Orders table<br/>customers · products<br/>orders · outbox")]
        kms["KMS key ECC_NIST_P256<br/>SIGN_VERIFY"]
        pipe["EventBridge Pipe<br/>filter: new EVENT items"]
        bus["EventBridge bus<br/>+ 30-day archive"]
        dlq["SQS dead-letter queue"]
        xray["AWS X-Ray"]
        cw["CloudWatch<br/>Logs · Metrics (EMF)"]
        sm["Secrets Manager<br/>origin-verify · Google OAuth"]
    end

    user -- HTTPS --> cf
    cf -- "/* cached" --> s3
    cf -- "/api/* + secret header" --> alb
    alb --> idApp
    alb --> salesApp
    idApp -- "kms:Sign" --> kms
    salesApp -- "kms:GetPublicKey" --> kms
    idApp --> gwe --> idTable
    salesApp --> gwe --> ordersTable
    ordersTable -- "DynamoDB stream" --> pipe --> bus
    pipe -. "failed after retries" .-> dlq
    idApp -- "OTLP localhost:4318" --> idOtel
    salesApp -- "OTLP localhost:4318" --> salesOtel
    idOtel --> xray
    salesOtel --> xray
    idOtel --> cw
    salesOtel --> cw
    idApp -. "JSON logs" .-> cw
    salesApp -. "JSON logs" .-> cw
    idApp -. "read secrets at start" .-> sm
    idTask -. "pull images via NAT" .-> nat
```

### How a request is routed

| Path | CloudFront | ALB rule | Target |
|---|---|---|---|
| `/*` | HTTPS redirect; paths without a file extension rewritten to `/index.html` | – | S3 (cached) |
| `/api/sales/*` | HTTPS only, not cached, cookies forwarded, `X-Origin-Verify` added | priority 5: header **and** path | Sales service |
| other `/api/*` | same | priority 10: header | Identity service |
| anything without the header | – | default action | **403** |

---

## 3. AWS architecture: current dev (`hosting=alb`)

The AWS account is not yet allowed to create CloudFront distributions ("Your account must be verified before
you can add new CloudFront resources"). Until AWS Support verifies the account, **dev** runs in a temporary mode,
switched on by the GitHub repository variable `HOSTING=alb`. The stack refuses this mode for uat and prod.

```mermaid
flowchart LR
    user(["Browser"])
    alb["ALB HTTP :80"]
    sales["Sales service"]
    identity["Identity service<br/>+ React build"]
    user -- "HTTP (not encrypted)" --> alb
    alb -- "/api/sales/*" --> sales
    alb -- "everything else" --> identity
```

| | `hosting=cloudfront` (target) | `hosting=alb` (temporary) |
|---|---|---|
| Public URL | `https://<id>.cloudfront.net` | `http://<alb-dns-name>` |
| Who serves the SPA | S3 behind CloudFront | The identity container ([`apps/api/src/web-hosting.ts`](../apps/api/src/web-hosting.ts)) |
| Transport | HTTPS from browser to CloudFront | **Plain HTTP**: use test accounts and test passwords only |
| ALB exposure | Only requests carrying the origin-verify header | All requests |
| Session cookies | `Secure; HttpOnly; SameSite` | `HttpOnly; SameSite` (Secure would be dropped over HTTP) |
| Google sign-in | Works | Does not work (Google needs an https redirect URI) |
| Not created | – | CloudFront, S3 bucket, web KMS key, origin-verify secret, BucketDeployment Lambda |

**To return to the target design:** delete the `HOSTING` variable in GitHub and re-run the workflow.

---

## 4. Authentication and tokens

```mermaid
sequenceDiagram
    autonumber
    actor B as Browser (SPA)
    participant I as Identity service
    participant K as AWS KMS
    participant D as Identity table
    participant S as Sales service

    B->>I: POST /api/auth/login {email, password}
    I->>D: user + roles + groups (effective permissions)
    I->>K: Sign(SHA-256 of header.payload), ES256
    I->>D: store SHA-256(refresh token), 7 days
    I-->>B: Set-Cookie access_token (15 min, path /)<br/>Set-Cookie refresh_token (7 days, path /api/auth, SameSite=Strict)
    B->>S: GET /api/sales/orders (cookie)
    S->>K: GetPublicKey (once, then cached)
    S->>S: verify signature, issuer, audience, expiry<br/>check permission from the "perms" claim
    S-->>B: 200 orders
    Note over B,S: 15 minutes later the access token expires
    B->>S: GET /api/sales/orders
    S-->>B: 401
    B->>I: POST /api/auth/refresh (refresh cookie)
    I->>D: mark the old refresh token used, check user active + tokenVersion
    I-->>B: new access + refresh cookies (fresh permissions)
    B->>S: retry, 200
```

| Property | Design |
|---|---|
| Access token | ES256 JWT, 15 min, claims `sub, email, name, perms`, `iss=happy-path-identity`, `aud=happy-path` |
| Signing | KMS asymmetric key; the private key never leaves KMS. Only the identity task role has `kms:Sign` |
| Verifying | Public key only (KMS `GetPublicKey` in AWS, `/api/auth/jwks.json` locally), so no other service can mint tokens |
| Refresh token | 32 random bytes, stored as SHA-256, rotated on every use, `httpOnly`, only sent to `/api/auth` |
| Reuse detection | An already-used refresh token presented again bumps the user's `tokenVersion`: every session is revoked |
| Revocation | Disable user or "revoke sessions": refresh stops at once; existing access tokens expire within 15 minutes |
| Per-request cost | Authorization needs no database or network call (permissions are in the signed token) |

---

## 5. RBAC model

```mermaid
flowchart LR
    U["User"] -- "direct assignment" --> R["Role"]
    U -- "member of" --> G["Group"]
    G -- "role assignment" --> R
    R -- "grants patterns" --> P["Permissions<br/>sales.orders.read · sales.* · *"]
    P -- "checked by" --> Guard["AccessTokenGuard<br/>@RequirePermissions"]
```

- **Permissions** are a catalog in code ([`packages/platform/src/permissions.ts`](../packages/platform/src/permissions.ts)),
  because code is what checks them. Patterns: exact (`sales.orders.approve`), prefix (`sales.*`), everything (`*`).
- **Effective permissions** = direct roles + roles of every group the user is in, normalised (narrower patterns
  covered by broader ones are dropped). They are written into the access token at sign-in and on every refresh.
- **System roles** (`admin`, `iam-admin`, `sales-manager`, `sales-rep`, `viewer`) are defined in
  [`apps/api/src/iam/system-roles.ts`](../apps/api/src/iam/system-roles.ts), refreshed at startup, read-only via the API.

| Rule | Enforced in |
|---|---|
| Deny by default: every route needs a valid token unless `@Public()`; listed permissions are all required | `AccessTokenGuard` (platform) |
| No privilege escalation: you can only grant permissions (or roles, or group memberships) you hold yourself | `IamService.ensureCanGrant` |
| No lock-out: cannot disable yourself, remove your own admin role, or remove the last administrator | `IamService` |
| Roles and groups cannot be deleted while assigned or non-empty (counter checked in the delete transaction) | `DynamoDbRbacRepository` |
| Unique role and group names, case-insensitive; system role names reserved | `IamService`, name pointer items |
| Every IAM change is audited (actor, action, target, details, time) | `IamService.record` |
| Resource-level rules on top of RBAC: own orders only, separation of duties | `OrdersService` |

---

## 6. Sale orders and events

```mermaid
stateDiagram-v2
    [*] --> DRAFT: create (sales.orders.create)
    DRAFT --> DRAFT: edit (owner + update, or update_all)
    DRAFT --> SUBMITTED: submit (owner)
    SUBMITTED --> APPROVED: approve (not the owner)
    SUBMITTED --> DRAFT: reject + reason (not the owner)
    APPROVED --> FULFILLED: fulfill
    DRAFT --> CANCELLED: cancel + reason
    SUBMITTED --> CANCELLED: cancel + reason
    APPROVED --> CANCELLED: cancel + reason
    FULFILLED --> [*]
    CANCELLED --> [*]
```

```mermaid
sequenceDiagram
    autonumber
    participant S as Sales service
    participant T as Orders table
    participant P as EventBridge Pipe
    participant E as EventBridge bus
    participant C as Consumers (future)

    S->>T: TransactWriteItems: order (version = expected) + EVENT item
    Note over S,T: both are saved, or neither (no lost or phantom events)
    T-->>P: DynamoDB stream record (INSERT)
    P->>P: filter entity = EVENT, map fields to the event detail
    P->>E: PutEvents source happy-path.sales, detail-type OrderApproved
    E-->>C: rules deliver to subscribers (and the 30-day archive)
    Note over P: after 10 failed attempts the record goes to the SQS DLQ
```

| Concern | Design |
|---|---|
| Pricing | Server-side from the catalog; integers in minor units; VAT (default 7 %) rounded half-up on the subtotal |
| Concurrency | Optimistic locking: updates carry the `version` they read; conflicting writes get 409 |
| Retries | `Idempotency-Key` on create: the same key from the same user returns the first order (24 h window) |
| Visibility | Without `sales.orders.read_all` you only see your own orders; others are reported as 404 |
| Events | `OrderCreated`, `OrderUpdated`, `OrderSubmitted`, `OrderApproved`, `OrderRejected`, `OrderFulfilled`, `OrderCancelled` |
| Event detail | `eventId, occurredAt, orderId, orderNumber, status, previousStatus, customerId, ownerId, actorId, total, currency` |

---

## 7. Observability (OpenTelemetry)

```mermaid
flowchart LR
    subgraph task["Fargate task"]
        app["NestJS service<br/>OpenTelemetry SDK<br/>auto-instrumentation: HTTP, Express, AWS SDK"]
        col["ADOT collector sidecar<br/>OTLP :4318"]
    end
    app -- "traces + metrics (OTLP)" --> col
    col -- "awsxray" --> xray["AWS X-Ray<br/>traces · trace map"]
    col -- "awsemf" --> emf["CloudWatch Metrics<br/>namespace HappyPath"]
    app -- "stdout JSON logs<br/>trace_id on every line" --> logs["CloudWatch Logs"]
    alb["ALB"] -- "X-Amzn-Trace-Id" --> app
```

| Signal | What you get | Where |
|---|---|---|
| Traces | Every request end to end: ALB → service → DynamoDB / KMS calls, with `enduser.id`; 100 % sampled in dev, 10 % in prod | X-Ray traces and trace map (`identity`, `sales`) |
| Metrics | `http.server.*` latency per route and status; `sales.orders.created`, `sales.orders.transitions` (by action), `sales.orders.value` | CloudWatch namespace `HappyPath`; Container Insights for CPU / memory |
| Logs | JSON, one line per event; access log per request (method, route, status, duration, userId, correlationId) | CloudWatch Logs, 30 days |
| Correlation | Logs carry `trace_id` and `aws.xray.trace_id`; responses carry `x-correlation-id` | Logs Insights: `filter trace_id = "…"` |

The collector is pinned (`aws-otel-collector:v0.51.0`) and non-essential: if it stops, the service keeps serving
traffic and only telemetry is lost. CloudWatch dimensions are limited (service, route, status, action) to keep
metric costs predictable.

---

## 8. CI/CD and deployment

```mermaid
flowchart LR
    dev(["Developer"]) -- "push branch, open PR" --> pr["Pull request<br/>CI must pass + code owner review"]
    pr -- merge --> main["main"]

    subgraph gha["GitHub Actions · ci.yml"]
        verify["verify job<br/>lint · typecheck · test<br/>build · cdk synth + cdk-nag"]
        deploy["deploy-dev job<br/>environment: dev"]
    end

    subgraph aws["AWS account"]
        oidc["IAM OIDC provider"]
        role["IAM role<br/>happy-path-github-deploy"]
        boot["CDK bootstrap roles"]
        cfn["CloudFormation<br/>happy-path-dev"]
    end

    pr --> verify
    main --> verify --> deploy
    deploy -- "1. OIDC token" --> oidc
    oidc -- "2. AssumeRoleWithWebIdentity" --> role
    role -- "3. sts:AssumeRole only" --> boot
    boot -- "4. build + push 2 images, deploy" --> cfn
```

| Step | What happens |
|---|---|
| Every PR and push | `verify` runs every quality gate. `main` cannot be merged until it passes (ruleset "main: CI must pass") |
| Push to `main` | `deploy-dev` gets a short-lived GitHub OIDC token. **No AWS keys are stored in GitHub** |
| Trust | The role trusts only this repo's `dev` environment (`githubSubjectPrefix` in `infra/cdk.json`) |
| Build | CDK builds both images (`apps/api/Dockerfile`, `apps/orders/Dockerfile`), pushes them to ECR, deploys the stack |
| Rollout | ECS rolling deploy with the circuit breaker: a failing new version rolls back automatically |

---

## 9. Data model (DynamoDB, single-table per service)

Both tables: partition key `pk`, sort key `sk`, overloaded GSIs (`gsiNpk` / `gsiNsk`), TTL attribute `ttl`,
on-demand billing, point-in-time recovery. Writes that touch several items are transactions.

**Identity table**

| `pk` | `sk` | Item | GSI1 (`gsi1pk` / `gsi1sk`) |
|---|---|---|---|
| `USER#<id>` | `PROFILE` | user (status, roleIds, groupIds, tokenVersion) | `USERS` / email |
| `EMAIL#<email>`, `GOOGLE#<sub>` | `EMAIL`, `GOOGLE` | pointer → userId (uniqueness) | – |
| `ROLE#<id>` | `ROLE` | role (permissions, system, assignmentCount) | `ROLES` / name |
| `ROLE#<id>` | `ASSIGNED#USER#<id>`, `ASSIGNED#GROUP#<id>` | assignment | – |
| `GROUP#<id>` | `GROUP` | group (roleIds, memberCount) | `GROUPS` / name |
| `GROUP#<id>` | `MEMBER#<userId>` | membership | – |
| `ROLENAME#…`, `GROUPNAME#…` | same | pointer (unique names) | – |
| `SESSION#<sha256>` | `SESSION` | refresh token (userId, tokenVersion, usedAt), TTL | – |
| `AUDIT#<YYYY-MM>` | `<time>#<id>` | audit entry, TTL ~13 months | – |

**Orders table**

| `pk` | `sk` | Item | GSIs |
|---|---|---|---|
| `CUSTOMER#<id>` | `CUSTOMER` | customer | gsi1 `CUSTOMERS` / name |
| `PRODUCT#<id>` | `PRODUCT` | product (sku, unitPrice, active) | gsi1 `PRODUCTS` / sku |
| `SKU#<sku>` | `SKU` | pointer (unique SKU) | – |
| `ORDER#<id>` | `ORDER` | order with lines, totals, history, version | gsi1 `STATUS#<status>`, gsi2 `CUSTOMER#<id>`, gsi3 `OWNER#<userId>` (all sorted by `<createdAt>#<id>`) |
| `COUNTER#ORDER` | `COUNTER` | atomic counter for `SO-000123` numbers | – |
| `IDEMPOTENCY#<owner>#<key>` | `IDEMPOTENCY` | → orderId, TTL 24 h | – |
| `EVENT#<id>` | `EVENT` | outbox event (read by the pipe), TTL 24 h | – |

---

## 10. Security controls

| Area | Control | Where |
|---|---|---|
| CI identity | GitHub OIDC; no long-lived AWS keys; role limited to CDK bootstrap roles and the `dev` environment | `infra/lib/github-oidc-stack.ts` |
| Branch protection | PR + code-owner review + passing CI required for `main`; no force-push or deletion | GitHub rulesets |
| Passwords | argon2id (19 MiB, 2 iterations); dummy hash for unknown emails (no user enumeration by timing) | `apps/api/src/auth/auth.service.ts` |
| Tokens | KMS-signed ES256, 15 min; verify-only services; rotating refresh tokens with reuse detection | `auth/`, `token-verifier.ts` |
| Cookies | httpOnly; SameSite Lax (access) / Strict (refresh, path-scoped); Secure whenever the URL is https | `auth-cookie.ts` |
| Authorization | Deny-by-default guard; permission checks per route; resource rules (ownership, separation of duties) | platform guard, `OrdersService` |
| Privilege management | No escalation, no lock-out, read-only system roles, audit log | `IamService` |
| Input | Global ValidationPipe, unknown fields rejected; IDs and cursors validated; prices never taken from clients | `main.ts`, DTOs, `pricing.ts` |
| Abuse | Rate limiting (stricter on credential endpoints); idempotency keys | `@nestjs/throttler`, `OrdersController` |
| Least privilege | One task role per service: identity → its table + `kms:Sign`; sales → its table + `kms:GetPublicKey`; pipe → stream read + PutEvents | `poc-stack.ts` |
| Network | Tasks in private subnets; DynamoDB via gateway endpoint; ALB only forwards CloudFront traffic (target design) | `poc-stack.ts` |
| Data | KMS/SSE encryption at rest; DynamoDB PITR; prod: deletion protection and RETAIN | `poc-stack.ts` |
| Containers | Non-root user, read-only root filesystem, circuit breaker with rollback | Dockerfiles, `poc-stack.ts` |
| Logging hygiene | Never logs tokens, passwords or bodies; structured fields only | `JsonLogger`, `RequestLoggingMiddleware` |
| Guardrails | cdk-nag AwsSolutions checks fail the build; every exception acknowledged with a reason | `poc-stack.ts` |

Known gaps for the POC are tracked in the README "Production hardening" list (WAF, custom domain, access logs,
key rotation, MFA, alarms, HTTPS while `hosting=alb` is on).

---

## 11. Scalability and performance

| Concern | Design |
|---|---|
| Compute | Stateless services on Fargate; autoscaling on CPU 60 % and 1000 requests per task (dev 1-3, prod 2-10 per service) |
| Authorization cost | Zero database calls per request: permissions are in the token; the public key is cached in memory |
| Database | DynamoDB on-demand scales automatically; every query is a key or GSI lookup (no scans); cursor pagination |
| Write paths | Transactions only where consistency needs them; conditional writes instead of read-check-write |
| Hot keys | Watch the `STATUS#<status>` index partition and the order counter at very high volume (shard if needed) |
| Network | DynamoDB through the VPC gateway endpoint (no NAT cost or hop); AWS SDK keep-alive connections |
| Decoupling | Consumers react to EventBridge events instead of calling the sales service; the archive allows replay |
| Telemetry overhead | Batched OTLP export to a local sidecar; head sampling 10 % in prod |

---

## 12. Environments

| Setting | dev | uat | prod |
|---|---|---|---|
| NAT gateways | 1 | 1 | 2 |
| Tasks per service (min-max) | 1-3 | 1-3 | 2-10 |
| Trace sampling | 100 % | 100 % | 10 % |
| Removal policy | DESTROY | DESTROY | RETAIN |
| DynamoDB deletion protection | off | off | on |
| `hosting=alb` allowed | yes (temporary) | no | no |
| Deployed by | GitHub Actions on `main` | pipeline (not set up yet) | pipeline (not set up yet) |

Main running costs per environment: the NAT gateway, the ALB, and two Fargate tasks (each with a small collector
sidecar). DynamoDB, KMS, EventBridge, X-Ray and CloudWatch cost little at POC traffic. Destroy dev when it is not in use
(`pnpm exec cdk destroy happy-path-dev`).

---

## 13. Local development

```mermaid
flowchart LR
    b(["Browser<br/>localhost:5173"]) --> v["Vite dev server :5173<br/>React SPA + HMR"]
    v -- "proxy /api/sales/*" --> o["Sales service :3001"]
    v -- "proxy /api/*" --> i["Identity service :3000"]
    o -- "JWKS (public key)" --> i
    i --> m1[("in-memory store")]
    o --> m2[("in-memory store")]
    i -. "optional" .-> l[("DynamoDB Local :8000")]
    o -. "optional" .-> l
```

`pnpm dev` starts all three. The Vite proxy plays the role of CloudFront and the ALB, so cookies and routing behave
the same as in AWS. Locally the identity service signs tokens with a temporary key instead of KMS, and the sales
service fetches its public key from `/api/auth/jwks.json`.
