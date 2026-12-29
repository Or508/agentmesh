import { Octokit } from '@octokit/rest';
import type { GitHost, GitTreeFile } from './host.js';

export function createOctokitHost(token: string): GitHost {
  const octokit = new Octokit({ auth: token, userAgent: 'agentmesh' });

  const getCommit: GitHost['getCommit'] = async (owner, repo, sha) => {
    try {
      const { data } = await octokit.git.getCommit({ owner, repo, commit_sha: sha });
      return { sha, treeSha: data.tree.sha };
    } catch (err) {
      if (isMissing(err)) return undefined;
      throw err;
    }
  };

  return {
    getCommit,

    async getBranch(owner, repo, branch) {
      try {
        const { data } = await octokit.git.getRef({ owner, repo, ref: `heads/${branch}` });
        return await getCommit(owner, repo, data.object.sha);
      } catch (err) {
        if (isMissing(err)) return undefined;
        throw err;
      }
    },

    async createTree(owner, repo, baseTreeSha, files) {
      const { data } = await octokit.git.createTree({
        owner,
        repo,
        base_tree: baseTreeSha,
        tree: await blobs(octokit, owner, repo, files),
      });
      return data.sha;
    },

    async createCommit(owner, repo, draft) {
      const authorDate = new Date(draft.author.timestamp * 1000).toISOString();
      const committerDate = new Date(draft.committer.timestamp * 1000).toISOString();
      const { data } = await octokit.git.createCommit({
        owner,
        repo,
        message: draft.message,
        tree: draft.treeSha,
        parents: [draft.parentSha],
        author: { name: draft.author.name, email: draft.author.email, date: authorDate },
        committer: {
          name: draft.committer.name,
          email: draft.committer.email,
          date: committerDate,
        },
        ...(draft.signature ? { signature: draft.signature } : {}),
      });
      return data.sha;
    },

    async createBranch(owner, repo, branch, sha) {
      await octokit.git.createRef({ owner, repo, ref: `refs/heads/${branch}`, sha });
    },

    async updateBranch(owner, repo, branch, sha) {
      await octokit.git.updateRef({ owner, repo, ref: `heads/${branch}`, sha, force: false });
    },

    async findOpenPull(owner, repo, branch) {
      const { data } = await octokit.pulls.list({
        owner,
        repo,
        head: `${owner}:${branch}`,
        state: 'open',
        per_page: 1,
      });
      const pull = data[0];
      if (!pull) return undefined;
      return { number: pull.number, url: pull.html_url };
    },

    async createPull(owner, repo, draft) {
      const { data } = await octokit.pulls.create({
        owner,
        repo,
        title: draft.title,
        head: draft.branch,
        base: draft.baseBranch,
        body: draft.body,
      });
      return { number: data.number, url: data.html_url };
    },

    async updatePull(owner, repo, number, draft) {
      const { data } = await octokit.pulls.update({
        owner,
        repo,
        pull_number: number,
        title: draft.title,
        body: draft.body,
      });
      return { number: data.number, url: data.html_url };
    },
  };
}

async function blobs(
  octokit: Octokit,
  owner: string,
  repo: string,
  files: readonly GitTreeFile[],
): Promise<{ path: string; mode: '100644'; type: 'blob'; sha: string }[]> {
  return Promise.all(
    files.map(async (file) => {
      const { data } = await octokit.git.createBlob({
        owner,
        repo,
        content: file.content,
        encoding: 'utf-8',
      });
      return { path: file.path, mode: '100644' as const, type: 'blob' as const, sha: data.sha };
    }),
  );
}

function isMissing(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    (err as { status: number }).status === 404
  );
}
