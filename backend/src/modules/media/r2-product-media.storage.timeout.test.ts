import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createR2ProductMediaStorage } from './r2-product-media.storage';

/** The real S3 client against a server that takes the request and never answers. */
describe('R2 that does not answer (U5-4)', () => {
  let server: Server | undefined;
  const sockets = new Set<Socket>();

  afterEach(async () => {
    vi.useRealTimers();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  });

  it('ends the upload with a clear error', async () => {
    let requests = 0;
    server = createServer(() => {
      requests += 1;
    });
    server.on('connection', (socket) => sockets.add(socket));
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const storage = createR2ProductMediaStorage({
      accountId: 'acct',
      accessKeyId: 'key',
      secretAccessKey: 'secret',
      bucketName: 'bucket',
      publicBaseUrl: 'https://cdn.example.test',
      clientId: 'client',
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    });

    const realTimeout = setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let outcome: unknown;
    void storage
      .saveProductImage({ productId: 'p', imageId: 'i', mime: 'image/png', content: Buffer.from('png') })
      .then(
        () => (outcome = 'saved'),
        (error: unknown) => (outcome = error)
      );
    // Real time for the network, one second of clock time per step for the timeouts.
    for (let second = 0; outcome === undefined && second < 120; second += 1) {
      await new Promise((resolve) => realTimeout(resolve, 20));
      await vi.advanceTimersByTimeAsync(1000);
    }

    expect(requests).toBeGreaterThan(0);
    expect(outcome).toMatchObject({ statusCode: 422, message: expect.stringContaining('TimeoutError') });
  }, 15_000);
});
