import { ROLES } from '@solven/core';
import { z } from 'zod';

export const ErrorResponse = z.object({
  error: z.object({
    code: z.string().describe('Stable, machine-readable code'),
    message: z.string(),
    requestId: z.string(),
    fields: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  }),
});

/** Refusals that routes can return. */
export const errors = {
  400: ErrorResponse,
  401: ErrorResponse,
  403: ErrorResponse,
  404: ErrorResponse,
  409: ErrorResponse,
  422: ErrorResponse,
  429: ErrorResponse,
  503: ErrorResponse,
} as const;

export const Email = z.string().trim().max(254).pipe(z.email());
/** Only an upper bound here; the real rules are applied when a password is chosen. */
export const Password = z.string().min(1).max(1024);
export const RoleName = z.enum(ROLES);
export const Reason = z.string().trim().min(3).max(500);
export const OrgParams = z.object({ orgId: z.uuid() });
export const Empty = z.null().describe('No content');

/** Dates leave the API as ISO 8601 strings in UTC. */
export const Timestamp = z.iso.datetime();
export const iso = (d: Date) => d.toISOString();
export const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
