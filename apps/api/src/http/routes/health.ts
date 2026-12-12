import { z } from 'zod';
import { trackingState } from '../../alerts.js';
import { loadMigrations } from '../../migrate.js';
import type { App, Services } from '../context.js';

export async function healthRoutes(app: App, { db, config: settings }: Services): Promise<void> {
  const expected = (await loadMigrations()).length;
  const tags = ['Health'];
  const config = { access: 'public' } as const;

  app.get('/health/live', { config, schema: { tags, summary: 'Is the process running', response: { 200: z.object({ status: z.literal('ok') }) } } }, async () => ({
    status: 'ok' as const,
  }));

  const Ready = z.object({
    status: z.enum(['ready', 'not_ready']),
    database: z.enum(['ok', 'unavailable', 'migration_needed']),
    tracking: z.enum(['on', 'late', 'paused', 'off']).optional().describe('Automatic tracking. "late" needs a look, but does not stop SOLVEN serving requests'),
  });
  app.get('/health/ready', { config, schema: { tags, summary: 'Can it serve requests', response: { 200: Ready, 503: Ready } } }, async (req, reply) => {
    try {
      if ((await db.currentMigration()) === expected) {
        const { state } = await trackingState(db, settings.tracking);
        return { status: 'ready' as const, database: 'ok' as const, tracking: state };
      }
      return reply.status(503).send({ status: 'not_ready', database: 'migration_needed' });
    } catch (err) {
      req.log.warn({ code: (err as { code?: string }).code }, 'readiness check could not reach the database');
      return reply.status(503).send({ status: 'not_ready', database: 'unavailable' });
    }
  });
}
