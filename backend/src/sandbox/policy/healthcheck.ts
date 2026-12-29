import http from 'node:http';

const socketPath = process.env.DOCKER_POLICY_SOCKET ?? '/var/run/agentmesh/docker.sock';
const req = http.request({ socketPath, path: '/_ping', method: 'GET' }, (res) => {
  res.resume();
  process.exit(res.statusCode === 200 ? 0 : 1);
});
req.on('error', () => process.exit(1));
req.end();
