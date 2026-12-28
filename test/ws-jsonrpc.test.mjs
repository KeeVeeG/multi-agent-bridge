// test/ws-jsonrpc.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { FrameBuffer, FrameDecoder, MAX_FRAGMENTS, MAX_MESSAGE_BYTES, encodeClose, encodePong, encodeText, readFrameLength, upgradeRequest } from '../lib/providers/codex/ws-jsonrpc.mjs';

const UPGRADED = 'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n';

function serverFrame(opcode, payload, { fin = true } = {}) {
  const body = Buffer.from(payload);
  const header = body.length < 126 ? Buffer.from([(fin ? 0x80 : 0) | opcode, body.length])
    : Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode, 126]), Buffer.from([body.length >> 8, body.length & 255])]);
  return Buffer.concat([header, body]);
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const acceptFor = key => createHash('sha1').update(key + GUID).digest('base64');

test('upgrade request is a WebSocket upgrade with a fresh key and the matching accept value each time', () => {
  const first = upgradeRequest();
  assert.match(first.text, /^GET \/ HTTP\/1\.1\r\n/);
  assert.match(first.text, /Upgrade: websocket\r\n/);
  assert.match(first.text, /Sec-WebSocket-Version: 13\r\n\r\n$/);
  const key = /Sec-WebSocket-Key: (.+)\r\n/.exec(first.text)[1];
  assert.equal(first.accept, acceptFor(key));
  assert.notEqual(first.text, upgradeRequest().text);
});

test('the decoder validates the accept key when one is expected', () => {
  const { accept } = upgradeRequest();
  const good = `HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`;
  assert.deepEqual(new FrameDecoder({ accept }).push(Buffer.from(good)), [{ type: 'open' }]);
  assert.throws(() => new FrameDecoder({ accept }).push(Buffer.from(UPGRADED)), /invalid WebSocket accept key/);
  const wrong = `HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: nope\r\n\r\n`;
  assert.throws(() => new FrameDecoder({ accept }).push(Buffer.from(wrong)), /invalid WebSocket accept key/);
});

test('masked client frames round-trip through the decoder at every length class', () => {
  for (const size of [5, 125, 126, 300, 70000]) {
    const text = 'x'.repeat(size);
    const decoder = new FrameDecoder({ upgraded: true, clientFrames: true });
    assert.deepEqual(decoder.push(encodeText(text)), [{ type: 'text', text }], `size ${size}`);
  }
});

test('decoder waits for the upgrade, reports open, and accepts bytes split across chunks', () => {
  const { accept } = upgradeRequest();
  const decoder = new FrameDecoder({ accept });
  const head = `HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`;
  const wire = Buffer.concat([Buffer.from(head), serverFrame(1, '{"id":1}')]);
  const events = [];
  for (let offset = 0; offset < wire.length; offset += 7) events.push(...decoder.push(wire.subarray(offset, offset + 7)));
  assert.deepEqual(events, [{ type: 'open' }, { type: 'text', text: '{"id":1}' }]);
});

test('decoder rejects a refused upgrade and types an authorization refusal as access denied', () => {
  for (const status of ['401 Unauthorized', '403 Forbidden']) {
    assert.throws(() => new FrameDecoder({ accept: upgradeRequest().accept }).push(Buffer.from(`HTTP/1.1 ${status}\r\n\r\n`)),
      error => error.reason === 'access_denied' && /denied/.test(error.message));
  }
  for (const status of ['400 Bad Request', '502 Bad Gateway']) {
    assert.throws(() => new FrameDecoder({ accept: upgradeRequest().accept }).push(Buffer.from(`HTTP/1.1 ${status}\r\n\r\n`)),
      error => /refused the WebSocket upgrade/.test(error.message) && error.reason === 'protocol_incompatible', status);
  }
});

test('a decoder that reads the upgrade cannot be built without the expected accept key', () => {
  assert.throws(() => new FrameDecoder(), /accept key is required/);
  assert.doesNotThrow(() => new FrameDecoder({ upgraded: true }));
});

test('fragmented text messages are reassembled and ping and close are reported', () => {
  const decoder = new FrameDecoder({ upgraded: true });
  const events = decoder.push(Buffer.concat([
    serverFrame(1, 'hel', { fin: false }), serverFrame(0, 'lo'), serverFrame(9, 'p'), serverFrame(8, ''),
  ]));
  assert.deepEqual(events, [{ type: 'text', text: 'hello' }, { type: 'ping', payload: Buffer.from('p') }, { type: 'close' }]);
});

test('oversize frames and messages are rejected', () => {
  assert.throws(() => encodeText('x'.repeat(MAX_MESSAGE_BYTES + 1)), /exceeds 8 MiB/);
  const header = Buffer.alloc(10);
  header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(MAX_MESSAGE_BYTES) + 1n, 2);
  assert.throws(() => new FrameDecoder({ upgraded: true }).push(header), /exceeds 8 MiB/);
});

test('invalid frame sequences are rejected: binary, stray continuation, fragmented or oversize control frames', () => {
  const fresh = () => new FrameDecoder({ upgraded: true });
  assert.throws(() => fresh().push(serverFrame(2, 'bin')), /unsupported binary frame/);
  assert.throws(() => fresh().push(serverFrame(0, 'orphan')), /unexpected continuation frame/);
  assert.throws(() => fresh().push(serverFrame(9, 'p', { fin: false })), /invalid control frame/);
  assert.throws(() => fresh().push(Buffer.concat([Buffer.from([0x89, 126, 0, 126]), Buffer.alloc(126)])), /invalid control frame/);
});

test('reserved bits, reserved opcodes, and a new message inside a fragmented one are rejected', () => {
  const fresh = () => new FrameDecoder({ upgraded: true });
  const reservedBit = serverFrame(1, 'hi');
  reservedBit[0] |= 0x40;
  assert.throws(() => fresh().push(reservedBit), /reserved bits/);
  assert.throws(() => fresh().push(serverFrame(3, 'x')), /unsupported frame type/);
  assert.throws(() => fresh().push(serverFrame(0xb, 'x')), /unsupported frame type/);
  assert.throws(() => fresh().push(Buffer.concat([serverFrame(1, 'part', { fin: false }), serverFrame(1, 'fresh')])),
    /new message before finishing/);
});

test('fragments survive an interleaved ping and a multibyte character split across them', () => {
  const bytes = Buffer.from('é→');
  const events = new FrameDecoder({ upgraded: true }).push(Buffer.concat([
    serverFrame(1, bytes.subarray(0, 1), { fin: false }), serverFrame(9, 'p'), serverFrame(0, bytes.subarray(1)),
  ]));
  assert.deepEqual(events, [{ type: 'ping', payload: Buffer.from('p') }, { type: 'text', text: 'é→' }]);
});

test('an invalid frame keeps the events decoded before it in the same chunk', () => {
  const wire = Buffer.concat([serverFrame(1, '{"id":1}'), serverFrame(2, 'bin')]);
  assert.throws(() => new FrameDecoder({ upgraded: true }).push(wire), error =>
    /unsupported binary frame/.test(error.message) && JSON.stringify(error.events) === JSON.stringify([{ type: 'text', text: '{"id":1}' }]));
});

test('pong and close frames are masked control frames', () => {
  assert.equal(encodePong(Buffer.from('p'))[0], 0x8a);
  assert.equal(encodeClose()[0], 0x88);
  assert.equal(encodeClose()[1] & 0x80, 0x80);
});

test('R7-2: upgrade/framing/UTF-8 errors carry protocol_incompatible and reject bad headers before payload bytes arrive', () => {
  const isProto = pattern => err => err.reason === 'protocol_incompatible' && pattern.test(err.message);
  const accept = upgradeRequest().accept;

  // 1. Upgrade errors (other than 401/403 access_denied) are tagged protocol_incompatible.
  assert.throws(() => new FrameDecoder({ accept }).push(Buffer.from('HTTP/1.1 502 Bad Gateway\r\n\r\n')), isProto(/refused the WebSocket upgrade/));
  assert.throws(() => new FrameDecoder({ accept }).push(Buffer.alloc(16385, 0x41)), isProto(/too large/));
  assert.throws(() => new FrameDecoder({ accept }).push(Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: wrong\r\n\r\n`)), isProto(/accept key/));
  assert.throws(() => new FrameDecoder({ accept }).push(Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nsec-websocket-accept: ${accept}\r\n\r\n`)), isProto(/upgrade headers/));

  // 2. Invalid UTF-8 carries protocol_incompatible.
  assert.throws(() => new FrameDecoder({ upgraded: true }).push(serverFrame(1, Buffer.from([0xff, 0xfe]))), isProto(/Invalid UTF-8/));

  // 3. Header-only invalid frames reject immediately without waiting for payload bytes.
  const fresh = () => new FrameDecoder({ upgraded: true });
  // Fragmented control frame header declaring 10 payload bytes (0 payload bytes sent)
  assert.throws(() => fresh().push(Buffer.from([0x09, 10])), isProto(/invalid control frame/));
  // Oversize control frame header declaring 126 payload bytes (0 payload bytes sent)
  assert.throws(() => fresh().push(Buffer.from([0x89, 126, 0, 126])), isProto(/invalid control frame/));
  // 1-byte close frame header (0 payload bytes sent)
  assert.throws(() => fresh().push(Buffer.from([0x88, 1])), isProto(/invalid control frame/));
  // Reserved control opcode header declaring 10 payload bytes (0 payload bytes sent)
  assert.throws(() => fresh().push(Buffer.from([0x8b, 10])), isProto(/unsupported frame type/));
  // Binary frame header declaring 4096 payload bytes (0 payload bytes sent)
  assert.throws(() => fresh().push(Buffer.from([0x82, 126, 0x10, 0x00])), isProto(/unsupported binary frame/));
  // Reserved non-control opcode header declaring 100 payload bytes (0 payload bytes sent)
  assert.throws(() => fresh().push(Buffer.from([0x83, 100])), isProto(/unsupported frame type/));
  // Orphan continuation header declaring 100 payload bytes (0 payload bytes sent)
  assert.throws(() => fresh().push(Buffer.from([0x80, 100])), isProto(/unexpected continuation frame/));

  // New text frame header while fragmenting (0 payload bytes for second frame)
  const midFrag = fresh();
  assert.deepEqual(midFrag.push(serverFrame(1, 'part', { fin: false })), []);
  assert.throws(() => midFrag.push(Buffer.from([0x81, 100])), isProto(/new message before finishing/));

  // Oversize fragmented message rejected from the second fragment's 10-byte header alone (0 payload bytes for second frame)
  const bigFrag = fresh();
  const half = Math.floor(MAX_MESSAGE_BYTES / 2) + 1;
  const firstHdr = Buffer.alloc(10);
  firstHdr[0] = 0x01; // fin=0, opcode=1
  firstHdr[1] = 127;
  firstHdr.writeBigUInt64BE(BigInt(half), 2);
  assert.deepEqual(bigFrag.push(Buffer.concat([firstHdr, Buffer.alloc(half, 0x61)])), []);
  const secondHdr = Buffer.alloc(10);
  secondHdr[0] = 0x80; // fin=1, opcode=0 (continuation)
  secondHdr[1] = 127;
  secondHdr.writeBigUInt64BE(BigInt(half), 2);
  assert.throws(() => bigFrag.push(secondHdr), isProto(/exceeds 8 MiB/));
});

test('R8 C3-P2-4: 2-byte invalid headers with extended length indicators fail immediately and non-minimal RFC 6455 lengths are rejected', () => {
  const isProto = pattern => err => err.reason === 'protocol_incompatible' && pattern.test(err.message);
  const fresh = () => new FrameDecoder({ upgraded: true });

  // 1. 2-byte-only headers with extended length indicators (126/127) must fail immediately instead of stalling for length bytes.
  assert.throws(() => fresh().push(Buffer.from([0x89, 126])), isProto(/invalid control frame/));
  assert.throws(() => fresh().push(Buffer.from([0x89, 127])), isProto(/invalid control frame/));
  assert.throws(() => fresh().push(Buffer.from([0x09, 126])), isProto(/invalid control frame/));
  assert.throws(() => fresh().push(Buffer.from([0x8b, 126])), isProto(/invalid control frame/));
  assert.throws(() => fresh().push(Buffer.from([0x8b, 127])), isProto(/invalid control frame/));
  assert.throws(() => fresh().push(Buffer.from([0x82, 126])), isProto(/unsupported binary frame/));
  assert.throws(() => fresh().push(Buffer.from([0x82, 127])), isProto(/unsupported binary frame/));
  assert.throws(() => fresh().push(Buffer.from([0x83, 127])), isProto(/unsupported frame type/));
  assert.throws(() => fresh().push(Buffer.from([0x80, 126])), isProto(/unexpected continuation frame/));
  assert.throws(() => fresh().push(Buffer.from([0x80, 127])), isProto(/unexpected continuation frame/));

  const midFrag = fresh();
  assert.deepEqual(midFrag.push(serverFrame(1, 'part', { fin: false })), []);
  assert.throws(() => midFrag.push(Buffer.from([0x81, 126])), isProto(/new message before finishing/));
  assert.throws(() => midFrag.push(Buffer.from([0x81, 127])), isProto(/new message before finishing/));

  // 2. Non-minimal RFC 6455 payload lengths (126 encoding < 126, 127 encoding < 65536) are rejected with protocol_incompatible.
  for (const len of [0, 1, 125]) {
    const hdr16 = Buffer.from([0x81, 126, len >> 8, len & 0xff]);
    assert.throws(() => readFrameLength(hdr16, 'too large'), isProto(/Non-minimal/), `short=126 len=${len}`);
    assert.throws(() => fresh().push(Buffer.concat([hdr16, Buffer.alloc(len, 0x61)])), isProto(/Non-minimal/), `decoder short=126 len=${len}`);
  }
  for (const len of [0n, 125n, 126n, 65535n]) {
    const hdr64 = Buffer.alloc(10);
    hdr64[0] = 0x81;
    hdr64[1] = 127;
    hdr64.writeBigUInt64BE(len, 2);
    assert.throws(() => readFrameLength(hdr64, 'too large'), isProto(/Non-minimal/), `short=127 len=${len}`);
    assert.throws(() => fresh().push(hdr64), isProto(/Non-minimal/), `decoder short=127 len=${len}`);
  }

  // 3. Minimal boundary encodings (126 via 16-bit, 65536 via 64-bit) remain valid.
  const min16 = Buffer.from([0x81, 126, 0x00, 126]);
  assert.deepEqual(readFrameLength(min16, 'too large'), { length: 126, offset: 4 });
  const min64 = Buffer.alloc(10);
  min64[0] = 0x81;
  min64[1] = 127;
  min64.writeBigUInt64BE(65536n, 2);
  assert.deepEqual(readFrameLength(min64, 'too large'), { length: 65536, offset: 10 });
});

test('R9 C4-P1-4 & C4-P2-4: MAX_FRAGMENTS caps fragmentation and FrameBuffer bounds/releases scratch storage', () => {
  assert.equal(MAX_FRAGMENTS, 4096);
  const isProto = pattern => err => err.reason === 'protocol_incompatible' && pattern.test(err.message);

  // 1. Exactly MAX_FRAGMENTS total frames (1 text + MAX_FRAGMENTS - 2 empty continuations + 1 final) succeeds.
  const atLimit = new FrameDecoder({ upgraded: true });
  const parts = [serverFrame(1, 'a', { fin: false })];
  for (let i = 1; i < MAX_FRAGMENTS - 1; i++) parts.push(serverFrame(0, '', { fin: false }));
  parts.push(serverFrame(0, 'z', { fin: true }));
  assert.deepEqual(atLimit.push(Buffer.concat(parts)), [{ type: 'text', text: 'az' }]);

  // 2. Exceeding MAX_FRAGMENTS rejects immediately on the (MAX_FRAGMENTS + 1)th frame header (even 0-byte continuation).
  const overLimit = new FrameDecoder({ upgraded: true });
  const prefix = [serverFrame(1, 'a', { fin: false })];
  for (let i = 1; i < MAX_FRAGMENTS; i++) prefix.push(serverFrame(0, '', { fin: false }));
  assert.deepEqual(overLimit.push(Buffer.concat(prefix)), []);
  assert.throws(() => overLimit.push(Buffer.from([0x80, 0x00])), isProto(/fragment/i));

  // 3. FrameDecoder.reset() clears partial state and scratch buffers.
  overLimit.reset();
  assert.deepEqual(overLimit.push(serverFrame(1, 'fresh')), [{ type: 'text', text: 'fresh' }]);

  // 4. FrameBuffer releases >64 KiB scratch when !pending.length, caps doubling growth at MAX_MESSAGE_BYTES + 65536, and supports reset().
  const fb = new FrameBuffer();
  const big1 = Buffer.alloc(100_000, 0x41);
  const big2 = Buffer.alloc(100_000, 0x42);
  const combined = fb.append(big1, big2);
  assert.equal(combined.length, 200_000);
  assert.ok(combined.buffer.byteLength >= 200_000);
  // Idle append (!pending.length) releases >64 KiB backing storage.
  const idleChunk = Buffer.from('tiny');
  assert.equal(fb.append(Buffer.alloc(0), idleChunk), idleChunk);
  const smallSlabLimit = Math.max(65536, Buffer.poolSize + 4096, Buffer.allocUnsafe(1024).buffer.byteLength);
  const smallCombined = fb.append(Buffer.from('ab'), Buffer.from('cd'));
  assert.equal(smallCombined.toString(), 'abcd');
  assert.notEqual(smallCombined.buffer, combined.buffer, 'expected >64 KiB scratch buffer to be released');
  assert.ok(
    smallCombined.buffer.byteLength < combined.buffer.byteLength && smallCombined.buffer.byteLength <= smallSlabLimit,
    `expected fresh small backing buffer (< ${combined.buffer.byteLength} and <= ${smallSlabLimit}); got ${smallCombined.buffer.byteLength}`,
  );

  // Growth cap: appending across >half MAX_MESSAGE_BYTES caps allocation at MAX_MESSAGE_BYTES + 65536 (not 2x).
  const capBuf = new FrameBuffer();
  const fiveMiB = Buffer.alloc(5 * 1024 * 1024, 0x61);
  const oneMiB = Buffer.alloc(1024 * 1024, 0x62);
  const grown = capBuf.append(fiveMiB, oneMiB);
  assert.equal(grown.length, 6 * 1024 * 1024);
  assert.ok(grown.buffer.byteLength <= MAX_MESSAGE_BYTES + 65536, `expected growth capped at MAX_MESSAGE_BYTES + 65536, got ${grown.buffer.byteLength}`);

  // Exact allocation when size > MAX_MESSAGE_BYTES + 65536.
  const hugeA = Buffer.alloc(MAX_MESSAGE_BYTES + 40_000, 0x63);
  const hugeB = Buffer.alloc(40_000, 0x64);
  const exact = capBuf.append(hugeA, hugeB);
  assert.equal(exact.length, MAX_MESSAGE_BYTES + 80_000);
  assert.equal(exact.buffer.byteLength, MAX_MESSAGE_BYTES + 80_000);

  // reset() drops retained scratch immediately.
  capBuf.reset();
  const afterReset = capBuf.append(Buffer.from('x'), Buffer.from('y'));
  assert.equal(afterReset.toString(), 'xy');
  assert.notEqual(afterReset.buffer, exact.buffer, 'expected reset() to drop huge backing buffer');
  assert.ok(
    afterReset.buffer.byteLength < exact.buffer.byteLength && afterReset.buffer.byteLength <= smallSlabLimit,
    `expected small buffer after reset() (< ${exact.buffer.byteLength} and <= ${smallSlabLimit}); got ${afterReset.buffer.byteLength}`,
  );
});
