# Status log

Newest entry first.

## 2026-12-30 03:13 · cursor · brief 003 · blocked
- gitleaks scanned all 14 commits and found no leaks. `.env`, `backend/certs` and private keys were never committed. README now has a screenshot of a resolved incident and a section on what was and was not verified. Visibility was not changed.
- Files: README.md, docs/resolved-incident.png
- Checks: gitleaks v8.30.1 over `--all` found 0 leaks; `npm run typecheck` passed; `npm test` 358 passed; `prettier --check README.md` passed
- Questions: Owner, for the real pull request please create a small GitHub test repository, type `GITHUB_TOKEN` and `GITHUB_REPO_ALLOWLIST` into `backend/.env`, and set `GITHUB_DRY_RUN=false`.
- 2026-12-30 14:55: the owner approved a local commit. The repo stays private until the owner changes it.

## 2026-12-29 · claude · brief 003 · opened for Cursor
- Secret scan before the repo goes public, README, one real pull request. Dependency install left out.

## 2026-12-29 · cursor · 002 section 1 full app · done, uncommitted
- Cause: `DockerLiveSession` started each `docker exec` with `{ hijack: true, stdin: false }`. dockerode sends that object as the request body, and the Docker policy rejects the unknown `stdin` field, so the warm session pool could not start and the API exited. The exec now starts with `{ hijack: true }` only. The policy allowlist was not changed.
- The session path also had to match one-shot jobs: shell commands, per-command env, a fresh workspace for each file set, timeouts, and log streaming. Session workspaces of a live runner are no longer swept, a job lease stays alive while waiting on the model, a failed warm-up no longer leaves an unhandled rejection, one-element argv stays direct across the runner, and session containers left by a killed local runner are removed.
- Files: backend/src/sandbox/session/{dockerSession,remoteSession,lease}.ts, backend/src/sandbox/sandbox.service.ts, backend/src/sandbox/pool/{reaper,SandboxPoolManager}.ts, backend/src/sandbox/runner/{server,serve}.ts, backend/src/sandbox/policy/{proxy,run,launch}.ts, scripts/verify-sandbox-engine.mjs. Tests: backend/src/sandbox/session/{session.test,dockerSession.integration.test}.ts, backend/src/sandbox/runner/session.protocol.test.ts, backend/src/sandbox/policy/proxy.test.ts.
- Checks: typecheck, 358 unit tests, 1 e2e, 13 Docker integration tests. From the browser, with Redis, the mTLS runner, workers on, and no mock: the sample incident ended `resolved` with a verified diff, and `zackerydev/noist` showed `Checked out zackerydev/noist@03aa0a0` in the feed.
- Not checked: sections 2 to 4 of brief 002 (dependency install, a real pull request, commits), docker compose with the full stack, and the repair and automation screens in the browser.

## 2026-12-29 · cursor · 001 repository screen and CI · done, uncommitted
- Optional repository, branch, and test command fields in the incident form. Signed GitHub Actions example using `x-agentmesh-signature`. README covers repository checkout, a derived sandbox image, and the roadmap.
- Files: frontend/src/components/IncidentForm.tsx, frontend/src/types.ts, examples/github-actions/agentmesh.yml, README.md, docker-compose.yml
- Checks: typecheck, frontend build. Submitted from the browser with and without a repository; the stored payloads matched. The workflow step was accepted by a local API with webhook signing on. The derived image recipe resolved a package from `/node_modules`.
- Not done: repository next to the incident title, because `IncidentSummary` does not carry it.
- Not checked: the workflow on GitHub itself, the full incident pipeline. The API was started with `MOCK_SANDBOX=true` and no workers because the sandbox session pool failed to start.

## 2026-12-29 · claude · repository checkout · done, uncommitted
- Repository checkout, seccomp fix, prompt context fix. Details in brief 001.
- Files: backend/src/repository/**, backend/src/agents/{pipeline,prAgent,types}.ts, backend/src/context/renderer.ts, backend/src/domain/incident.ts, backend/src/patching/diff.ts, backend/src/queue/incidentWorker.ts, backend/src/sandbox/incidentSandbox.ts, backend/src/sandbox/policy/isolation.ts, backend/Dockerfile, backend/package.json
- Checks: 352 unit tests, 1 e2e, 8 Docker integration tests, typecheck, build. A buggy local git repository was fixed and verified with Gemini in 14 s.
- Not checked: the full app through the queue and the mTLS runner, a real pull request, docker compose with the new image.
