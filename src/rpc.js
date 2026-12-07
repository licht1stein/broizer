// Newline-delimited JSON over a Unix socket.
//   request  {"id":1,"method":"pins.list","params":{...}}
//   response {"id":1,"result":...} | {"id":1,"error":{"message":"..."}}
//   push     {"event":"pin.created","data":{...}}
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { ensureDir } from './paths.js';

function lines(socket, onMessage) {
  let buf = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      onMessage(msg);
    }
    if (buf.length > 8 * 1024 * 1024) socket.destroy();
  });
}

const send = (socket, obj) => {
  if (!socket.destroyed) socket.write(JSON.stringify(obj) + '\n');
};

// Bind a socket path safely: refuse if a live daemon answers, remove a stale
// file otherwise, then restrict to the owner.
export async function listenUnix(file, handler) {
  ensureDir(path.dirname(file));
  if (fs.existsSync(file)) {
    const alive = await new Promise((resolve) => {
      const c = net.connect(file);
      c.once('connect', () => { c.destroy(); resolve(true); });
      c.once('error', () => resolve(false));
    });
    if (alive) throw Object.assign(new Error('another telltale daemon is already listening on ' + file), { code: 'EADDRINUSE' });
    fs.unlinkSync(file);
  }
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const conn = new EventEmitter();
    conn.socket = socket;
    conn.push = (event, data) => send(socket, { event, data });
    socket.on('close', () => conn.emit('close'));
    socket.on('error', () => {});
    lines(socket, async (msg) => {
      if (msg.id === undefined) return;
      try {
        const result = await handler(msg.method, msg.params || {}, conn);
        send(socket, { id: msg.id, result: result === undefined ? null : result });
      } catch (e) {
        send(socket, { id: msg.id, error: { message: e.message || String(e) } });
      }
    });
  });
  const old = process.umask(0o177);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(file, resolve);
    });
  } finally {
    process.umask(old);
  }
  fs.chmodSync(file, 0o600);
  server.destroyAll = () => { for (const s of sockets) s.destroy(); };
  return server;
}

export function connectUnix(file, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(file);
    const t = setTimeout(() => { socket.destroy(); reject(new Error('timeout connecting to ' + file)); }, timeoutMs);
    socket.once('error', (e) => { clearTimeout(t); reject(e); });
    socket.once('connect', () => {
      clearTimeout(t);
      socket.removeAllListeners('error');
      const client = new EventEmitter();
      let next = 1;
      const pending = new Map();
      lines(socket, (msg) => {
        if (msg.event) return client.emit('push', msg.event, msg.data);
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
      });
      socket.on('error', () => {});
      socket.on('close', () => {
        for (const p of pending.values()) p.reject(new Error('telltale daemon connection closed'));
        pending.clear();
        client.closed = true;
        client.emit('close');
      });
      client.call = (method, params = {}) =>
        new Promise((res, rej) => {
          if (client.closed) return rej(new Error('telltale daemon connection closed'));
          const id = next++;
          pending.set(id, { resolve: res, reject: rej });
          send(socket, { id, method, params });
        });
      client.close = () => socket.end();
      client.socket = socket;
      resolve(client);
    });
  });
}
