import { Worker } from 'bullmq';
import { logger } from '../../lib/logger.js';
import { createRedisConnection } from '../../lib/redis.js';
import { INCIDENT_DLQ_NAME, type IncidentDeadLetter } from './incidentDlq.js';

/**
 * Records a parked incident. It does not run the healing loop and does not
 * clear the cursor, so {@link replayIncidentJob} can resume the same history.
 */
export async function acknowledgeDeadLetter(letter: IncidentDeadLetter): Promise<void> {
  logger.error(
    {
      incidentId: letter.incidentId,
      attempts: letter.attemptsMade,
      reason: letter.failedReason,
    },
    'Incident moved to the dead-letter queue',
  );
}

export function startIncidentDlqConsumer(): Worker<IncidentDeadLetter, void> {
  const connection = createRedisConnection('dlq');
  const worker = new Worker<IncidentDeadLetter, void>(
    INCIDENT_DLQ_NAME,
    async (job) => {
      await acknowledgeDeadLetter(job.data);
    },
    { connection, concurrency: 1 },
  );
  worker.on('closed', () => void connection.quit());
  worker.on('error', (err) => logger.error({ err }, 'Incident dead-letter worker error'));
  logger.info('Incident dead-letter consumer started');
  return worker;
}
