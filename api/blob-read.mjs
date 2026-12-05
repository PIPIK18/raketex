import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { get, head } from '@vercel/blob';

export function createBlobReadHandler({ getBlob = get, headBlob = head } = {}) {
  return async function handler(request, response) {
    response.setHeader('Cache-Control', 'private, no-store');
    if (!['GET', 'HEAD'].includes(request.method)) {
      response.setHeader('Allow', 'GET, HEAD');
      return response.status(405).end();
    }

    let pathname;
    try {
      const url = new URL(request.url, 'http://localhost');
      pathname = url.searchParams.get('pathname') ?? decodeURIComponent(url.pathname).replace(/^\/blob\//, '');
    } catch {
      return response.status(400).send('Invalid blob pathname.');
    }
    if (!pathname.startsWith('uploads/') || pathname.includes('..') || /[\\\u0000-\u001f?#]/.test(pathname)) {
      return response.status(400).send('Invalid blob pathname.');
    }

    // Keep reads in the same explicitly configured store as Flask uploads.
    const auth = process.env.BLOB_READ_WRITE_TOKEN ? { token: process.env.BLOB_READ_WRITE_TOKEN } : {};
    try {
      const metadata = await headBlob(pathname, auth);
      let start = 0;
      let end = metadata.size - 1;
      const range = request.headers.range;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!match || (!match[1] && !match[2])) {
          response.setHeader('Content-Range', `bytes */${metadata.size}`);
          return response.status(416).end();
        }
        start = match[1] ? Number(match[1]) : Math.max(0, metadata.size - Number(match[2]));
        end = match[1] && match[2] ? Math.min(Number(match[2]), end) : end;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= metadata.size) {
          response.setHeader('Content-Range', `bytes */${metadata.size}`);
          return response.status(416).end();
        }
      }

      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Accept-Ranges', 'bytes');
      response.setHeader('Content-Type', metadata.contentType || 'application/octet-stream');
      if (request.method === 'HEAD') {
        response.setHeader('Cache-Control', 'private, max-age=3600');
        response.setHeader('Content-Length', metadata.size);
        return response.status(200).end();
      }

      const result = await getBlob(metadata.url, {
        access: 'private', ...auth,
        ...(range ? { headers: { Range: `bytes=${start}-${end}` } } : {}),
      });
      if (!result || !result.stream) return response.status(404).send('File not found.');

      // SDK 2.8 reports statusCode 200 even for upstream 206 responses.
      // Its raw headers retain Content-Range and the partial Content-Length.
      const contentRange = result.headers.get('content-range');
      if (contentRange) response.setHeader('Content-Range', contentRange);
      const length = result.headers.get('content-length');
      if (length !== null) response.setHeader('Content-Length', length);
      // Uploads use unique filenames. Reuse successful responses in the browser
      // instead of downloading identical media again on every page visit.
      response.setHeader('Cache-Control', 'private, max-age=3600');
      response.status(contentRange ? 206 : 200);
      await pipeline(Readable.fromWeb(result.stream), response);
    } catch (error) {
      console.error('Private media read failed:', error);
      if (response.headersSent) return response.destroy(error);
      response.setHeader('Cache-Control', 'private, no-store');
      response.removeHeader('Content-Length');
      response.removeHeader('Content-Range');
      return response.status(error?.name === 'BlobNotFoundError' ? 404 : 502).send('Could not load this file.');
    }
  };
}

export default createBlobReadHandler();
