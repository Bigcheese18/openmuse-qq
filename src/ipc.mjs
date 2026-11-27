// Event channel from the script inside QQ to this process: a Unix socket in a 0700 temp dir, authenticated by a
// one-time token. The only message going the other way is a settings update (`send`).
// Derived from OpenQQ's src/ipc.mjs (AGPL-3.0-or-later), action requests removed.
import { createServer } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function createNativeChannel() {
  const base = Buffer.byteLength(join(tmpdir(), 'omq-123456', 'ipc.sock')) <= 96 ? tmpdir() : '/tmp';
  const dir = mkdtempSync(join(base, 'omq-'));
  chmodSync(dir, 0o700);
  const path = join(dir, 'ipc.sock');
  const events = new EventEmitter();
  const token = randomBytes(32).toString('hex');
  const sockets = new Set();
  let authenticated = null;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    // An unauthenticated peer gets two seconds to say hello.
    socket.setTimeout(2000, () => socket.destroy());
    let buffer = '';
    let accepted = false;
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      sockets.delete(socket);
      if (accepted) events.emit('disconnected');
    });
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 2 * 1024 * 1024) { socket.destroy(); return; }
      for (let end; (end = buffer.indexOf('\n')) !== -1;) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let event;
        try { event = JSON.parse(line); } catch { socket.destroy(); return; }
        if (accepted) { events.emit('event', event); continue; }
        const candidate = typeof event?.token === 'string' ? Buffer.from(event.token) : Buffer.alloc(0);
        if (authenticated || event?.type !== 'hello' || candidate.length !== token.length
          || !timingSafeEqual(candidate, Buffer.from(token)) || !Number.isSafeInteger(event.pid) || event.pid <= 0) {
          socket.destroy(); return;
        }
        accepted = true;
        authenticated = socket;
        socket.setTimeout(0);
        events.emit('connected', { pid: event.pid });
      }
    });
  });
  server.maxConnections = 8;
  server.on('error', error => events.emit('failure', error));
  try {
    await new Promise((done, fail) => { server.once('error', fail); server.listen(path, done); });
    chmodSync(path, 0o600);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    events, path, token,
    // Returns false when QQ is not connected (the settings then apply at the next start).
    send(message) {
      if (!authenticated?.writable || authenticated.destroyed) return false;
      authenticated.write(JSON.stringify(message) + '\n');
      return true;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise(done => server.close(done));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
