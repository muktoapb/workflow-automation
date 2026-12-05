// Live AI events for the browser (SSE) without import cycles.
import { EventEmitter } from 'node:events';
import { q } from '../db.js';

export const aiBus = new EventEmitter();
aiBus.setMaxListeners(50);

export function notify(sessionId, payload) {
  aiBus.emit('ai', { sessionId, ...payload });
}

export async function refreshSession(sessionId) {
  const { rows: [session] } = await q('SELECT * FROM ai_sessions WHERE id=$1', [sessionId]);
  if (session) notify(sessionId, { session });
  return session;
}
