import { z } from 'zod';
import { parseScreenshot, SCREENSHOT_MAX_CHARS } from './screenshot.js';

export const INCIDENT_STATUSES = [
  'queued',
  'triaging',
  'reproducing',
  'analyzing',
  'patching',
  'verifying',
  'publishing',
  'resolved',
  'unreproducible',
  'failed',
] as const;

export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const failingTestSchema = z.object({
  name: z.string().min(1),
  file: z.string().optional(),
  error: z.string().optional(),
});

export const incidentPayloadSchema = z.object({
  title: z.string().trim().min(1).max(200),
  source: z.enum(['ci', 'monitoring', 'manual']).default('manual'),
  repository: z
    .object({
      url: z.string().min(1),
      ref: z.string().min(1).default('main'),
      /** Runs inside the sandbox. Omitted means `npm test` or pytest, whichever the project has. */
      testCommand: z.string().trim().min(1).max(500).optional(),
    })
    .optional(),
  logs: z.string().max(500_000).default(''),
  failingTests: z.array(failingTestSchema).max(500).default([]),
  metadata: z.record(z.string(), z.unknown()).default({}),
  /** Image data URL (`data:image/png;base64,...`). Omitted when the incident is text-only. */
  screenshot: z.preprocess(
    (value) => (value === '' || value === null ? undefined : value),
    z
      .string()
      .max(SCREENSHOT_MAX_CHARS)
      .refine((value) => {
        try {
          parseScreenshot(value);
          return true;
        } catch {
          return false;
        }
      }, 'screenshot must be a base64 image data URL (png, jpeg, webp, or gif)')
      .optional(),
  ),
});

export type IncidentPayload = z.infer<typeof incidentPayloadSchema>;
export type IncidentPayloadInput = z.input<typeof incidentPayloadSchema>;

export interface IncidentResolution {
  verified: boolean;
  attempts: number;
  rootCause?: string;
  explanation?: string;
  diff?: string;
  changedFiles?: string[];
  pullRequest?: {
    url: string;
    number: number;
    branch: string;
    title?: string;
    merged?: boolean;
    mergeSha?: string;
    baseCommitSha?: string;
    commitSha?: string;
    signStatus?: 'gpg' | 'ssh' | 'unsigned';
    dryRun?: boolean;
  };
}

export interface Incident {
  id: string;
  title: string;
  source: IncidentPayload['source'];
  status: IncidentStatus;
  createdAt: string;
  updatedAt: string;
  error?: string;
  resolution?: IncidentResolution;
  payload: IncidentPayload;
}

export type IncidentSummary = Omit<Incident, 'payload'>;
