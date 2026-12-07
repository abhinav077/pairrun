// Serves the shop's pictures (src/lib/images.ts) at the speed of a 40 Mbit/s
// link, so a big image costs time even on localhost, as it would for a real
// visitor.

import { findImage } from '@/lib/images';
import { throttledStream } from '@/lib/throttle';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const { path } = await params;
  const png = findImage(path.join('/'));
  if (!png) return new Response('Not found', { status: 404 });

  // No Content-Length: Next.js removes it from route responses and sends them
  // in chunks. The browser still knows the size once the picture has arrived
  // (encodedBodySize in the Resource Timing API).
  return new Response(throttledStream(png), {
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}
