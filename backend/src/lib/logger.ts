import { pino } from 'pino';
import { env } from '../config/env.js';

export const logger = pino({
  level: env.LOG_LEVEL,
  base: { service: 'agentmesh-backend' },
  redact: [
    'req.headers.authorization',
    'req.headers.cookie',
    'req.headers["x-hub-signature-256"]',
    'req.headers["x-agentmesh-signature"]',
    '*.OPENAI_API_KEY',
    '*.ANTHROPIC_API_KEY',
    '*.GEMINI_API_KEY',
    '*.GITHUB_TOKEN',
  ],
  ...(env.NODE_ENV === 'development' && {
    transport: {
      target: 'pino-pretty',
      options: { colorize: true, translateTime: 'SYS:HH:MM:ss' },
    },
  }),
});

export type Logger = typeof logger;
