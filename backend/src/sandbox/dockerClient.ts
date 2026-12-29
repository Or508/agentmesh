import Docker from 'dockerode';
import { env } from '../config/env.js';

/** Client for the host Docker Engine. Unset `DOCKER_SOCKET_PATH` uses the platform default. */
export function createDockerClient(): Docker {
  return env.DOCKER_SOCKET_PATH ? new Docker({ socketPath: env.DOCKER_SOCKET_PATH }) : new Docker();
}
