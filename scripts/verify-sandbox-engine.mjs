import { execFileSync, spawn } from 'node:child_process';

const image = 'agentmesh-sandbox-runner:latest';

function docker(args) {
  execFileSync('docker', args, { stdio: 'ignore', timeout: 30_000 });
}

try {
  docker(['version']);
  docker(['image', 'inspect', image]);
} catch {
  console.error(
    `Sandbox engine image ${image} is not available. Start Docker and run: npm run sandbox:engine:build`,
  );
  process.exit(1);
}

console.log(`Using ${image}`);

// Windows resolves npm to npm.cmd, which Node can only spawn through a shell.
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const child = spawn(
  npm,
  [
    'test',
    '-w',
    'backend',
    '--',
    'src/sandbox/sandbox.service.integration.test.ts',
    'src/agent/repair.service.integration.test.ts',
    'src/sandbox/runner/runner.integration.test.ts',
    'src/sandbox/policy/policy.integration.test.ts',
    'src/sandbox/session/dockerSession.integration.test.ts',
  ],
  {
    stdio: 'inherit',
    env: { ...process.env, SANDBOX_ENGINE_INTEGRATION: '1' },
    shell: process.platform === 'win32',
    windowsHide: true,
  },
);

child.on('error', (err) => {
  console.error(err);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
