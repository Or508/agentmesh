import { describe, expect, it } from 'vitest';
import { incidentPayloadSchema } from './incident.js';
import { parseScreenshot } from './screenshot.js';

const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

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

  it('keeps a screenshot data URL on the payload forwarded to the job', () => {
    const payload = incidentPayloadSchema.parse({ title: 'broken total', screenshot: TINY_PNG });
    expect(parseScreenshot(payload.screenshot!).mimeType).toBe('image/png');
    expect(payload.screenshot).toBe(TINY_PNG);
  });

  it('rejects a screenshot that is not an image data URL', () => {
    expect(
      incidentPayloadSchema.safeParse({
        title: 'broken total',
        screenshot: 'data:text/plain;base64,YQ==',
      }).success,
    ).toBe(false);
  });

  it('treats an empty screenshot as omitted', () => {
    const payload = incidentPayloadSchema.parse({ title: 'broken total', screenshot: '' });
    expect(payload.screenshot).toBeUndefined();
  });
});
