import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('../../', import.meta.url));

describe('API process docker isolation', () => {
  it.each(['services.ts', 'index.ts', 'worker.ts'])(
    '%s does not open the Docker socket',
    async (name) => {
      const text = await readFile(join(src, name), 'utf8');
      expect(text).not.toContain('SandboxService');
      expect(text).not.toContain('createDockerClient');
      expect(text).not.toContain('docker.sock');
      expect(text).not.toContain('dockerode');
    },
  );
});
