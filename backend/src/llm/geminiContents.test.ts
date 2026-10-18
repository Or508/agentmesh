import { describe, expect, it } from 'vitest';
import { geminiContents } from './providers.js';

describe('geminiContents', () => {
  it('attaches a screenshot as Gemini inlineData and leaves text-only calls unchanged', () => {
    expect(geminiContents('look at this', [{ mimeType: 'image/png', data: 'AAAA' }])).toEqual([
      {
        role: 'user',
        parts: [{ text: 'look at this' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }],
      },
    ]);
    expect(geminiContents('no image')).toEqual([{ role: 'user', parts: [{ text: 'no image' }] }]);
  });
});
