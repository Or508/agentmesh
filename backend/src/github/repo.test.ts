import { describe, expect, it } from 'vitest';
import { parseGitHubRepo, resolveTargetRepo } from './repo.js';

describe('parseGitHubRepo', () => {
  it.each([
    ['acme/checkout', { owner: 'acme', repo: 'checkout' }],
    ['https://github.com/acme/checkout.git', { owner: 'acme', repo: 'checkout' }],
    ['git@github.com:acme/checkout.git', { owner: 'acme', repo: 'checkout' }],
  ])('parses %s', (input, expected) => {
    expect(parseGitHubRepo(input)).toEqual(expected);
  });

  it('rejects non-GitHub values', () => {
    expect(parseGitHubRepo('https://gitlab.com/acme/checkout')).toBeUndefined();
  });
});

describe('resolveTargetRepo', () => {
  it('prefers the configured repository over the incident URL', () => {
    expect(resolveTargetRepo('acme/sandbox', 'https://github.com/other/repo')).toEqual({
      owner: 'acme',
      repo: 'sandbox',
    });
  });
});
