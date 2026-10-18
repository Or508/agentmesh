# AgentMesh

**Autonomous Multi-Agent DevOps & Code Incident Resolver.**

AgentMesh ingests incident logs and failing-test payloads, reproduces the failure inside an
isolated Docker sandbox, lets a pipeline of AI agents diagnose the root cause, and produces a
bug-fix patch that is verified by re-running the tests in a fresh sandbox before it is proposed.
Every step streams live to a web dashboard.

---

## Table of contents

- [System architecture](#system-architecture)
- [Component diagram](#component-diagram)
- [Incident lifecycle](#incident-lifecycle)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [API reference](#api-reference)
- [Event model](#event-model)
- [Sandbox security model](#sandbox-security-model)
- [Development workflow](#development-workflow)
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
        SR[SandboxRunner<br/>dockerode]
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
| `reproducer` | Runs `SANDBOX_TEST_COMMAND` in a fresh sandbox container, streams stdout/stderr as `sandbox.log` events, and captures the output. If the suite passes the incident ends as `unreproducible`; otherwise it reads `src/` and `test/` from the image.                          |
| `root-cause` | Sends incident, real test output and project files to the configured LLM; returns a structured root-cause report.                                                                                                                                                           |
| `patcher`    | Asks the LLM for the **full new content** of changed files, then builds a canonical git diff itself (LLM-written diffs often have broken hunk headers). Rejects edits to tests or unknown files and preserves each file's line endings.                                     |
| `verifier`   | Applies the diff, then runs the optional typecheck and the test suite. stdout, stderr, failing assertions, and `error TS` diagnostics are formatted and sent back to the patcher. Retries up to `MAX_PATCH_RETRIES` (default 3). The PR agent runs only after a clean pass. |
| `pr-agent`   | After a verified patch, opens a real GitHub pull request via Octokit when `GITHUB_TOKEN` is set. Skips cleanly if GitHub is not configured. A PR failure does not un-resolve the incident.                                                                                  |

The final patch, root cause and verification verdict are persisted on the incident
(`resolution` field) as well as streamed to the dashboard.

## Repository layout

```
agentmesh/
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
│       ├── queue/            # BullMQ queue + worker
│       ├── agents/           # Agent interface, orchestrator, default pipeline
│       ├── sandbox/          # Docker sandbox runner
│       └── lib/              # logger, redis factory, graceful shutdown
├── frontend/
│   ├── vite.config.ts        # React + Tailwind plugins, /api and /ws dev proxy
│   └── src/
│       ├── App.tsx
│       ├── components/       # pipeline graph, event feed, incident list/form
│       ├── hooks/useEventStream.ts  # reconnecting WebSocket hook
│       ├── lib/api.ts
│       └── types.ts          # mirrors backend domain types
└── sandbox/
    ├── Dockerfile            # image used by SandboxRunner (agentmesh-sandbox:latest)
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

### 3a. Local development (hot reload)

```bash
cp backend/.env.example backend/.env     # PowerShell: Copy-Item backend/.env.example backend/.env
# set LLM_PROVIDER and the matching *_API_KEY in backend/.env
npm run infra:up                         # starts Redis only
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

## Configuration

Backend environment variables (validated at startup in `backend/src/config/env.ts`):

| Variable                     | Default                     | Description                                                                                   |
| ---------------------------- | --------------------------- | --------------------------------------------------------------------------------------------- |
| `NODE_ENV`                   | `development`               | `development` enables pretty logs                                                             |
| `PORT`                       | `4000`                      | HTTP + WebSocket port                                                                         |
| `LOG_LEVEL`                  | `info`                      | pino log level                                                                                |
| `CORS_ORIGIN`                | `http://localhost:5173`     | Comma-separated list of allowed origins                                                       |
| `REDIS_URL`                  | `redis://localhost:6379`    | Redis connection string                                                                       |
| `RUN_WORKERS`                | `true`                      | Run BullMQ workers inside the API process                                                     |
| `WORKER_CONCURRENCY`         | `2`                         | Incidents processed in parallel per worker process                                            |
| `DOCKER_SOCKET_PATH`         | platform default            | Docker Engine socket (named pipe on Windows)                                                  |
| `SANDBOX_IMAGE`              | `agentmesh-sandbox:latest`  | Image used for reproduction / verification containers                                         |
| `SANDBOX_WORKDIR`            | `/workspace`                | Project root inside the sandbox image                                                         |
| `SANDBOX_TEST_COMMAND`       | `npm test`                  | Command whose exit code decides pass / fail                                                   |
| `SANDBOX_SOURCE_DIRS`        | `src`                       | Comma-separated dirs the patcher may modify                                                   |
| `SANDBOX_TEST_DIRS`          | `test`                      | Comma-separated dirs given to the LLM as read-only context                                    |
| `SANDBOX_TIMEOUT_MS`         | `60000`                     | Container timeout; SIGTERM, then SIGKILL                                                      |
| `SANDBOX_REGRESSION_COMMAND` | _(empty)_                   | Wider suite after the target tests pass. Empty uses the target command                        |
| `SANDBOX_MEMORY_MB`          | `512`                       | Memory limit per sandbox container                                                            |
| `SANDBOX_CPUS`               | `1`                         | CPU quota per sandbox container                                                               |
| `LLM_PROVIDER`               | `openai`                    | `openai`, `anthropic` or `gemini`                                                             |
| `LLM_MODEL`                  | per provider                | Defaults: `gpt-4o`, `claude-sonnet-4-5`, `gemini-2.5-pro`                                     |
| `VISION_MODEL`               | `gemini-2.5-flash`          | Gemini model that reads incident screenshots (`GEMINI_API_KEY` required)                     |
| `OPENAI_API_KEY`             | _(empty)_                   | Required when `LLM_PROVIDER=openai`                                                           |
| `OPENAI_BASE_URL`            | `https://api.openai.com/v1` | Any OpenAI-compatible endpoint (Azure, vLLM, LiteLLM, …)                                      |
| `ANTHROPIC_API_KEY`          | _(empty)_                   | Required when `LLM_PROVIDER=anthropic`                                                        |
| `GEMINI_API_KEY`             | _(empty)_                   | Required when `LLM_PROVIDER=gemini`                                                           |
| `LLM_TIMEOUT_MS`             | `120000`                    | Per-request timeout (429 / 5xx are retried with backoff)                                      |
| `LLM_MAX_OUTPUT_TOKENS`      | `8192`                      | Output token cap for patch generation                                                         |
| `MAX_PATCH_RETRIES`          | `3`                         | Patch → verify retries after the first failed attempt (`PATCH_MAX_RETRIES` is a legacy alias) |
| `GITHUB_TOKEN`               | _(empty)_                   | Enables the PR agent (classic or fine-grained PAT with `contents` + `pull_requests`)          |
| `GITHUB_REPOSITORY`          | _(empty)_                   | `owner/repo`. Falls back to `incident.repository.url`                                         |
| `GITHUB_BASE_BRANCH`         | `main`                      | Branch the PR is opened against                                                               |

API keys are redacted from logs and only required once an incident reaches the root-cause step.

Frontend: `BACKEND_URL` (dev proxy target), `VITE_API_URL` and `VITE_WS_URL` (for builds served
separately from the API).

## API reference

| Method | Path                        | Description                                                |
| ------ | --------------------------- | ---------------------------------------------------------- |
| `GET`  | `/health`                   | Liveness probe                                             |
| `GET`  | `/health/ready`             | Readiness: Redis (required) and Docker (degraded)          |
| `POST` | `/api/incidents`            | Submit an incident → `202` with the incident record        |
| `POST` | `/api/v1/incidents/webhook` | Generic or Sentry APM alert → `202 { incidentId, status }` |
| `GET`  | `/api/incidents?limit=50`   | List recent incidents (summaries, newest first)            |
| `GET`  | `/api/incidents/:id`        | Full incident including payload                            |
| `GET`  | `/api/incidents/:id/events` | Replay event history for an incident                       |
| `WS`   | `/ws[?incidentId=<id>]`     | Live event stream, optionally filtered to an incident      |

Incident payload schema (`backend/src/domain/incident.ts`):

```ts
{
  title: string;                                  // required, 1–200 chars
  source?: 'ci' | 'monitoring' | 'manual';        // default 'manual'
  repository?: { url: string; ref?: string };     // ref defaults to 'main'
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

Untrusted code is executed only inside sandbox containers created by `SandboxRunner` with:

- networking disabled (`NetworkMode: none`)
- all Linux capabilities dropped and `no-new-privileges`
- memory, CPU, and PID limits
- a hard wall-clock timeout, followed by forced removal
- an `agentmesh.managed=true` label for auditing and garbage collection

> **Note:** mounting the Docker socket into the backend container grants it control of the host
> Docker daemon. For production, run the sandbox driver on dedicated, isolated hosts, or replace
> the socket with a rootless Docker / gVisor / Firecracker-backed runtime.

## Development workflow

| Command                 | Description                                    |
| ----------------------- | ---------------------------------------------- |
| `npm run dev`           | Backend (tsx watch) + frontend (Vite) together |
| `npm run build`         | Production builds of backend and frontend      |
| `npm run typecheck`     | Type-check backend and frontend                |
| `npm test`              | Backend unit tests (Vitest)                    |
| `npm run format`        | Prettier                                       |
| `npm run infra:up`      | Start Redis via Compose                        |
| `npm run compose:up`    | Build and start Redis + backend                |
| `npm run sandbox:build` | Build the `agentmesh-sandbox:latest` image     |
| `npm run sandbox:test`  | Run the sandbox test suite (fails by design)   |

## Roadmap

- [x] LLM-backed root-cause analysis and patch generation (OpenAI / Anthropic / Gemini)
- [x] Reproducer/verifier agents running real tests in Docker, with a patch → verify retry loop
- [x] Patch viewer (unified diff) with per-attempt verification results
- [x] GitHub PR agent (Octokit) after a verified patch
- [x] Multi-file import neighbourhood for root-cause / patcher context
- [x] Dashboard stage timings, retry counter, and patch download
- [ ] Repository checkout (`repository.url` / `ref`) instead of the baked-in sandbox image
- [ ] Interactive agent graph in the dashboard
- [ ] Shared `@agentmesh/contracts` package for backend/frontend types
- [ ] Authentication for API and WebSocket clients; signed CI webhooks
- [ ] Metrics (Prometheus) and tracing (OpenTelemetry) across API, workers and sandboxes
