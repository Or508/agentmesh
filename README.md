# AgentMesh

**Autonomous Multi-Agent DevOps & Code Incident Resolver.**

AgentMesh ingests incident logs and failing-test payloads, reproduces the failure inside an
isolated Docker sandbox, lets a pipeline of AI agents diagnose the root cause, and produces a
bug-fix patch that is verified by re-running the tests in a fresh sandbox before it is proposed.
Every step streams live to a web dashboard.

![A resolved incident in the AgentMesh dashboard, with the agent pipeline, sandbox logs, and the verified patch](docs/resolved-incident.png)

**A real pull request opened by AgentMesh:** [Or508/agentmesh-pr-test#1](https://github.com/Or508/agentmesh-pr-test/pull/1). A coupon test failed, the pipeline wrote the fix, verified it in the sandbox, and opened the pull request.

_A resolved sample incident: the agents reproduced the failing tests, patched `src/pricing.js`,
and verified the fix in a fresh sandbox._

---

## What this project demonstrates

| Area            | In this repository                                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Containers      | Docker Compose services for Redis, the API, the sandbox runner and the Docker policy proxy. Multi-stage backend image, non-root users.                 |
| Isolation       | Untrusted code runs with no network, a read-only root filesystem, all capabilities dropped, and CPU, memory, PID and time limits.                      |
| Least privilege | Only the policy proxy holds the Docker socket, and it rejects any container that differs from an allowlist. Mutual TLS between the API and the runner. |
| CI/CD           | GitHub Actions for typecheck, tests, an end-to-end run and certificate generation. A signed webhook reports a failed CI run back to AgentMesh.         |
| Operations      | Health and readiness endpoints, Prometheus metrics, structured logs with redacted keys, retries with backoff.                                          |
| Code            | TypeScript, Node.js, Express, BullMQ, Redis, React, WebSocket.                                                                                         |

### Closed and offline environments

The test containers already run without any network. The model call is the part that leaves the
machine: this setup was verified with the Gemini API. `OPENAI_BASE_URL` can point at a
self-hosted OpenAI-compatible server (for example vLLM), but a fully offline run has **not** been
tested, and base images and project dependencies would have to be loaded in advance.

## Table of contents

- [System architecture](#system-architecture)
- [Component diagram](#component-diagram)
- [Incident lifecycle](#incident-lifecycle)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Running your own repository](#running-your-own-repository)
- [Configuration](#configuration)
- [API reference](#api-reference)
- [Event model](#event-model)
- [Sandbox security model](#sandbox-security-model)
- [Development workflow](#development-workflow)
- [What was verified](#what-was-verified)
- [Roadmap](#roadmap)

---

## System architecture

AgentMesh is an **event-driven** system made of three packages in an npm-workspaces monorepo:

| Package     | Stack                                                        | Responsibility                                                                       |
| ----------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `backend/`  | Node.js, TypeScript, Express 5, BullMQ, Redis, dockerode, ws | Ingest incidents, queue work, orchestrate agents, drive sandboxes, stream events     |
| `frontend/` | React 19, TypeScript, Vite 6, Tailwind CSS 4                 | Real-time dashboard: agent pipeline graph, sandbox logs, generated patches           |
| `sandbox/`  | Node.js (zero dependencies), `node:test`                     | Sample microservice with known defects, used as the reproduction/verification target |

Key design decisions:

- **Async by default.** `POST /api/incidents` persists the incident, enqueues a BullMQ job and
  returns `202 Accepted` immediately. All heavy work (containers, LLM calls) happens in workers.
- **Stateless, horizontally scalable processes.** The API and workers share nothing but Redis.
  Workers can run in-process (`RUN_WORKERS=true`) for development or as separate processes
  (`npm run start:worker`) scaled independently in production.
- **Redis as the event backbone.** Workers publish events to a Redis pub/sub channel; every API
  instance relays them to its WebSocket clients. Events are also appended to a capped
  per-incident list so the dashboard can replay history after a reconnect.
- **Sibling-container sandboxing.** The backend talks to the host Docker Engine API and launches
  short-lived, network-less, capability-dropped containers for each reproduction/verification run.
- **Pluggable agent pipeline.** Each agent implements a small `Agent` interface
  (`role`, `status`, `run(context)`), so agents can be swapped, reordered, or backed by different
  LLM providers without touching the orchestrator.

## Component diagram

```mermaid
flowchart LR
    subgraph Clients
        CI[CI pipeline / monitoring webhook]
        UI[Dashboard<br/>React + Vite + Tailwind]
    end

    subgraph Backend["backend (Node.js / TypeScript)"]
        API[Express REST API<br/>/api/incidents]
        WS[WebSocket server<br/>/ws]
        Q[(BullMQ queue<br/>agentmesh-incidents)]
        W[Incident worker]
        O[Orchestrator]
        subgraph Agents
            A1[Triage]
            A2[Reproducer]
            A3[Root-cause]
            A4[Patcher]
            A5[Verifier]
            A6[PR agent]
        end
        SR[SandboxService<br/>dockerode]
        EB[EventBus]
    end

    subgraph Infra
        R[(Redis<br/>queue · pub/sub · state)]
        D[[Docker Engine]]
        S1[Sandbox container<br/>sandbox/ image]
        LLM{{LLM provider}}
        GH[GitHub REST API]
    end

    CI -- POST incident --> API
    UI -- REST --> API
    UI <-- live events --> WS

    API --> Q
    Q --- R
    W -- consumes --> Q
    W --> O --> A1 --> A2 --> A3 --> A4 --> A5 --> A6
    A2 & A5 --> SR --> D --> S1
    A1 & A3 & A4 -.-> LLM
    A6 -.-> GH

    O --> EB
    SR -- container logs --> EB
    EB -- publish --> R
    R -- subscribe --> WS
```

## Incident lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant C as Client (CI / Dashboard)
    participant API as Express API
    participant R as Redis (BullMQ + pub/sub)
    participant W as Worker / Orchestrator
    participant D as Docker sandbox
    participant UI as Dashboard (WebSocket)

    C->>API: POST /api/incidents {title, logs, failingTests}
    API->>R: store incident, enqueue job
    API-->>C: 202 Accepted {id, status: queued}
    R-->>W: job picked up
    loop for each agent: triage → reproducer → root-cause → patcher → verifier
        W->>R: incident.status / agent.started
        R-->>UI: event
        opt reproducer / verifier
            W->>D: create + start locked-down container
            D-->>W: stdout / stderr stream
            W->>R: sandbox.log events
        end
        W->>R: agent.completed (or agent.failed)
    end
    W->>R: patch.proposed, incident.status = resolved
    R-->>UI: final events
```

Incident statuses: `queued → triaging → reproducing → analyzing → patching ⇄ verifying → resolved`,
or `unreproducible` (tests pass in the sandbox) / `failed`. Unexpected errors retry the BullMQ job up
to 3 times with exponential backoff; configuration errors (missing API key, missing sandbox image,
rejected credentials) fail immediately without retrying.

### What each agent does

| Agent        | Implementation                                                                                                                                                                                                                                                              |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `triage`     | Deterministic: extracts failing tests and error signatures (`AssertionError [ERR_ASSERTION]`, …) from the payload.                                                                                                                                                          |
| `reproducer` | Builds the project file set and runs `SANDBOX_TEST_COMMAND` through `executeJob`. If the suite passes, the incident ends as `unreproducible`; otherwise `src/` and `test/` are loaded for analysis.                                                                         |
| `root-cause` | Sends incident, real test output and project files to the configured LLM; returns a structured root-cause report.                                                                                                                                                           |
| `patcher`    | Asks the LLM for the **full new content** of changed files, then builds a canonical git diff itself (LLM-written diffs often have broken hunk headers). Rejects edits to tests or unknown files and preserves each file's line endings.                                     |
| `verifier`   | Applies the diff, then runs the optional typecheck and the test suite. stdout, stderr, failing assertions, and `error TS` diagnostics are formatted and sent back to the patcher. Retries up to `MAX_PATCH_RETRIES` (default 3). The PR agent runs only after a clean pass. |
| `pr-agent`   | After a verified patch, opens a real GitHub pull request via Octokit when `GITHUB_TOKEN` is set. Skips cleanly if GitHub is not configured. A PR failure does not un-resolve the incident.                                                                                  |

The final patch, root cause and verification verdict are persisted on the incident
(`resolution` field) as well as streamed to the dashboard.

## Repository layout

```
agentmesh/
├── Dockerfile.sandbox        # hardened toolchain image (agentmesh-sandbox-runner)
├── package.json              # npm workspaces root + orchestration scripts
├── tsconfig.base.json        # shared strict TypeScript settings
├── docker-compose.yml        # Redis + backend
├── .env.example              # compose-level variables
├── backend/
│   ├── Dockerfile            # multi-stage, workspace-aware build
│   ├── .env.example
│   └── src/
│       ├── index.ts          # API process (HTTP + WebSocket + optional worker)
│       ├── worker.ts         # standalone worker process
│       ├── services.ts       # dependency wiring (Redis, queue, store, bus, sandbox)
│       ├── config/env.ts     # zod-validated environment
│       ├── domain/           # incident + event types and schemas
│       ├── http/             # Express app, routes, error handling
│       ├── ws/               # WebSocket event stream
│       ├── events/           # Redis pub/sub EventBus with replay history
│       ├── incidents/        # Redis-backed incident store
│       ├── repository/       # GitHub checkout and project detection
│       ├── auth/             # API keys and webhook signatures
│       ├── telemetry/        # Prometheus metrics and fleet summary
│       ├── queue/            # BullMQ queue + worker
│       ├── agents/           # Agent interface, orchestrator, default pipeline
│       ├── api/              # Repair HTTP API and SSE stream
│       ├── agent/            # Repair loop over the execution engine
│       ├── sandbox/          # Execution engine used by incidents and repair jobs
│       └── lib/              # logger, redis factory, graceful shutdown
├── frontend/
│   ├── vite.config.ts        # React + Tailwind plugins, /api and /ws dev proxy
│   └── src/
│       ├── App.tsx
│       ├── components/       # pipeline graph, event feed, incident list/form
│       ├── hooks/useEventStream.ts  # reconnecting WebSocket hook
│       ├── lib/api.ts
│       └── types.ts          # mirrors backend domain types
├── examples/github-actions/agentmesh.yml  # signed webhook on a failed CI test run
└── sandbox/
    ├── Dockerfile            # optional baked sample image; incidents mount these files instead
    ├── src/                  # checkout/pricing microservice (contains deliberate bugs)
    └── test/                 # node:test suite that exposes the bugs
```

## Getting started

### Prerequisites

- Node.js **20.11+** (22 LTS recommended) and npm 10+
  (npm 11.2.x crashes resolving this tree with `Cannot read properties of null (reading 'edgesOut')`;
  upgrade with `npm install -g npm@latest` or run `npx npm@latest install`)
- Docker Desktop / Docker Engine 24+ with Docker Compose v2 (must be running for Redis and sandboxes)

### 1. Install dependencies

```bash
npm install
```

### 2. Build the sandbox image

The backend launches sandbox containers from this image:

```bash
npm run sandbox:build
```

You can see the deliberate failures the agents are meant to fix:

```bash
npm run sandbox:test
```

### 2b. Build the execution engine

`Dockerfile.sandbox` is the toolchain image for untrusted commands (`npm test`, `pytest`,
`node script.js`). It does not contain the sample service. The backend calls
`SandboxService.executeJob` (`backend/src/sandbox/sandbox.service.ts`).

```bash
npm run sandbox:engine:build
npm run sandbox:engine:verify   # passing probe, failing npm test, timeout SIGKILL, pytest
```

`npm test` skips these Docker runs. `sandbox:engine:verify` requires Docker and the image from
the build step. Each job is capped at 512 MB, 1 CPU, no network, and 15 seconds unless a job
passes a shorter `timeoutMs` (hard ceiling 120 seconds). The same command also runs the repair
loop: a failing `node:test` module is patched twice by a scripted model and must pass inside
the engine.

`npm run test:e2e:repair` drives that loop through `POST /api/repair`. It rejects path-traversal
uploads, rejects a diff that names a path outside the workspace, persists the job trace, and
requires the second sandbox run to exit 0. It uses the same scripted model, so no API key is
required. Docker and `agentmesh-sandbox-runner:latest` must already be available.

`services.repair.repair({ command, files })` runs that loop. It verifies with
`services.executor`, asks the configured LLM for structured file edits, and stops at
`REPAIR_MAX_ITERATIONS` (default 3) or the first passing run. A workspace that already passes
returns `RESOLVED` with zero iterations.

### 3a. Local development (hot reload)

```bash
cp backend/.env.example backend/.env     # PowerShell: Copy-Item backend/.env.example backend/.env
# set LLM_PROVIDER and the matching *_API_KEY in backend/.env
npm run infra:up                         # starts Redis only
npm run dev:certs                        # creates the local mTLS certificates
npm run dev:runner                       # sandbox runner, in its own terminal
npm run dev                              # backend on :4000, dashboard on :5173
```

Open <http://localhost:5173>. The Vite dev server proxies `/api` and `/ws` to the backend.

### 3b. Full stack in Docker

```bash
cp .env.example .env
npm run compose:up       # Redis + backend container (with Docker socket mounted)
npm run dev:frontend     # dashboard against the containerised backend
```

### 4. Submit a test incident

```bash
curl -X POST http://localhost:4000/api/incidents \
  -H "content-type: application/json" \
  -d '{
        "title": "Checkout total is wrong when a coupon is applied",
        "source": "ci",
        "failingTests": [{ "name": "applies percentage coupons", "file": "test/pricing.test.js" }],
        "logs": "AssertionError: 190 !== 180"
      }'
```

Watch the agent pipeline advance live in the dashboard.

## Running your own repository

An incident without `repository` runs the bundled `sandbox/` sample. With `repository`, the
worker fetches that GitHub repository and runs its tests instead. The dashboard form has
optional fields for the repository, the branch, and the test command.

```bash
curl -X POST http://localhost:4000/api/incidents \
  -H "content-type: application/json" \
  -d '{
        "title": "Checkout total is wrong",
        "repository": { "url": "owner/repo", "ref": "main", "testCommand": "npm test" }
      }'
```

- `url` is `owner/repo` or a github.com URL. `ref` is a branch, tag, or full commit SHA and
  defaults to `main`. Without `testCommand` the worker uses `npm test` when `package.json` has a
  test script, or `python3 -m pytest -q` when the project has Python tests.
- The commit is pinned on the first fetch. The pull request targets that repository and branch,
  starting from the pinned commit. When `ref` is a commit SHA, the base is `GITHUB_BASE_BRANCH`.
- `GITHUB_TOKEN` is sent only for repositories in `GITHUB_REPO_ALLOWLIST`. Public repositories
  can be fetched without it. A pull request also requires the repository to be allowlisted.
- Limits: 500 files, 1 MB per file, and 8 MB in total. Binary files, files over 1 MB, symlinks,
  and submodules are left out. `node_modules`, build output, and lockfiles are ignored.
- The sandbox has no network. A project that needs a package the image lacks fails with a
  message naming that package. Install the dependencies in the image set by
  `SANDBOX_ENGINE_IMAGE`, as below.

### Sandbox image with dependencies

Node resolves modules from `node_modules` in every parent directory, so packages installed at
`/node_modules` are visible from `/workspace`. Put the project's `package.json` and
`package-lock.json` in a directory with this `Dockerfile`:

```dockerfile
FROM agentmesh-sandbox-runner:latest

USER root
COPY package.json package-lock.json /
RUN cd / \
  && npm ci --ignore-scripts \
  && rm -rf /tmp/* \
  && rm /package.json /package-lock.json
ENV PATH=/node_modules/.bin:$PATH
USER 10001:10001
```

Build it and point AgentMesh at it:

```bash
npm run sandbox:engine:build
docker build -t agentmesh-sandbox-deps:latest ./deps
# backend/.env (or the root .env for Compose)
SANDBOX_ENGINE_IMAGE=agentmesh-sandbox-deps:latest
```

Restart `npm run dev:runner` afterwards. The runner and the Docker policy both read this value,
and the policy rejects any other image. The dependencies are read-only at runtime, so a test
tool that writes its cache into `node_modules` may need that cache pointed at `/tmp`.

### Reporting failures from GitHub Actions

Copy `examples/github-actions/agentmesh.yml` into the repository's `.github/workflows/`. Set the
`AGENTMESH_URL` variable and the `AGENTMESH_WEBHOOK_SECRET` secret. When the tests fail, the
workflow posts `{ error, stackTrace, repository, branch }` to `POST /api/v1/incidents/webhook`.
The `x-agentmesh-signature` header carries `sha256=<hex>`, the HMAC-SHA256 of the raw body.

## Configuration

Backend environment variables (validated at startup in `backend/src/config/env.ts`):

| Variable                     | Default                           | Description                                                                                   |
| ---------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------- |
| `NODE_ENV`                   | `development`                     | `development` enables pretty logs                                                             |
| `PORT`                       | `4000`                            | HTTP + WebSocket port                                                                         |
| `LOG_LEVEL`                  | `info`                            | pino log level                                                                                |
| `CORS_ORIGIN`                | `http://localhost:5173`           | Comma-separated list of allowed origins                                                       |
| `REDIS_URL`                  | `redis://localhost:6379`          | Redis connection string                                                                       |
| `RUN_WORKERS`                | `true`                            | Run BullMQ workers inside the API process                                                     |
| `WORKER_CONCURRENCY`         | `2`                               | Incidents processed in parallel per worker process                                            |
| `DOCKER_SOCKET_PATH`         | platform default                  | Docker Engine socket (named pipe on Windows)                                                  |
| `SANDBOX_WORKDIR`            | `/workspace`                      | Project root inside the sandbox image                                                         |
| `SANDBOX_TEST_COMMAND`       | `npm test`                        | Command whose exit code decides pass / fail                                                   |
| `SANDBOX_SOURCE_DIRS`        | `src`                             | Comma-separated dirs the patcher may modify                                                   |
| `SANDBOX_TEST_DIRS`          | `test`                            | Comma-separated dirs given to the LLM as read-only context                                    |
| `SANDBOX_TIMEOUT_MS`         | `60000`                           | Container timeout; SIGTERM, then SIGKILL                                                      |
| `SANDBOX_REGRESSION_COMMAND` | _(empty)_                         | Wider suite after the target tests pass. Empty uses the target command                        |
| `SANDBOX_MEMORY_MB`          | `512`                             | Memory limit per sandbox container. The execution engine caps this at 512                     |
| `SANDBOX_CPUS`               | `1`                               | CPU quota per sandbox container. The execution engine caps this at 1                          |
| `SANDBOX_ENGINE_IMAGE`       | `agentmesh-sandbox-runner:latest` | Toolchain image used by `executeJob`                                                          |
| `SANDBOX_ENGINE_TIMEOUT_MS`  | `15000`                           | Default `executeJob` timeout. Per-job overrides cannot exceed 120s                            |
| `REPAIR_MAX_ITERATIONS`      | `3`                               | Patch attempts after the repair loop's initial verification                                   |
| `LLM_PROVIDER`               | `openai`                          | `openai`, `anthropic` or `gemini`                                                             |
| `LLM_MODEL`                  | per provider                      | Defaults: `gpt-4o`, `claude-sonnet-4-5`, `gemini-2.5-pro`                                     |
| `VISION_MODEL`               | `gemini-2.5-flash`                | Gemini model that reads incident screenshots (`GEMINI_API_KEY` required)                      |
| `OPENAI_API_KEY`             | _(empty)_                         | Required when `LLM_PROVIDER=openai`                                                           |
| `OPENAI_BASE_URL`            | `https://api.openai.com/v1`       | Any OpenAI-compatible endpoint (Azure, vLLM, LiteLLM, …)                                      |
| `ANTHROPIC_API_KEY`          | _(empty)_                         | Required when `LLM_PROVIDER=anthropic`                                                        |
| `GEMINI_API_KEY`             | _(empty)_                         | Required when `LLM_PROVIDER=gemini`                                                           |
| `LLM_TIMEOUT_MS`             | `120000`                          | Per-request timeout (429 / 5xx are retried with backoff)                                      |
| `LLM_MAX_OUTPUT_TOKENS`      | `8192`                            | Output token cap for patch generation                                                         |
| `MAX_PATCH_RETRIES`          | `3`                               | Patch → verify retries after the first failed attempt (`PATCH_MAX_RETRIES` is a legacy alias) |
| `GITHUB_TOKEN`               | _(empty)_                         | Enables the PR agent (classic or fine-grained PAT with `contents` + `pull_requests`)          |
| `GITHUB_REPOSITORY`          | _(empty)_                         | `owner/repo` for incidents without `repository`                                               |
| `GITHUB_BASE_BRANCH`         | `main`                            | PR base for incidents without `repository`, or when `ref` is a commit SHA                     |
| `GITHUB_REPO_ALLOWLIST`      | _(empty)_                         | Comma-separated `owner/repo` that may use the token. Empty allows none                        |
| `GITHUB_DRY_RUN`             | _(empty)_                         | `true` builds the commit and PR in memory. Ignored in production                              |
| `API_KEYS`                   | _(empty)_                         | `id:secret:scope+scope`. Bearer token is `<id>.<secret>`. Required in production              |
| `WEBHOOK_SECRETS`            | _(empty)_                         | `id:secret` for HMAC-signed webhooks. Required in production                                  |

API keys are redacted from logs and only required once an incident reaches the root-cause step.

Frontend: `BACKEND_URL` (dev proxy target), `VITE_API_URL` and `VITE_WS_URL` (for builds served
separately from the API), and `VITE_API_KEY` when `API_KEYS` is set.

## API reference

| Method | Path                          | Description                                                                                                                                       |
| ------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/health`                     | Liveness probe                                                                                                                                    |
| `GET`  | `/health/ready`               | Readiness: Redis (required) and Docker (degraded)                                                                                                 |
| `POST` | `/api/incidents`              | Submit an incident → `202` with the incident record                                                                                               |
| `POST` | `/api/v1/incidents/webhook`   | Generic or Sentry APM alert → `202 { incidentId, status }`                                                                                        |
| `GET`  | `/api/incidents?limit=50`     | List recent incidents (summaries, newest first)                                                                                                   |
| `GET`  | `/api/incidents/:id`          | Full incident including payload                                                                                                                   |
| `GET`  | `/api/incidents/:id/events`   | Replay event history for an incident                                                                                                              |
| `POST` | `/api/incidents/:id/merge-pr` | Squash-merge the incident's opened pull request                                                                                                   |
| `POST` | `/api/repair`                 | Start a repair job → `202 { jobId, status: "running" }`                                                                                           |
| `GET`  | `/api/repair/:jobId`          | Job status, diffs, sandbox logs, and resolved files                                                                                               |
| `GET`  | `/api/repair/:jobId/stream`   | Server-Sent Events for that job (`job:started`, `sandbox:executing`, `sandbox:result`, `agent:thinking`, `agent:diff_generated`, `job:completed`) |
| `WS`   | `/ws[?incidentId=<id>]`       | Live event stream, optionally filtered to an incident                                                                                             |

Incident payload schema (`backend/src/domain/incident.ts`):

```ts
{
  title: string;                                  // required, 1–200 chars
  source?: 'ci' | 'monitoring' | 'manual';        // default 'manual'
  repository?: {
    url: string;                                  // owner/repo or github.com URL
    ref?: string;                                 // default 'main'
    testCommand?: string;                         // default npm test or pytest
  };
  logs?: string;                                  // up to 500 KB
  failingTests?: { name: string; file?: string; error?: string }[];
  metadata?: Record<string, unknown>;
  screenshot?: string;                            // data:image/png;base64,... optional
}
```

## Event model

All events share `{ id, incidentId, timestamp }` and are discriminated by `type`:

| Type                     | Extra fields                                                                    |
| ------------------------ | ------------------------------------------------------------------------------- |
| `incident.created`       | `title`                                                                         |
| `incident.status`        | `status`, `error?`                                                              |
| `agent.started`          | `agent`, `attempt?`                                                             |
| `agent.completed`        | `agent`, `summary`, `attempt?`                                                  |
| `agent.failed`           | `agent`, `error`, `attempt?`                                                    |
| `sandbox.log`            | `phase` (`reproduce`/`verify`), `containerId`, `stream`, `line`, `attempt?`     |
| `reproduction.completed` | `reproduced`, `exitCode`, `timedOut`, `durationMs`                              |
| `triage.vision_analyzed` | `defect`, `texts`, `suspectedFiles`, `keywords`                                 |
| `analysis.completed`     | `rootCause`, `suspectedFiles`, `confidence`                                     |
| `patch.proposed`         | `attempt`, `explanation`, `diff`, `files`, `rejection?`                         |
| `patch.verification`     | `attempt`, `passed`, `applied`, `exitCode`, `timedOut`, `durationMs`, `reason?` |

Events are published on the Redis channel `agentmesh:events` and kept (last 1,000, 7-day TTL)
under `agentmesh:incident:<id>:events`.

## Sandbox security model

Untrusted commands go through `SandboxService.executeJob` (`agentmesh-sandbox-runner`):

- process uid/gid `10001` (the container is not started as root)
- networking disabled (`NetworkMode: none`)
- read-only root filesystem, with a per-job bind mount at `/workspace` and `noexec` tmpfs on `/tmp`
- all Linux capabilities dropped, `no-new-privileges`, core dumps disabled
- 512 MB memory (no extra swap), 1 CPU, and a PID limit
- wall-clock timeout via `AbortController`; SIGTERM, then SIGKILL
- container, anonymous volumes, and the host workspace directory removed when the call settles
- `agentmesh.managed=true` and `agentmesh.role=execution-engine` labels so leaked containers can be reaped

Incident reproduction and verification use the same engine. The project file set is mounted per job,
and `git apply` runs inside that container before the test command.

The Docker socket is held only by the `docker-policy` process. That proxy forwards container
create, start, wait, logs, and remove. A create is accepted only when both the container config
and `HostConfig` match the engine allowlist, including `NetworkMode: none`, `CapDrop: ["ALL"]`,
`ReadonlyRootfs: true`, and a single workspace bind. Unknown fields are rejected. The sandbox
runner talks only to the proxy. The API and worker call `executeJob` over mutual TLS. Build the
engine image with `npm run sandbox:engine:build` before calling `executeJob`.

> **Note:** Compose mounts `/var/run/docker.sock` on `docker-policy` only. The runner receives the
> policy socket. The API image runs as the non-root `node` user and receives only a client
> certificate. The server private key stays on the runner.

## Development workflow

| Command                         | Description                                     |
| ------------------------------- | ----------------------------------------------- |
| `npm run dev:runner`            | Sandbox runner (starts the socket policy)       |
| `npm run dev`                   | Backend (tsx watch) + frontend (Vite) together  |
| `npm run build`                 | Production builds of backend and frontend       |
| `npm run typecheck`             | Type-check backend and frontend                 |
| `npm test`                      | Backend unit tests (Vitest)                     |
| `npm run format`                | Prettier                                        |
| `npm run infra:up`              | Start Redis via Compose                         |
| `npm run compose:up`            | Build and start Redis + backend                 |
| `npm run sandbox:build`         | Build the `agentmesh-sandbox:latest` image      |
| `npm run sandbox:test`          | Run the sandbox test suite (fails by design)    |
| `npm run sandbox:engine:build`  | Build the `agentmesh-sandbox-runner` image      |
| `npm run sandbox:engine:verify` | Run the engine against a live Docker daemon     |
| `npm run test:e2e:repair`       | HTTP repair job against the live sandbox engine |

## What was verified

Verified locally on Windows with Docker Desktop, Redis, the mTLS sandbox runner, and Gemini:

- The sample incident, submitted from the dashboard, ends `resolved` with a verified diff.
- An incident that names a public GitHub repository checks out and pins that commit.
- `npm run typecheck` and `npm test` pass, and the sandbox engine was run against a live Docker
  daemon with `npm run sandbox:engine:verify`.
- The GitHub Actions example's signed request was accepted by a local API.
- The derived sandbox image recipe made an installed package available from `/node_modules`.

Not verified yet:

- Opening a real pull request on GitHub. The PR agent has only run against tests and dry runs.
- The GitHub Actions workflow running on GitHub itself.
- The full Docker Compose stack (`npm run compose:up`).
- The Repair and Automate screens in the browser.
- OpenAI and Anthropic as the model provider in the full app.
- A production deployment with `API_KEYS` and `WEBHOOK_SECRETS`.

Known limit: projects that need packages missing from the sandbox image stop with a message
naming the package. Use the [derived image recipe](#sandbox-image-with-dependencies).

## Roadmap

- [x] LLM-backed root-cause analysis and patch generation (OpenAI / Anthropic / Gemini)
- [x] Reproducer/verifier agents running real tests in Docker, with a patch → verify retry loop
- [x] Patch viewer (unified diff) with per-attempt verification results
- [x] GitHub PR agent (Octokit) after a verified patch
- [x] Multi-file import neighbourhood for root-cause / patcher context
- [x] Dashboard stage timings, retry counter, and patch download
- [x] Repository checkout (`repository.url` / `ref`) instead of the baked-in sandbox image
- [x] Authentication for API and WebSocket clients; signed CI webhooks
- [x] Metrics (Prometheus at `/metrics`) across API, workers and sandboxes
- [ ] Tracing (OpenTelemetry) across API, workers and sandboxes
- [ ] Interactive agent graph in the dashboard
- [ ] Shared `@agentmesh/contracts` package for backend/frontend types
