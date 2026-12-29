Status: open
For: cursor

# 002 · Finish AgentMesh (after brief 001)

Claude's usage is spent, so Cursor owns the whole repo from here, `backend/src` included. Do not wait for a Claude review.

## 1. Run the full app (never checked)
Claude ran the pipeline by calling `SandboxService` directly. The path through the queue, the mTLS runner and the dashboard was not run.
- Start Docker Desktop, then `npm run infra:up`, `npm run dev:runner`, `npm run dev`. The `agentmesh-sandbox-runner:latest` image is built.
- Submit from http://localhost:5173: (a) no repository, title "Checkout total is wrong when a coupon is applied"; (b) a small public GitHub repository without dependencies.
- (a) must end `resolved` with a diff. (b) must show "Checked out owner/repo@sha" in the feed.
- Fix what breaks. Add a test for each fix.

## 2. Projects with dependencies
Today they stop with `The sandbox has no "x"`. Test containers must stay without a network.
- Write a short design under Questions first: where the install runs, how its result reaches the test container, how it is cached and size-limited.
- Installing runs untrusted code. Use `npm ci --ignore-scripts`, in a separate container that gets no tokens, no Docker socket and no host mounts beyond its own directory.
- Do not loosen `backend/src/sandbox/policy` for test containers. If the design needs that, stop and ask the owner.
- If this grows past a day, leave it out. The derived-image recipe in the README is enough for a demo.

## 3. A real pull request
Needs the owner: a test repository on GitHub, and `GITHUB_TOKEN` + `GITHUB_REPO_ALLOWLIST` typed by the owner into `backend/.env`. Never print or commit the token. Confirm `GITHUB_DRY_RUN` is off, run one incident, check the PR's branch, base and diff. Do not merge it.

## 4. Commit
Only after the owner says yes. Much of the working tree predates this work, so split it into a few logical commits. Check that `.env`, `backend/certs` and `dist` are not staged. No push.

## Checks
- `npm run typecheck`, `npm test`, `npm run test:e2e` (Redis must be up)
- `npm run sandbox:engine:verify`: run it after any change under `backend/src/sandbox`. Unit tests use a fake Docker and missed a bug that broke every run.

## Done means
Both incidents pass from the browser, the checks pass, and `docs/agents/status.md` lists what was and was not verified.

## Questions

### Design for projects with dependencies
- Install: a separate container from the same toolchain image runs `npm ci --ignore-scripts`. It gets only `package.json` and `package-lock.json` (checkout would keep the lockfile for this), no tokens, no Docker socket, and one bind mount of its own directory. It needs outbound network to reach the registry.
- Delivery: the runner copies the installed tree into `/workspace/node_modules` inside the existing single workspace bind before the test command. The test container keeps `NetworkMode: none`.
- Cache: keyed by the SHA-256 of the lockfile, the manifest, and the toolchain image. Stored on the runner host, with an LRU of a few entries.
- Limits: at most 200 MB and 20,000 files per install, a 120 s install timeout, and a total cache cap of 1 GB.
- Blocker: the runner reaches Docker only through the policy proxy, which rejects any network other than `none`. Starting the install container needs either a new networked exception in `backend/src/sandbox/policy` or a second process that holds the Docker socket. Left out until the owner decides.

## Answers
