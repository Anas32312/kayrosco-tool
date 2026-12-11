/**
 * By hand: proves with the real headless browser that it cannot reach this machine.
 *   pnpm --filter @hub/worker exec tsx scripts/browser-check.ts
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPlaywrightRenderer } from '../src/browser.js';

let hits = 0;
const internal = createServer((_req, res) => {
  hits++;
  res.end('<html><body>internal secret</body></html>');
});
await new Promise<void>((r) => internal.listen(0, '127.0.0.1', r));
const port = (internal.address() as AddressInfo).port;
const renderer = await createPlaywrightRenderer();
const results: string[] = [];
for (const url of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://[::1]:${port}/`]) {
  try {
    const page = await renderer.render(url, { userAgent: 'CheckBot/1.0 (+https://example.al/bot; bot@example.al)', timeoutMs: 8000 });
    results.push(`${url} -> status ${page.status}, secret visible: ${page.html.includes('internal secret')}`);
  } catch (err) {
    results.push(`${url} -> refused (${String((err as Error).message).split('\n')[0]})`);
  }
}
await renderer.close();
internal.close();
console.log(results.join('\n'));
console.log(hits === 0 ? 'OK: the internal server received nothing' : `FAIL: the internal server received ${hits} request(s)`);
process.exit(hits === 0 ? 0 : 1);
