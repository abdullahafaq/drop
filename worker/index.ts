// Introduces two devices to each other. Static files never reach this code, only /api/* does.
//   POST /api/rooms            { key, group? } -> { room }   opens a room; `key` is the host's own random token
//   GET  /api/rooms/<room>/ws  WebSocket             joins it (room.ts)
import { ROOM } from '../src/shared/config.ts';
import { isRoomName, isToken, PROTOCOL, randomLetters } from '../src/shared/signal.ts';
import type { Room } from './room.ts';
export { Room } from './room.ts';

export interface Env {
  ASSETS: Fetcher;
  ROOMS: DurableObjectNamespace<Room>;
  OPEN_LIMIT: RateLimit;
  JOIN_LIMIT: RateLimit;
}

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const fail = (error: string, status: number) => json({ error }, status);

/** Only our own page may open or join rooms. */
function sameSite(request: Request, url: URL): boolean {
  const origin = request.headers.get('Origin');
  return !!origin && URL.canParse(origin) && new URL(origin).origin === url.origin;
}

async function openRoom(request: Request, env: Env): Promise<Response> {
  const text = await request.text();
  if (text.length > 200) return fail('body', 413);
  let [key, group]: [unknown, boolean] = [undefined, false];
  try {
    const body = JSON.parse(text) as { key?: unknown; group?: unknown } | null;
    [key, group] = [body?.key, body?.group === true];
  } catch { /* answered below */ }
  if (typeof key !== 'string' || !isToken(key)) return fail('key', 400);
  for (let attempt = 0; attempt < 8; attempt++) {
    const room = randomLetters(ROOM.nameLength);
    // A room can fail to start, for example during a deploy. The next one usually works.
    try {
      if (await env.ROOMS.get(env.ROOMS.idFromName(room)).open(key, group)) return json({ room });
    } catch (error) { console.error('A room didn\'t open.', error); }
  }
  return fail('busy', 503);
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const [, api, rooms, name, action, ...rest] = url.pathname.split('/');
    if (api !== 'api') return env.ASSETS.fetch(request);
    if (rooms !== 'rooms' || rest.length) return fail('not-found', 404);
    if (!sameSite(request, url)) return fail('origin', 403);
    const visitor = { key: request.headers.get('CF-Connecting-IP') ?? 'unknown' };

    if (name === undefined) {
      if (request.method !== 'POST') return fail('method', 405);
      if (!(await env.OPEN_LIMIT.limit(visitor)).success) return fail('slow-down', 429);
      return openRoom(request, env);
    }
    if (action !== 'ws' || !isRoomName(name)) return fail('not-found', 404);
    if (request.headers.get('Upgrade') !== 'websocket') return fail('upgrade', 426);
    if (request.headers.get('Sec-WebSocket-Protocol')?.split(',')[0]?.trim() !== PROTOCOL) return fail('protocol', 400);
    if (!(await env.JOIN_LIMIT.limit(visitor)).success) return fail('slow-down', 429);
    try { return await env.ROOMS.get(env.ROOMS.idFromName(name)).fetch(request); } catch (error) {
      // The page tries again by itself.
      console.error('A room didn\'t answer.', error);
      return fail('busy', 503);
    }
  },
} satisfies ExportedHandler<Env>;
