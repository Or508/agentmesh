import { createSign } from 'node:crypto';
import type { CommitSignStatus } from './identity.js';

export interface CommitSigner {
  /** Armored detached signature of the unsigned commit payload. Empty when unsigned. */
  sign(commitPayload: string): Promise<string>;
  getVerificationType(): CommitSignStatus;
}

/**
 * Signs with a PEM private key when one is configured.
 * No key, or an explicit `unsigned` type, leaves the commit unsigned.
 */
export class DefaultCommitSigner implements CommitSigner {
  constructor(
    private readonly privateKey?: string,
    private readonly requested: CommitSignStatus = 'unsigned',
  ) {}

  getVerificationType(): CommitSignStatus {
    if (!this.privateKey) return 'unsigned';
    return this.requested;
  }

  async sign(commitPayload: string): Promise<string> {
    const type = this.getVerificationType();
    if (type === 'unsigned' || !this.privateKey) return '';
    const signature = createSign('SHA256').update(commitPayload).end().sign(this.privateKey);
    const label = type === 'gpg' ? 'PGP SIGNATURE' : 'SSH SIGNATURE';
    const body = signature
      .toString('base64')
      .replace(/.{64}/g, (line) => `${line}\n`)
      .replace(/\n$/, '');
    return `-----BEGIN ${label}-----\n\n${body}\n-----END ${label}-----\n`;
  }
}
