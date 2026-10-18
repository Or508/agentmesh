import { incidentPayloadSchema, type IncidentPayload } from '../../domain/incident.js';

export class WebhookPayloadError extends Error {
  override readonly name = 'WebhookPayloadError';
}

interface StackFrame {
  function?: string;
  filename?: string;
  lineno?: number;
  colno?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function titleFrom(parts: Array<string | undefined>, fallback: string): string {
  const title = parts.filter(Boolean).join(': ').slice(0, 200);
  return title || fallback;
}

function formatFrames(frames: unknown): string {
  if (!Array.isArray(frames)) return '';
  return frames
    .map((frame) => {
      const item = asRecord(frame) as StackFrame | undefined;
      if (!item) return '';
      const at = item.function || 'anonymous';
      const file = item.filename ?? '?';
      const line = item.lineno ?? '?';
      return `    at ${at} (${file}:${line})`;
    })
    .filter(Boolean)
    .join('\n');
}

function sentryException(event: Record<string, unknown>): { message?: string; stack?: string } {
  const exception = asRecord(event.exception);
  const values = Array.isArray(exception?.values) ? exception.values : [];
  const first = asRecord(values[0]);
  if (!first) return {};
  const type = text(first.type);
  const value = text(first.value);
  const stacktrace = asRecord(first.stacktrace);
  return {
    message: [type, value].filter(Boolean).join(': '),
    stack: formatFrames(stacktrace?.frames),
  };
}

function fromGeneric(body: Record<string, unknown>): IncidentPayload | undefined {
  const error = text(body.error);
  if (!error) return undefined;
  const stackTrace = text(body.stackTrace) ?? text(body.stack);
  const service = text(body.service);
  const repository = text(body.repository);
  const branch = text(body.branch) ?? 'main';
  const metadata = asRecord(body.metadata) ?? {};

  return incidentPayloadSchema.parse({
    title: titleFrom([service, text(body.title) ?? error.split('\n')[0]], error),
    source: 'monitoring',
    ...(repository && { repository: { url: repository, ref: branch } }),
    logs: [error, stackTrace].filter(Boolean).join('\n\n'),
    metadata: { ...metadata, ...(service && { service }), ingress: 'webhook' },
  });
}

function fromSentry(body: Record<string, unknown>): IncidentPayload | undefined {
  const data = asRecord(body.data);
  if (!data) return undefined;
  const issue = asRecord(data.issue);
  const event = asRecord(data.event);
  if (!issue && !event) return undefined;

  const exception = event ? sentryException(event) : {};
  const issueMeta = asRecord(issue?.metadata);
  const message =
    exception.message ??
    text(issue?.title) ??
    text(event?.title) ??
    [text(issueMeta?.type), text(issueMeta?.value)].filter(Boolean).join(': ');
  if (!message) return undefined;

  const project = asRecord(issue?.project) ?? asRecord(event?.project);
  const service = text(project?.slug) ?? text(project?.name);
  const culprit = text(issue?.culprit) ?? text(event?.culprit);
  const stack = exception.stack;
  const webUrl = text(issue?.web_url) ?? text(event?.web_url);

  return incidentPayloadSchema.parse({
    title: titleFrom([service, message.split('\n')[0]], message),
    source: 'monitoring',
    logs: [message, culprit ? `culprit: ${culprit}` : '', stack].filter(Boolean).join('\n\n'),
    metadata: {
      ingress: 'sentry',
      ...(text(body.action) && { sentryAction: text(body.action) }),
      ...(text(issue?.id) && { sentryIssueId: text(issue?.id) }),
      ...(service && { service }),
      ...(webUrl && { url: webUrl }),
    },
  });
}

/** Maps a generic APM body or a Sentry issue/event alert onto an incident payload. */
export function normalizeWebhook(body: unknown): IncidentPayload {
  const record = asRecord(body);
  if (!record) throw new WebhookPayloadError('Webhook body must be a JSON object');

  const payload = fromGeneric(record) ?? fromSentry(record);
  if (!payload) {
    throw new WebhookPayloadError(
      'Missing error details. Send { error } or a Sentry issue/event payload.',
    );
  }
  return payload;
}
