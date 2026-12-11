# ADR 0012: M8, security hardening

Status: accepted. Three things: two-factor sign-in, a security review of the whole codebase with its fixes, and e-mail alerts. Nothing here costs money or calls a paid service.

## Two-factor sign-in

- **What.** Time-based codes from an authenticator app (TOTP, RFC 6238: SHA-1, 6 digits, 30 seconds), written by hand on `node:crypto` and checked against the RFC's test vectors. No SMS, no service.
- **Opt-in per user**, under "Account". Not forced by role yet: forcing it for owners and admins is a one-line policy once everyone has set it up.
- **Storage.** The secret is encrypted (AES-256-GCM) with a key derived from `JWT_SECRET`. **Changing `JWT_SECRET` makes every stored secret unreadable**: users then cannot produce an accepted code, and an owner must reset their two-factor (or do it in the database, see the runbook). Recovery codes (10, single use) are stored as SHA-256 hashes only.
- **Checks.** A code is accepted for the current step and one either side (clock drift). A step that was used is never accepted again. Guesses are limited per account (5 in 15 minutes), whatever address they come from.
- **Sign-in.** Password first; if the account has two-factor, the API answers 401 with `twoFactorRequired: true` and the panel asks for the code. A recovery code works in place of a code.
- **Lost phone.** A recovery code, or an owner/admin presses "Reset two-factor" (audited). Switching it off oneself needs the password and a code.

## Security review: what was found and fixed

Two independent read-only reviews of the code, then each finding checked by hand before fixing. A test proves each fix where a test is possible.

| Found | Fix |
| --- | --- |
| The web crawler could be pointed at internal addresses: by a site URL, by a redirect, or by a public name that resolves to a private address (SSRF, DNS rebinding). | One guarded HTTP client (`packages/connectors/src/safe-http.ts`): the address is checked at the moment of connecting, every redirect hop is checked, a name with any private address is refused. The API also refuses such site targets when they are entered. |
| Crawled pages had no size limit while downloading. | Body read with a hard cap and a total time limit. |
| Chromium (JavaScript-only sites) had no such guard, ran without its sandbox, could download files. | All its traffic goes through a small local proxy with the same guard (ports 80/443 only); sandbox on; downloads off. Checked with a real Chromium. |
| Webhook delivery checked the address when saved, not when connecting; an error message repeated the internal address. | Delivery uses the guarded client; the message says "private network" and nothing more. |
| Collected links (`javascript:`, `data:`) were stored and served unchecked. | Only http(s) links are stored; the content API filters again on the way out. |
| Alert texts could ping a whole Slack workspace or disguise links. | `&`, `<`, `>` escaped for Slack. |
| The API believed any `X-Forwarded-For`; the panel passed on whatever the visitor sent. Anyone could write their own address into the audit log and dodge the login throttle. | The API believes the header only from `TRUSTED_PROXIES`. The panel passes on only the address its own reverse proxy wrote (`PANEL_PROXY_HOPS`), never the visitor's own header. |
| Login throttle: guesses sent at the same moment all got through; no limit per address. | An attempt is counted before the password is checked and forgiven if right. New limit of 50 failures per address per 15 minutes. |
| A password change left old sessions signed in. | A password change or two-factor reset ends every earlier session of that user (`users.sessions_valid_from`). |
| API keys were written to the request log. | `X-API-Key` (and the webhook signature header) are redacted. |
| Guessing API keys was not slowed. | 30 requests without a valid key per address per minute, then 429. |
| `/v1` answers were `Cache-Control: public`; a shared cache ignoring `Vary` would mix tenants. | Now `private`. |
| The app's database role could delete users, which blanks the "who" in the append-only audit log. | `DELETE` on `users` revoked from the app role. Users are switched off, not deleted. |
| The API sent no protective headers and named its framework. | `nosniff`, no framing, no referrer, a deny-all content policy; `X-Powered-By` removed. |
| Panel: after sign-in, `next=/\evil.example` led to another site. | The target is parsed as a browser would and must be this site. |
| Panel: another site could sign a visitor in to an account of its choosing (login CSRF). | Sign-in and sign-out require the request to come from the panel's own pages, as JSON. |
| Panel: no content security policy. | Added: scripts, forms, connections only to itself; frames only YouTube; no plugins; never framed. HSTS header for HTTPS. |
| `backup.sh` could write a truncated dump and call it a backup; `restore-test.sh` ignored errors and used predictable file names for the decrypted dump. | The dump is written, verified (`pg_restore --list`) and only then encrypted; restore test counts tables, fails on real errors, works in a private temporary directory. Both verified against the running database, including a truncated file and a wrong passphrase. |
| `deploy.sh` ran `.env` as a shell script. | It reads the values it needs as text; refuses to deploy when a required secret is empty. |
| Worker metrics listened on every interface. | 127.0.0.1 unless `WORKER_METRICS_HOST` says otherwise. |
| Development passwords are fallbacks in `docker-compose.yml`. | API and worker refuse to start in production with them. Object-store image pinned to a version instead of `latest`. |
| CI used actions by movable tag, with a write-capable token. | Actions pinned to exact commits; token read-only. |

Found sound, unchanged: a permission check on every route (deny by default), tenant isolation by row-level security, no SQL built from strings, `/v1` serves published items only, secrets only from the environment, the zero-spend switch on every paid path, React escaping plus link and embed checks in the panel, session cookie flags.

## Known and accepted

- **Locking someone out.** Five wrong passwords for an e-mail from one address lock that pair for 15 minutes. When the panel runs without a reverse proxy (`PANEL_PROXY_HOPS=0`) every visitor looks like one address to the API, so someone who knows an e-mail can keep that account locked, and 50 failures lock sign-in for everyone for up to 15 minutes. Put the panel behind a reverse proxy (needed for HTTPS anyway) and set `PANEL_PROXY_HOPS=1`. Two-factor is what protects an account whose password is guessed.
- **Throttles are per API process** (in memory), except the API-key limits, which are shared through Redis.
- **Script policy allows inline scripts** in the panel: Next.js needs them without per-request nonces. Scripts from other sites are still refused.
- **Thumbnails load from where they live**, so a reviewer's browser contacts those sites (no referrer is sent). Proxying them would mean re-hosting third-party images, which this project does not do.
- **E-mail addresses are unique across tenants**, so an admin creating a user can learn that an address is used elsewhere.
- **Moderation notes go when their item is deleted** (takedown, retention). The audit log keeps the fact.
- **Redis has no password**: it listens only inside the compose network and on 127.0.0.1.
- **Sign-in timing**: a wrong password for an existing account takes one audit write longer than for an unknown address.

## E-mail alerts

A third alert channel kind, `email`, next to Slack and Telegram. Mail goes over plain SMTP through the operator's own mail account (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`); no mail service is bought or signed up for. **Off until `SMTP_HOST` is set**: the panel says so, and a test message answers "not set up".

- The connection must be encrypted: TLS from the start on port 465, otherwise STARTTLS is required. The password is never sent in clear, never stored in the database, never logged.
- A channel holds one address. Subjects are forced onto one line, so alert text cannot add headers or recipients.
- New package `@hub/mail` (uses `nodemailer`, MIT-0 licence, no dependencies), because `@hub/core` must also load in a browser.
- Tests use a fake transport; no message leaves the machine.

## Still open

At the time: single worker process, no semantic search endpoint, Google place-ID refresh, two-factor not mandatory. All four were closed in M9 (ADR 0013). No live provider call has been made yet.
