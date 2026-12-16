import dashcore from '@dashevo/dashcore-lib';
import { BinaryReader, BinaryWriter } from '@bufbuild/protobuf/wire';
import { network as networkOf } from '../networks.mjs';
import { assert, hex, u32be, unhex } from '../util.mjs';

function subscription({ txid, rawtx }, height) {
  const tx = new dashcore.Transaction(rawtx);
  const filter = dashcore.BloomFilter.create(Math.max(100, 2 * tx.inputs.length + 2), 0.0001, crypto.getRandomValues(new Uint32Array(1))[0], 1);
  const insert = (hash, suffix = []) => {
    filter.insert(Buffer.concat([Buffer.from(hash), Buffer.from(suffix)]));
    filter.insert(Buffer.concat([Buffer.from(hash).reverse(), Buffer.from(suffix)]));
  };
  insert(unhex(txid));
  for (const input of tx.inputs) insert(input.prevTxId, u32be(input.outputIndex).reverse());
  const request = new BinaryWriter().tag(1, 2).fork()
    .tag(1, 2).bytes(Uint8Array.from(filter.vData)).tag(2, 0).uint32(filter.nHashFuncs)
    .tag(3, 0).uint32(filter.nTweak).tag(4, 0).uint32(filter.nFlags).join()
    .tag(3, 0).uint32(Math.max(1, height - 2)).finish();
  return Buffer.concat([Buffer.alloc(1), u32be(request.length), request]);
}

function* fields(message, number) {
  const reader = new BinaryReader(message);
  while (reader.pos < reader.len) {
    const [field, wire] = reader.tag();
    if (field === number && wire === 2) yield reader.bytes();
    else reader.skip(wire);
  }
}

async function stream(node, rec, signal, ready, validate) {
  const post = async (method, body) => {
    const response = await fetch(`${node}/org.dash.platform.dapi.v0.Core/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1' }, body, signal, redirect: 'error',
    });
    assert(response.ok && response.body, 'DAPI stream unavailable');
    return response.body;
  };
  const tip = await post('getBestBlockHeight', new Uint8Array(5));
  const frames = messages(tip);
  const { value } = await frames.next();
  await frames.return();
  const reader = new BinaryReader(value);
  assert(reader.uint32() === 8, 'missing Core height');
  const body = subscription(rec, reader.uint32());
  const feed = await post('subscribeToTransactionsWithProofs', body);
  for await (const frame of messages(feed)) {
    ready();
    for (const batch of fields(frame, 2)) {
      for (const bytes of fields(batch, 1)) {
        const instantLock = hex(bytes);
        if (validate(instantLock)) return { state: 'instantlocked', instantLock };
      }
    }
  }
  throw new Error('DAPI stream closed before InstantSend');
}

async function* messages(body) {
  let buffer = Buffer.alloc(0);
  const reader = body.getReader();
  try {
    while (true) {
      const { value: chunk, done } = await reader.read();
      if (done) return;
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 5) {
        const end = 5 + buffer.readUInt32BE(1);
        assert(buffer[0] === 0 && end <= 4 * 1024 * 1024, 'DAPI stream ended or invalid frame');
        if (buffer.length < end) break;
        yield buffer.subarray(5, end);
        buffer = buffer.subarray(end);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function watch(network, rec, signal, ready, validate) {
  const n = networkOf(network);
  const quorums = n.quorums ?? `https://quorums.${network}.networks.dash.org`;
  const response = await fetch(quorums + '/masternodes', { signal, redirect: 'error' });
  const { data } = await response.json();
  const port = network === 'mainnet' ? 443 : 1443;
  const nodes = new Set();
  for (const m of data) {
    if (m.status !== 'ENABLED' || m.versionCheck !== 'success' || m.platformHTTPPort !== port) continue;
    const host = m.address?.split(':')[0];
    if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) continue;
    const octets = host.split('.').map(Number);
    if (octets.some((o) => o > 255) || octets.join('.') !== host) continue;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b < 128)) continue;
    nodes.add(`https://${host}:${port}`);
  }
  const pool = [...nodes];
  const feeds = [];
  while (pool.length && feeds.length < 3) {
    const [node] = pool.splice(Math.floor(Math.random() * pool.length), 1);
    feeds.push(stream(node, rec, signal, ready, validate));
  }
  return Promise.any(feeds);
}

export async function openInstantLock(network, rec, validate) {
  if (network === 'local') return null;
  const controller = new AbortController();
  const close = () => controller.abort();
  let ready;
  const opened = new Promise((resolve) => { ready = resolve; });
  const timeout = setTimeout(close, 60000);
  const proof = watch(network, rec, controller.signal, ready, validate)
    .catch(() => null).finally(() => { clearTimeout(timeout); close(); });
  const opening = setTimeout(ready, 4000);
  await Promise.race([opened, proof]);
  clearTimeout(opening);
  return { proof, close };
}
