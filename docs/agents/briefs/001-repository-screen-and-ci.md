Status: done
For: cursor

# 001 · Repository fields, CI example, README

## What changed in the backend (done by Claude, uncommitted)
- An incident with `repository` now runs that GitHub repository. Before, it always ran the bundled `sandbox/` sample.
- `POST /api/incidents` accepts `repository: { url, ref?, testCommand? }`. `url` is `owner/repo` or a github.com URL. `ref` is a branch, tag, or full SHA (default `main`). Without `testCommand` the server uses `npm test` or `python3 -m pytest -q`.
- The commit is pinned, and the pull request targets that repository and branch.
- `GITHUB_TOKEN` is sent only for repositories in `GITHUB_REPO_ALLOWLIST`. Public repositories work without it.
- Limits: 500 files, 1 MB a file, 8 MB in total. Binary files and symlinks are left out.
- The sandbox has no network. A project with dependencies fails with a message naming the missing one, until they are in the image set by `SANDBOX_ENGINE_IMAGE`.
- Two bugs fixed: Docker rejected every container (the seccomp profile was sent as a path), and the model received code with function bodies removed even when the project was small.

## Do
1. `frontend/src/components/IncidentForm.tsx`, `frontend/src/types.ts`: optional fields for repository, branch, and test command. Leave `repository` out of the request when the field is empty. Say under the field that empty runs the sample project.
2. Show the repository and branch next to the selected incident's title, if the summary has them. `IncidentSummary` omits `payload`, so do not guess: if the data is not there, write it under Questions.
3. `examples/github-actions/agentmesh.yml`: a workflow step that runs on test failure and posts `{ error, stackTrace, repository, branch }` to `POST /api/v1/incidents/webhook`, signed with HMAC-SHA256 over the raw body (`sha256=<hex>`). Read the header name from `backend/src/http`. Build the JSON with `jq`; never interpolate `${{ }}` values into the shell script, pass them through `env:`.
4. `README.md`: the points above, a recipe for a derived sandbox image with dependencies installed at `/node_modules`, and the roadmap. Repository checkout, authentication, signed webhooks, and metrics are done. Check each one in the code before ticking it.

## Do not edit
`backend/src/**`, `Dockerfile.sandbox`, `backend/Dockerfile`. Do not commit.

## Checks
- `npm run typecheck`
- `npm run build -w frontend`
- In the browser: submit once with a repository and once without.

## Questions

- `IncidentSummary` has no repository or branch. `incidentStore.list` drops `payload`, so the selected incident's title cannot show them. Should the backend add `repository: { url, ref }` to the summary?
- The roadmap item combined metrics and tracing. Prometheus metrics exist at `/metrics`; OpenTelemetry tracing does not, so tracing stays open.
- `docker-compose.yml` did not pass `SANDBOX_ENGINE_IMAGE` to `docker-policy`, which would reject a derived image. Added that variable there.

## Answers
