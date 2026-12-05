import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { createBlobReadHandler } from '../api/blob-read.mjs';
import { get } from '@vercel/blob';
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';

const bytes = Buffer.from('0123456789');
const metadata = { size: bytes.length, contentType: 'video/mp4',
  url: 'https://test.private.blob.vercel-storage.com/uploads/video.mp4' };

function response() {
  const chunks = [];
  const result = new Writable({ write(chunk, encoding, done) { chunks.push(chunk); done(); } });
  result.headers = {};
  result.setHeader = (key, value) => { result.headers[key.toLowerCase()] = String(value); };
  result.removeHeader = key => { delete result.headers[key.toLowerCase()]; };
  result.status = code => { result.statusCode = code; return result; };
  result.send = body => { result.end(body); return result; };
  result.body = () => Buffer.concat(chunks).toString();
  return result;
}

function fixture() {
  const calls = [];
  const handler = createBlobReadHandler({
    headBlob: async (pathname, auth) => { calls.push({ pathname, auth }); return metadata; },
    getBlob: async (url, options) => {
      calls.push({ url, options });
      const range = options.headers?.Range;
      const [start, end] = range ? range.slice(6).split('-').map(Number) : [0, bytes.length - 1];
      const body = bytes.subarray(start, end + 1);
      return { statusCode: 200, headers: new Headers({
        'content-length': String(body.length),
        ...(range ? { 'content-range': `bytes ${start}-${end}/${bytes.length}` } : {}),
      }), stream: new ReadableStream({ start(controller) { controller.enqueue(body); controller.close(); } }) };
    },
  });
  return { calls, handler };
}

test('streams full video and uses the configured token for metadata and content', async () => {
  const previous = process.env.BLOB_READ_WRITE_TOKEN;
  process.env.BLOB_READ_WRITE_TOKEN = 'configured-store-token';
  try {
    const { handler, calls } = fixture();
    const res = response();
    await handler({ method: 'GET', url: '/blob/uploads/video.mp4', headers: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body(), bytes.toString());
    assert.equal(res.headers['content-type'], 'video/mp4');
    assert.equal(res.headers['content-length'], '10');
    assert.equal(res.headers['cache-control'], 'private, max-age=3600');
    assert.equal(calls[0].auth.token, 'configured-store-token');
    assert.equal(calls[1].options.token, 'configured-store-token');
  } finally {
    if (previous === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
    else process.env.BLOB_READ_WRITE_TOKEN = previous;
  }
});

test('serves browser byte, open-ended, suffix and clamped ranges as 206', async () => {
  for (const [range, expected, normalized] of [
    ['bytes=2-5', '2345', 'bytes=2-5'], ['bytes=7-', '789', 'bytes=7-9'],
    ['bytes=-3', '789', 'bytes=7-9'], ['bytes=8-99', '89', 'bytes=8-9'],
  ]) {
    const { handler, calls } = fixture();
    const res = response();
    await handler({ method: 'GET', url: '/api/blob-read.mjs?pathname=uploads/video.mp4', headers: { range } }, res);
    assert.equal(res.statusCode, 206);
    assert.equal(res.body(), expected);
    assert.equal(res.headers['content-length'], String(expected.length));
    assert.equal(res.headers['content-range'], `${normalized.replace('=', ' ')}/10`);
    assert.equal(res.headers['cache-control'], 'private, max-age=3600');
    assert.equal(calls[1].options.headers.Range, normalized);
  }
});

test('HEAD reads only metadata', async () => {
  const { handler, calls } = fixture();
  const res = response();
  await handler({ method: 'HEAD', url: '/blob/uploads/video.mp4', headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-length'], '10');
  assert.equal(res.body(), '');
  assert.equal(calls.length, 1);
});

test('real SDK sends the token and range and preserves partial response headers', async () => {
  const previousDispatcher = getGlobalDispatcher();
  const previousToken = process.env.BLOB_READ_WRITE_TOKEN;
  const mock = new MockAgent();
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
  process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_TestStore_01234567890123456789012345678901';
  mock.get('https://test.private.blob.vercel-storage.com').intercept({
    method: 'GET', path: '/uploads/video.mp4',
    headers: { authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}`, range: 'bytes=2-5' },
  }).reply(206, '2345', { headers: {
    'content-range': 'bytes 2-5/10', 'content-length': '4', 'content-type': 'video/mp4',
  } });
  try {
    const handler = createBlobReadHandler({ headBlob: async () => metadata, getBlob: get });
    const res = response();
    await handler({ method: 'GET', url: '/blob/uploads/video.mp4', headers: { range: 'bytes=2-5' } }, res);
    assert.equal(res.statusCode, 206);
    assert.equal(res.body(), '2345');
    assert.equal(res.headers['content-range'], 'bytes 2-5/10');
    assert.equal(res.headers['content-length'], '4');
    mock.assertNoPendingInterceptors();
  } finally {
    setGlobalDispatcher(previousDispatcher);
    await mock.close();
    if (previousToken === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
    else process.env.BLOB_READ_WRITE_TOKEN = previousToken;
  }
});

test('rejects invalid ranges without downloading content', async () => {
  for (const range of ['bytes=10-', 'bytes=4-2', 'bytes=-0', 'bytes=-', 'bytes=0-1,4-5', 'garbage']) {
    const { handler, calls } = fixture();
    const res = response();
    await handler({ method: 'GET', url: '/blob/uploads/video.mp4', headers: { range } }, res);
    assert.equal(res.statusCode, 416, range);
    assert.equal(res.headers['content-range'], 'bytes */10');
    assert.equal(calls.length, 1);
  }
});

test('rejects malformed or unsafe paths before storage access', async () => {
  for (const url of ['/blob/%ZZ', '/api/blob-read.mjs', '/blob/uploads/%2e%2e%2fsecret', '/blob/uploads/a%5cb']) {
    const { handler, calls } = fixture();
    const res = response();
    await handler({ method: 'GET', url, headers: {} }, res);
    assert.equal(res.statusCode, 400, url);
    assert.equal(calls.length, 0);
  }
});

test('missing files and storage failures return controlled errors', async () => {
  const previous = console.error;
  console.error = () => {};
  try {
    for (const [name, status] of [['BlobNotFoundError', 404], ['BlobAccessError', 502]]) {
      const handler = createBlobReadHandler({ headBlob: async () => { throw Object.assign(new Error('storage error'), { name }); } });
      const res = response();
      await handler({ method: 'GET', url: '/blob/uploads/video.mp4', headers: {} }, res);
      assert.equal(res.statusCode, status);
      assert.equal(res.headers['cache-control'], 'private, no-store');
    }
  } finally { console.error = previous; }
});
