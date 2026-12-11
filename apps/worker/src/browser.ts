import { isPrivateHost, type PageRenderer } from '@hub/connectors';
import { startEgressProxy } from './egress-proxy.js';

/**
 * Chromium through Playwright, for pages that build their content with JavaScript.
 * Only reached through web.playwright, after robots.txt and the domain's rate limit.
 * It does not log in, solve CAPTCHAs or get around blocks: a 401, 402, 403 or 429 is
 * returned as it is and the connector drops the page.
 */
export async function createPlaywrightRenderer(): Promise<PageRenderer & { close(): Promise<void> }> {
  // Loaded only when the browser is enabled, so the worker runs without Playwright installed.
  const { chromium } = await import('playwright');
  // Everything the browser fetches (the page, its redirects, its scripts) leaves through a
  // proxy that refuses private and local addresses. "<-loopback>" stops Chromium from
  // going around the proxy for localhost.
  const proxy = await startEgressProxy();
  const browser = await chromium.launch({
    headless: true,
    // Pages are untrusted: keep Chromium's own sandbox on. WEB_BROWSER_NO_SANDBOX=true is
    // for hosts where it cannot start (some containers); prefer fixing the host.
    chromiumSandbox: process.env.WEB_BROWSER_NO_SANDBOX !== 'true',
    proxy: { server: proxy.url, bypass: '<-loopback>' },
  });
  return {
    async render(url, { userAgent, timeoutMs }) {
      const context = await browser.newContext({ userAgent, serviceWorkers: 'block', acceptDownloads: false });
      try {
        const page = await context.newPage();
        await page.route('**/*', (route) => {
          const request = route.request();
          let host: string;
          try {
            host = new URL(request.url()).hostname;
          } catch {
            return route.abort();
          }
          // Pages must not make the browser reach into private networks, and we do not
          // need (or want to download) their media.
          // First line of defence; the proxy is the one that cannot be walked around.
          if (!/^https?:$/.test(new URL(request.url()).protocol) || isPrivateHost(host) || ['image', 'media', 'font'].includes(request.resourceType())) return route.abort();
          return route.continue();
        });
        const response = await page.goto(url, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
        await page.waitForLoadState('networkidle', { timeout: Math.min(timeoutMs, 10_000) }).catch(() => undefined);
        // Cut in the page, so a huge document is never copied into this process whole.
        const html = await page.evaluate<string>('document.documentElement.outerHTML.slice(0, 2000000)');
        return { status: response?.status() ?? 0, html, finalUrl: page.url() };
      } finally {
        await context.close();
      }
    },
    close: async () => {
      await browser.close();
      await proxy.close();
    },
  };
}
