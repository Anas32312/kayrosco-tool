import { isPrivateHost, type PageRenderer } from '@hub/connectors';

/**
 * Chromium through Playwright, for pages that build their content with JavaScript.
 * Only reached through web.playwright, after robots.txt and the domain's rate limit.
 * It does not log in, solve CAPTCHAs or get around blocks: a 401, 402, 403 or 429 is
 * returned as it is and the connector drops the page.
 */
export async function createPlaywrightRenderer(): Promise<PageRenderer & { close(): Promise<void> }> {
  // Loaded only when the browser is enabled, so the worker runs without Playwright installed.
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  return {
    async render(url, { userAgent, timeoutMs }) {
      const context = await browser.newContext({ userAgent, serviceWorkers: 'block' });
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
          if (isPrivateHost(host) || ['image', 'media', 'font'].includes(request.resourceType())) return route.abort();
          return route.continue();
        });
        const response = await page.goto(url, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
        await page.waitForLoadState('networkidle', { timeout: Math.min(timeoutMs, 10_000) }).catch(() => undefined);
        return { status: response?.status() ?? 0, html: await page.content(), finalUrl: page.url() };
      } finally {
        await context.close();
      }
    },
    close: () => browser.close(),
  };
}
