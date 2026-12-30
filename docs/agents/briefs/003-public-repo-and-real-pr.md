Status: blocked
For: cursor

# 003 · Get AgentMesh ready to be public, then one real pull request

The repository is on the owner's resume, but `github.com/Or508/agentmesh` returns 404 to visitors.

## 1. Check before it goes public
- Scan the whole git history for secrets (gitleaks), not only the working tree. Check that `.env`, `backend/certs` and private keys were never committed.
- Report findings to the owner without printing secret values. If anything is found, stop: the repo stays private until the owner decides.
- README: one screenshot of a resolved incident, how to run it, and what was not verified.
- Check that `npm test` and `npm run typecheck` pass.
- The owner changes the visibility. Do not change it yourself.

## 2. A real pull request
Section 3 of brief 002, as written there. The owner types the token into `backend/.env`.

## Not in this brief
Installing project dependencies (section 2 of brief 002). It needs a networked exception in the sandbox policy and is left out.

## Questions

- Section 1 is done. Section 2 waits for the owner: a GitHub test repository, `GITHUB_TOKEN` and `GITHUB_REPO_ALLOWLIST` in `backend/.env`, and `GITHUB_DRY_RUN=false`.

## Answers
