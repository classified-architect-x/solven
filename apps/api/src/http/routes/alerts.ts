import { z } from 'zod';
import { type App, metaOf, type Services, sessionOf } from '../context.js';
import { Empty, errors, OrgParams, Timestamp } from '../schemas.js';

const access = { access: 'session' } as const;
const tags = ['Alerts'];

export async function alertRoutes(app: App, { alerts }: Services): Promise<void> {
  const base = '/organisations/:orgId/alerts';
  const Alert = z.object({
    id: z.uuid(),
    kind: z.string(),
    severity: z.enum(['info', 'warning', 'critical']),
    message: z.string(),
    link: z.string().describe('Page of the web interface that shows more'),
    openedAt: Timestamp,
    canDismiss: z.boolean().describe('False for something that is still so: it goes away once solved'),
  });
  const Tracking = z.object({
    state: z.enum(['on', 'late', 'paused', 'off']).describe('"late": it should be running, but has not finished a round for 10 minutes'),
    lastRunAt: Timestamp.nullable(),
    sendingFailedSince: Timestamp.nullable().describe('Messages to the outside address are not arriving'),
  });
  app.get(
    base,
    {
      config: access,
      schema: {
        tags,
        summary: 'What needs attention, most serious first',
        params: OrgParams,
        response: { 200: z.object({ alerts: z.array(Alert), tracking: Tracking }), ...errors },
      },
    },
    async (req) => alerts.list(sessionOf(req), req.params.orgId),
  );
  app.post(
    `${base}/:id/dismiss`,
    { config: access, schema: { tags, summary: 'Mark news as seen, for everyone', params: OrgParams.extend({ id: z.uuid() }), response: { 204: Empty, ...errors } } },
    async (req, reply) => {
      await alerts.dismiss(sessionOf(req), req.params.orgId, req.params.id, metaOf(req));
      return reply.status(204).send(null);
    },
  );
}
