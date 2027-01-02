import { Hono } from 'hono';
import { compareCacheTtl, unavailable } from '../../analysis/cache-ttl.js';
import { getAgentRelationships, getSession } from '../../db/queries/sessions.js';
import { parseTranscriptWithTitle } from '../../ingestion/jsonl-parser.js';
import { buildTokenSnapshots } from '../../ingestion/token-tracker.js';
import type { TranscriptMessage } from '../../shared/types.js';
import { assembleTokenBudget, billedParentTokens } from './sessions.js';

const sessionCacheTtl = new Hono();

// GET /api/sessions/:id/cache-ttl → would the session have cost less on the
// other cache TTL? Read-only: the transcript is re-read on every request and
// nothing is stored. A comparison that can't be made is still a 200, with
// `status: 'unavailable'` and a reason; only an unknown session is a 404.
sessionCacheTtl.get('/api/sessions/:id/cache-ttl', async (c) => {
  const id = c.req.param('id');
  const session = getSession(id);
  if (!session) {
    return c.json({ error: 'Session not found' }, 404);
  }

  const messages = session.transcript_path ? await readMessages(session.transcript_path) : null;
  if (!messages) {
    return c.json(unavailable('transcript_missing'));
  }

  const agents = getAgentRelationships(id);
  const budget = assembleTokenBudget(session, agents, null);

  return c.json(compareCacheTtl({
    snapshots: buildTokenSnapshots(messages, session.model),
    model: session.model,
    billedParent: billedParentTokens(session, agents),
    costTotal: budget.cost_total,
    parentCost: budget.parent.cost,
    agentsCost: budget.agents.cost,
  }));
});

/** The transcript's messages, or null when the file no longer exists. */
async function readMessages(path: string): Promise<TranscriptMessage[] | null> {
  try {
    return (await parseTranscriptWithTitle(path)).messages;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export { sessionCacheTtl };
