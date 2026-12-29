import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DryRunGitHubPublisher } from '../dryRun.js';
import { DefaultCommitSigner, type CommitSigner } from '../signer.js';

const BASE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function keyPair() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
}

describe('DefaultCommitSigner', () => {
  it.each([
    { key: undefined, requested: 'unsigned' as const, expected: 'unsigned' as const },
    { key: undefined, requested: 'gpg' as const, expected: 'unsigned' as const },
    { key: 'present', requested: 'unsigned' as const, expected: 'unsigned' as const },
    { key: 'present', requested: 'gpg' as const, expected: 'gpg' as const },
    { key: 'present', requested: 'ssh' as const, expected: 'ssh' as const },
  ])('type $requested with key=$key is $expected', ({ key, requested, expected }) => {
    const signer = new DefaultCommitSigner(key, requested);
    expect(signer.getVerificationType()).toBe(expected);
  });

  it('returns an empty signature when no key is configured', async () => {
    const signer = new DefaultCommitSigner();
    await expect(signer.sign('tree abc\n')).resolves.toBe('');
  });

  it('returns an armored signature that verifies against the public key', async () => {
    const { privateKey, publicKey } = keyPair();
    const signer = new DefaultCommitSigner(privateKey, 'gpg');
    const payload = 'tree abc\nparent def\n\nfix\n';
    const armored = await signer.sign(payload);

    expect(armored).toMatch(/^-----BEGIN PGP SIGNATURE-----/);
    expect(armored).toMatch(/-----END PGP SIGNATURE-----\n$/);
    const body = armored
      .split('\n')
      .filter((line) => line && !line.startsWith('-----'))
      .join('');
    const verified = createVerify('SHA256')
      .update(payload)
      .verify(publicKey, Buffer.from(body, 'base64'));
    expect(verified).toBe(true);
  });
});

describe('signed publication', () => {
  it('stores the armored signature and omits the unsigned footer', async () => {
    const signer: CommitSigner = {
      getVerificationType: () => 'ssh',
      sign: async () => '-----BEGIN SSH SIGNATURE-----\n\nYWJj\n-----END SSH SIGNATURE-----\n',
    };
    const publisher = new DryRunGitHubPublisher({ baseCommitSha: BASE, signer });
    const opened = await publisher.openPullRequest({
      repo: { owner: 'acme', repo: 'checkout' },
      baseBranch: 'main',
      branch: 'agentmesh/fix-incident-1',
      title: 'fix: coupon total',
      body: 'body',
      files: [{ path: 'src/pricing.js', content: 'hello\n' }],
    });

    expect(opened.signStatus).toBe('ssh');
    expect(opened.commit?.signature).toContain('BEGIN SSH SIGNATURE');
    expect(opened.commit?.message).toBe('fix: coupon total\n');
    expect(opened.commit?.message).not.toContain('unsigned');
  });
});
