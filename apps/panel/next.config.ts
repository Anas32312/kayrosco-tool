import type { NextConfig } from 'next';

const dev = process.env.NODE_ENV !== 'production';

/**
 * What a panel page may load. The panel shows text that came from the open web, so this is
 * the second line of defence behind React's escaping: even if markup got through, it could
 * not send data elsewhere, load a script from another site, post a form away or be framed.
 *
 * - script-src keeps 'unsafe-inline' because Next.js starts every page with small inline
 *   scripts; scripts from any other site are still refused. Development adds what hot
 *   reloading needs.
 * - img-src allows any https picture: thumbnails are shown from where they live, never copied.
 * - frame-src: the only embeds are YouTube players.
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  `connect-src 'self'${dev ? ' ws: wss:' : ''}`,
  'frame-src https://www.youtube.com https://www.youtube-nocookie.com',
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const config: NextConfig = {
  // A self-contained server build, for the container image.
  output: 'standalone',
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: csp },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          // The panel is never shown inside another site.
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
          // Only has an effect over HTTPS, where it tells the browser never to fall back to HTTP.
          { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
        ],
      },
    ];
  },
};

export default config;
