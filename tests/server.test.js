const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Use a throwaway database; must be set before the server is loaded.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-together-'));
process.env.DATA_DIR = dataDir;

const { io: connect } = require('socket.io-client');
const { server, io } = require('../server/index');
const roomManager = require('../server/rooms');
const db = require('../server/db');

let url;
const clients = [];

test.before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  clients.forEach(client => client.disconnect());
  await new Promise(resolve => io.close(resolve));
  db.getDb().close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function client() {
  const socket = connect(url, { transports: ['websocket'], forceNew: true });
  clients.push(socket);
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  return socket;
}

const join = (socket, roomCode, nickname, password) =>
  socket.timeout(2000).emitWithAck('join_room', { roomCode, user: { id: `u-${nickname}`, nickname }, password });

const next = (socket, event) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no "${event}" event`)), 2000);
    socket.once(event, data => {
      clearTimeout(timer);
      resolve(data);
    });
  });

/** Simulate a restart: forget the in-memory room but keep the database row. */
const forget = code => roomManager.rooms.delete(code);

test('master clock advances with the playback rate and stops when paused', () => {
  const room = roomManager.createRoom({ title: 'Clock' });
  roomManager.changeVideo(room.code, { type: 'direct', url: 'https://example.com/a.mp4', duration: 100 }, 'u', null);
  roomManager.playVideo(room.code, 10, null);
  roomManager.setPlaybackRate(room.code, 2, null);
  room.video.lastUpdated -= 5000;
  assert.ok(Math.abs(roomManager.getMasterClockTime(room) - 20) < 0.5);

  room.video.lastUpdated -= 600000;
  assert.equal(roomManager.getMasterClockTime(room), 100, 'capped at the duration');

  roomManager.pauseVideo(room.code, 42, null);
  room.video.lastUpdated -= 5000;
  assert.equal(roomManager.getMasterClockTime(room), 42);
});

test('a saved room is restored under its own code without creating another room', () => {
  const { code } = roomManager.createRoom({ title: 'Movie night', isPrivate: true, password: 'popcorn', controlMode: 'host_only' });
  const countRooms = () => db.getDb().prepare('SELECT COUNT(*) AS n FROM rooms').get().n;
  const before = countRooms();
  forget(code);

  const restored = roomManager.loadRoom(code.toLowerCase());
  assert.equal(restored.code, code);
  assert.equal(restored.title, 'Movie night');
  assert.equal(restored.controlMode, 'host_only');
  assert.equal(countRooms(), before);
  assert.equal(roomManager.verifyPassword(code, 'popcorn'), true);
  assert.equal(roomManager.verifyPassword(code, 'wrong'), false);
  assert.equal(roomManager.loadRoom('NOSUCH'), null);
});

test('joining an unknown code creates and saves a room with that code', async () => {
  const host = await client();
  const reply = await join(host, 'party1', 'Aya');
  assert.equal(reply.success, true);
  assert.equal(reply.snapshot.code, 'PARTY1');
  assert.equal(reply.snapshot.hostId, host.id);
  assert.equal(db.getRoom('PARTY1').code, 'PARTY1');
});

test('playback changes reach the other members', async () => {
  const [a, b] = [await client(), await client()];
  await join(a, 'SYNC01', 'Aya');
  await join(b, 'SYNC01', 'Omar');

  const played = next(b, 'sync_play');
  a.emit('sync_play', { currentTime: 33 });
  assert.equal((await played).currentTime, 33);
});

test('a guest cannot control a host-only room', async () => {
  const [host, guest] = [await client(), await client()];
  await join(host, 'HOST01', 'Aya');
  await join(guest, 'HOST01', 'Omar');

  const changed = next(guest, 'control_mode_changed');
  host.emit('set_control_mode', { mode: 'host_only' });
  await changed;

  const refused = next(guest, 'error_notice');
  guest.emit('sync_play', { currentTime: 50 });
  await refused;
  assert.equal(roomManager.getRoom('HOST01').video.paused, true);
});

test('a private room refuses a wrong password over the socket', async () => {
  const { code } = roomManager.createRoom({ title: 'Private', isPrivate: true, password: 's3cret' });
  const socket = await client();
  assert.equal((await join(socket, code, 'Omar', 'nope')).success, false);
  assert.equal((await join(socket, code, 'Omar', 's3cret')).success, true);
});

test('malformed events do not take the server down', async () => {
  const socket = await client();
  for (const event of ['join_room', 'heartbeat_ping', 'sync_play', 'change_video', 'queue_add', 'poll_create', 'sync_subtitles', 'kick_member']) {
    socket.emit(event);
    socket.emit(event, null);
    socket.emit(event, 'text');
  }
  const reply = await socket.timeout(2000).emitWithAck('join_room', { roomCode: 123, user: {} });
  assert.equal(reply.success, false);

  await join(socket, 'STILL1', 'Aya');
  socket.emit('poll_create', { question: 42, options: ['a', 'b'] });
  socket.emit('sync_subtitles');

  const health = await fetch(`${url}/health`).then(res => res.json());
  assert.equal(health.status, 'ok');
});

test('the REST API reports rooms, and unknown paths serve the app', async () => {
  const created = await fetch(`${url}/api/rooms/create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'From REST' })
  }).then(res => res.json());
  forget(created.code);

  const found = await fetch(`${url}/api/rooms/${created.code}`).then(res => res.json());
  assert.equal(found.room.title, 'From REST');
  assert.equal((await fetch(`${url}/api/rooms/NOSUCH`)).status, 404);
  assert.match(await fetch(`${url}/room/ABC123`).then(res => res.text()), /<!doctype html>/i);
});
