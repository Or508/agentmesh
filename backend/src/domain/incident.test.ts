import { describe, expect, it } from 'vitest';
import { incidentPayloadSchema } from './incident.js';

describe('incidentPayloadSchema', () => {
  it('applies defaults for optional fields', () => {
    const payload = incidentPayloadSchema.parse({ title: 'checkout returns negative totals' });

    expect(payload).toMatchObject({
      source: 'manual',
      logs: '',
      failingTests: [],
      metadata: {},
    });
  });

  it('rejects an empty title', () => {
    expect(incidentPayloadSchema.safeParse({ title: '   ' }).success).toBe(false);
  });
});
