/**
 * A browser walk through the panel, run by hand against a local stack (not in CI):
 *
 *   pnpm --filter @hub/panel e2e
 *
 * Needs the API on :4000, the panel on :3000 (PANEL_URL to change), the seeded owner
 * (SEED_OWNER_EMAIL / SEED_OWNER_PASSWORD in the root .env) and, for the review steps,
 * some items waiting and three proposed places (pnpm --filter @hub/worker demo:content). First run:
 * npx playwright install chromium. Screenshots go to E2E_SHOTS (default: e2e/shots).
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createHmac, randomBytes } from 'node:crypto';

/** The six-digit code an authenticator app would show (RFC 6238), so the test can play the phone. */
function totp(secret, step) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', key).update(counter).digest();
  const offset = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}


const here = dirname(fileURLToPath(import.meta.url));
const env = { ...process.env };
try {
  for (const line of readFileSync(join(here, '../../../.env'), 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (match && env[match[1]] === undefined) env[match[1]] = match[2];
  }
} catch {
  // No .env: the variables must come from the environment.
}
const base = env.PANEL_URL ?? 'http://127.0.0.1:3000';
const shots = env.E2E_SHOTS ?? join(here, 'shots');
mkdirSync(shots, { recursive: true });
if (!env.SEED_OWNER_EMAIL || !env.SEED_OWNER_PASSWORD) throw new Error('SEED_OWNER_EMAIL and SEED_OWNER_PASSWORD are needed');

const results = [];
const problems = [];
async function step(name, fn) {
  try {
    await fn();
    results.push(`ok    ${name}`);
  } catch (err) {
    results.push(`FAIL  ${name}: ${String(err.message).split('\n')[0]}`);
    process.exitCode = 1;
    // What the browser showed when the step failed.
    await page.screenshot({ path: join(shots, `failed-${results.length}.png`) }).catch(() => undefined);
  }
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
page.on('console', (m) => {
  // The demo videos do not exist on YouTube, so their players log errors of their own.
  if (m.type() === 'error' && !/youtube|ytimg|googlevideo|doubleclick|ERR_BLOCKED|Failed to load resource/i.test(m.text() + m.location().url)) problems.push(`console: ${m.text()}`);
});
page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
const shot = (name) => page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
const tag = `e2e${Date.now().toString(36)}`;
const nav = (name) => page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name }).click();

try {
  await step('a page without a session goes to the login page', async () => {
    await page.goto(`${base}/targets`);
    await page.waitForURL('**/login');
  });

  await step('a wrong password is refused with a message', async () => {
    await page.getByLabel('E-mail').fill(env.SEED_OWNER_EMAIL);
    await page.getByLabel('Password').fill('definitely-not-the-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('alert').waitFor();
  });

  await step('sign in; the token is in an httpOnly cookie, not readable by the page', async () => {
    await page.getByLabel('Password').fill(env.SEED_OWNER_PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('heading', { name: 'Dashboard' }).waitFor();
    const cookie = (await page.context().cookies()).find((c) => c.name === 'hub_session');
    if (!cookie?.httpOnly || cookie.sameSite !== 'Strict') throw new Error('session cookie is not httpOnly + SameSite=Strict');
    if ((await page.evaluate(() => document.cookie)).includes('hub_session')) throw new Error('the page can read the session cookie');
  });

  await step('dashboard shows the numbers and zero-spend mode', async () => {
    await page.getByText('Collected today').waitFor();
    await page.getByText('Waiting for review').waitFor();
    await page.getByText('Cost this month').waitFor();
    await page.getByText('Zero-spend mode.').waitFor();
    await shot('1-dashboard');
  });

  await step('sources: a free connector can be switched on, paid ones are locked', async () => {
    await nav('Sources');
    await page.getByRole('heading', { name: 'YouTube Data API' }).waitFor();
    const youtube = page.getByRole('switch', { name: /YouTube Data API/ });
    if ((await youtube.getAttribute('aria-checked')) !== 'true') {
      await youtube.click();
      await page.getByText('YouTube Data API is now on.').waitFor();
    }
    for (const name of [/TikTok via Apify/, /Google Places API/]) {
      if (!(await page.getByRole('switch', { name }).isDisabled())) throw new Error(`${name} can be switched on`);
    }
    await shot('2-sources');
  });

  await step('sources: budget and rate limit are saved', async () => {
    const card = page.getByRole('group', { name: 'YouTube Data API' });
    await card.getByRole('button', { name: 'Limits' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Monthly budget').fill('0');
    await dialog.getByLabel('Rate limit (calls per minute)').fill('30');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await page.getByText('30/min').waitFor();
  });

  await step('targets: add a hashtag target', async () => {
    await nav('Watch targets');
    await page.getByRole('button', { name: 'Add target' }).click();
    await page.getByLabel('Value').fill(`#${tag}`);
    await page.getByRole('dialog').getByRole('button', { name: 'Add target' }).click();
    await page.getByRole('cell', { name: `#${tag}` }).first().waitFor();
  });

  await step('targets: import a CSV, with a bad row reported by line', async () => {
    await page.getByRole('button', { name: 'Import CSV' }).click();
    await page.getByLabel('CSV text').fill(`kind,source,value\nkeyword,youtube,${tag} travel\nhashtag,youtube,two words\nhashtag,youtube,${tag}`);
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await page.getByText('1 added').waitFor();
    await page.getByText('Line 3:').waitFor();
    await shot('3-targets-import');
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).last().click();
    await page.getByRole('cell', { name: `${tag} travel` }).first().waitFor();
  });

  await step('targets: pause, then Run now queues a job', async () => {
    const row = page.getByRole('row', { name: new RegExp(`#${tag}`) });
    await row.getByRole('switch').click();
    await row.getByText('paused').waitFor();
    await row.getByRole('switch').click();
    await row.getByText('due now').waitFor();
    await row.getByRole('button', { name: 'Run now' }).click();
    await page.getByText(/Queued #.* to run now/).waitFor();
    await shot('4-targets');
  });

  await step('targets: delete the test targets again', async () => {
    page.on('dialog', (d) => void d.accept());
    for (const name of [`#${tag}`, `${tag} travel`]) {
      await page.getByRole('row', { name: new RegExp(name) }).getByRole('button', { name: 'Delete' }).click();
      await page.getByText(`Deleted ${name}.`).waitFor();
    }
  });

  await step('review: the card shows preview, category, summary and place', async () => {
    await nav('Review queue');
    await page.getByRole('list', { name: 'Items' }).waitFor();
    await page.getByText('Summary', { exact: true }).waitFor();
    await page.getByText('Place', { exact: true }).waitFor();
    await page.getByRole('button', { name: /Approve/ }).waitFor();
    await shot('5-review');
  });

  let waiting = 0;
  const countWaiting = async () => Number((await page.getByRole('tab', { name: /Waiting/ }).innerText()).replace(/\D/g, ''));

  await step('review: J and K move between items; ? shows the shortcuts', async () => {
    waiting = await countWaiting();
    if (waiting < 3) throw new Error(`needs at least 3 items waiting, found ${waiting}`);
    const title = () => page.locator('h2').first().innerText();
    const first = await title();
    await page.keyboard.press('j');
    await page.waitForFunction((t) => document.querySelector('h2')?.textContent !== t, first);
    await page.keyboard.press('k');
    await page.waitForFunction((t) => document.querySelector('h2')?.textContent === t, first);
    await page.keyboard.press('?');
    await page.getByText('Approve and publish').waitFor();
    await page.keyboard.press('?');
  });

  await step('review: E edits the summary; typing does not trigger shortcuts', async () => {
    await page.keyboard.press('e');
    const field = page.getByLabel('Summary · English');
    await field.fill('A reviewer wrote this: area jam (all shortcut letters).');
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    // On a second run the text is already there: wait for the dialog itself to go.
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.getByText('A reviewer wrote this: area jam (all shortcut letters).').waitFor();
    await page.getByText('Edited by a moderator').waitFor();
    if ((await countWaiting()) !== waiting) throw new Error('typing in the dialog changed the queue');
  });

  await step('review: P changes the place', async () => {
    await page.keyboard.press('p');
    await page.getByRole('dialog').getByLabel('Place').selectOption({ label: 'Berat' });
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.getByText('set by a moderator').waitFor();
    await shot('6-review-edited');
  });

  await step('review: A approves and the item leaves the queue', async () => {
    await page.keyboard.press('a');
    await page.getByText(/^Published: /).waitFor();
    await page.waitForFunction((n) => Number(document.querySelector('[role=tab][aria-selected=true]')?.textContent?.replace(/\D/g, '')) === n, waiting - 1);
  });

  await step('review: R rejects the next one', async () => {
    await page.keyboard.press('r');
    await page.getByText(/^Rejected: /).waitFor();
    await page.waitForFunction((n) => Number(document.querySelector('[role=tab][aria-selected=true]')?.textContent?.replace(/\D/g, '')) === n, waiting - 2);
  });

  await step('review: M offers merge candidates', async () => {
    await page.keyboard.press('m');
    await page.getByText('This item is rejected and its link is added').waitFor();
    await shot('7-review-merge');
    await page.keyboard.press('Escape');
  });

  await step('review: the published tab holds the approved item, and it can be unpublished', async () => {
    await page.getByRole('tab', { name: /Published/ }).click();
    await page.getByRole('button', { name: 'Unpublish' }).waitFor();
    await page.getByText('A reviewer wrote this').waitFor();
  });

  const placeName = `E2E Place ${tag}`;

  await step('library: lists published items with filters and paging text', async () => {
    await nav('Library');
    await page.getByRole('heading', { name: 'Content library' }).waitFor();
    await page.getByRole('table').waitFor();
    await page.getByText(/^1–\d+ of \d+$/).waitFor();
    await page.getByLabel('State').selectOption('rejected');
    await page.getByRole('cell', { name: 'rejected' }).first().waitFor();
    await shot('8-library');
  });

  await step('places: add a place, then edit it', async () => {
    await nav('Places');
    await page.getByRole('button', { name: 'Add place' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Short name').fill(`e2e-${tag}`);
    await dialog.getByLabel('Name in Albanian').fill(placeName);
    await dialog.getByLabel('Type').fill('beach');
    await dialog.getByLabel('Latitude (optional)').fill('40.1');
    await dialog.getByRole('button', { name: 'Add place' }).click();
    await dialog.getByText('Give both latitude and longitude').waitFor();
    await dialog.getByLabel('Longitude (optional)').fill('19.7');
    await dialog.getByRole('button', { name: 'Add place' }).click();
    const card = page.getByRole('group', { name: placeName });
    await card.waitFor();
    await card.getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('dialog').getByLabel('Other spellings and hashtags').fill(`#${tag}beach`);
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await card.getByText(`Also: ${tag}beach`).waitFor();
    await shot('9-places');
  });

  await step('places: a proposed place is accepted, another is merged into a place, a third is rejected', async () => {
    await nav('Places');
    const proposed = page.getByRole('region', { name: 'Proposed places' });
    await proposed.getByText('Demo Tower').waitFor();
    // Accept as a new place.
    await proposed.getByRole('button', { name: 'Decide on Demo Tower' }).click();
    let dialog = page.getByRole('dialog');
    await dialog.getByRole('link', { name: 'https://blog.example.al/demo-place-1' }).waitFor();
    await dialog.getByLabel('Short name').fill(`e2e-p-${tag}`);
    await dialog.getByLabel('Name in Albanian').fill(`Demo Tower ${tag}`);
    await dialog.getByRole('button', { name: 'Add as a new place' }).click();
    await page.getByText(`Demo Tower ${tag} is now a place.`).waitFor();
    await page.getByRole('group', { name: `Demo Tower ${tag}` }).waitFor();
    // Merge into the place added a moment ago.
    await proposed.getByRole('button', { name: 'Decide on Demo Old Bridge' }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('Existing place').selectOption({ label: placeName });
    await dialog.getByRole('button', { name: 'Same place' }).click();
    await page.getByText(`Demo Old Bridge is now another name for ${placeName}.`).waitFor();
    await page.getByRole('group', { name: placeName }).getByText('demo old bridge').waitFor();
    await shot('9b-proposed-places');
    // Reject the last one (the confirmation is accepted by the handler set earlier).
    await proposed.getByRole('button', { name: 'Reject Demo Souvenir Shop' }).click();
    await proposed.getByText('Demo Souvenir Shop').waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Re-check links' }).click();
    await page.getByText(/Checked \d+ waiting items?\./).waitFor();
    await page.getByRole('group', { name: `Demo Tower ${tag}` }).getByRole('button', { name: 'Hide' }).click();
    await page.getByRole('group', { name: `Demo Tower ${tag}` }).getByText('hidden').waitFor();
  });

  await step('takedowns: record a request for the place, see the deadline, reject it', async () => {
    await nav('Takedowns');
    await page.getByRole('button', { name: 'Record request' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Who asked').fill(`Requester ${tag}`);
    await dialog.getByLabel('What to remove').selectOption('place');
    await dialog.getByLabel('Place', { exact: true }).selectOption({ label: placeName });
    await dialog.getByRole('button', { name: 'Record request' }).click();
    const card = page.getByRole('group', { name: `Request from Requester ${tag}` });
    await card.getByText(/7[12] h left/).waitFor();
    await shot('10-takedowns');
    await card.getByRole('button', { name: 'Reject' }).click();
    await page.getByText('Request rejected.').waitFor();
    await card.getByText('rejected', { exact: true }).waitFor();
  });

  await step('places: hide the test place', async () => {
    await nav('Places');
    const card = page.getByRole('group', { name: placeName });
    await card.getByRole('button', { name: 'Hide' }).click();
    await card.getByText('hidden').waitFor();
  });

  await step('integrations: an API key is shown once, then revoked and deleted', async () => {
    await nav('Integrations');
    const keys = page.locator('section', { has: page.getByRole('heading', { name: 'API keys' }) });
    await keys.getByLabel('Name').fill(`key-${tag}`);
    await keys.getByRole('button', { name: 'Create key' }).click();
    await keys.getByText(/^hub_live_[A-Za-z0-9_-]{40,}$/).waitFor();
    await keys.getByRole('button', { name: 'I have saved it' }).click();
    if (await keys.getByText(/^hub_live_[A-Za-z0-9_-]{40,}$/).count()) throw new Error('the key is still on screen');
    const row = keys.locator('div', { hasText: `key-${tag}` }).last();
    await row.getByRole('button', { name: 'Revoke' }).click();
    await row.getByText('revoked').waitFor();
    await row.getByRole('button', { name: 'Delete' }).click();
    await keys.getByText(`key-${tag}`).waitFor({ state: 'detached' });
  });

  await step('integrations: a webhook to a private address is refused; a public one gets a secret', async () => {
    const hooks = page.locator('section', { has: page.getByRole('heading', { name: 'Webhooks' }) });
    await hooks.getByLabel('Address').fill('https://10.0.0.1/hook');
    await hooks.getByRole('button', { name: 'Add webhook' }).click();
    await hooks.getByText(/private network/).waitFor();
    await hooks.getByLabel('Address').fill(`https://example.com/hook-${tag}`);
    await hooks.getByRole('button', { name: 'Add webhook' }).click();
    await hooks.getByText(/^whsec_/).waitFor();
    await hooks.getByRole('button', { name: 'I have saved it' }).click();
    await shot('11-integrations');
    const row = hooks.locator('div.space-y-2', { hasText: `hook-${tag}` }).last();
    await row.getByRole('button', { name: 'Delete' }).click();
    await hooks.getByText(`https://example.com/hook-${tag}`).waitFor({ state: 'detached' });
  });

  await step('integrations: a Slack channel is stored masked; a non-Slack address is refused', async () => {
    const channels = page.locator('section', { has: page.getByRole('heading', { name: 'Alert channels' }) });
    await channels.getByLabel('Name').fill(`chan-${tag}`);
    await channels.getByLabel('Incoming webhook address').fill('https://example.com/not-slack');
    await channels.getByRole('button', { name: 'Add channel' }).click();
    await channels.getByText(/hooks\.slack\.com/).first().waitFor();
    await channels.getByLabel('Name').fill(`chan-${tag}`);
    await channels.getByLabel('Incoming webhook address').fill(`https://hooks.slack.com/services/T000/B000/secret${tag}`);
    await channels.getByRole('button', { name: 'Add channel' }).click();
    const row = channels.locator('div', { hasText: `chan-${tag}` }).last();
    await row.waitFor();
    if (await channels.getByText(`secret${tag}`).count()) throw new Error('the Slack address is shown in full');
    // "Send test" is not pressed: it would call Slack.
    await row.getByRole('button', { name: 'Delete' }).click();
    await channels.getByText(`chan-${tag}`).waitFor({ state: 'detached' });
  });

  await step('team and audit: users are listed and the audit log has what was just done', async () => {
    await nav('Team & audit');
    await page.getByRole('heading', { name: 'Users and roles' }).waitFor();
    await page.getByText(env.SEED_OWNER_EMAIL).waitFor();
    await page.getByRole('cell', { name: 'place.create' }).first().waitFor();
    await page.getByRole('cell', { name: 'api_key.delete' }).first().waitFor();
    await shot('12-admin');
  });

  // Two-factor sign-in, on a throw-away user so the owner's own sign-in is never at risk.
  const tempEmail = `e2e-${tag}@example.com`;
  const tempPassword = `pw-${tag}-${randomBytes(9).toString('base64url')}`;
  const second = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const other = await second.newPage();
  other.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
  let totpSecret = '';
  let recovery = [];
  let usedStep = 0;

  await step('team: add a user (the audit log is on the same page)', async () => {
    const usersSection = page.locator('section', { has: page.getByRole('heading', { name: 'Users and roles' }) });
    await usersSection.locator('input[name="email"]').fill(tempEmail);
    await usersSection.locator('input[name="name"]').fill(`E2E ${tag}`);
    await usersSection.locator('select[name="role"]').selectOption('viewer');
    await usersSection.locator('input[name="password"]').fill(tempPassword);
    await usersSection.getByRole('button', { name: 'Add user' }).click();
    await usersSection.getByText(tempEmail).waitFor();
  });

  await step('team: the sign-in security rule is shown; requiring two-factor without having it yourself is refused', async () => {
    const security = page.locator('section', { has: page.getByRole('heading', { name: 'Sign-in security' }) });
    await security.getByText(/active users have two-factor sign-in on/).waitFor();
    await security.locator('select[name="rule"]').selectOption('everyone');
    await security.getByRole('button', { name: 'Save rule' }).click();
    await security.getByText(/your own account first/).waitFor();
  });

  await step('two-factor: set up with the password, scan/enter the key, switch on, get recovery codes once', async () => {
    await other.goto(`${base}/login`);
    await other.getByLabel('E-mail').fill(tempEmail);
    await other.getByLabel('Password').fill(tempPassword);
    await other.getByRole('button', { name: 'Sign in' }).click();
    await other.getByRole('heading', { name: 'Dashboard' }).waitFor();
    await other.getByRole('link', { name: new RegExp(`E2E ${tag}`) }).click();
    await other.getByRole('heading', { name: 'Two-factor sign-in' }).waitFor();
    await other.getByLabel('Your password').fill(tempPassword);
    await other.getByRole('button', { name: 'Set up two-factor' }).click();
    await other.getByAltText('QR code for your authenticator app').waitFor();
    totpSecret = (await other.locator('code').first().textContent()).replace(/\s/g, '');
    if (!/^[A-Z2-7]{32}$/.test(totpSecret)) throw new Error('no key shown');
    await other.getByLabel(/Enter the six-digit code/).fill('000000');
    await other.getByRole('button', { name: 'Switch on' }).click();
    await other.getByText(/That code is not right/).waitFor();
    usedStep = Math.floor(Date.now() / 30_000);
    await other.getByLabel(/Enter the six-digit code/).fill(totp(totpSecret, usedStep));
    await other.getByRole('button', { name: 'Switch on' }).click();
    const list = other.getByRole('list', { name: 'Recovery codes' });
    await list.waitFor();
    recovery = await list.getByRole('listitem').allTextContents();
    if (recovery.length !== 10) throw new Error(`expected 10 recovery codes, saw ${recovery.length}`);
    await other.screenshot({ path: join(shots, '13-two-factor.png'), fullPage: true });
    await other.getByRole('button', { name: 'I have saved them' }).click();
    await other.getByText('10 recovery codes left.').waitFor();
    if (await other.getByText(recovery[0]).count()) throw new Error('recovery codes still on screen');
  });

  await step('two-factor: sign-in asks for the code; a wrong one is refused, the app code works', async () => {
    await other.getByRole('button', { name: 'Sign out' }).click();
    await other.waitForURL('**/login');
    await other.getByLabel('E-mail').fill(tempEmail);
    await other.getByLabel('Password').fill(tempPassword);
    await other.getByRole('button', { name: 'Sign in' }).click();
    const code = other.getByLabel(/Code from your authenticator app/);
    await code.waitFor();
    await code.fill('000000');
    await other.getByRole('button', { name: 'Sign in' }).click();
    await other.getByText('That code is not right').waitFor();
    // A code is accepted once, so wait for the next 30-second step.
    while (Math.floor(Date.now() / 30_000) <= usedStep) await new Promise((r) => setTimeout(r, 500));
    await code.fill(totp(totpSecret, Math.floor(Date.now() / 30_000)));
    await other.getByRole('button', { name: 'Sign in' }).click();
    await other.getByRole('heading', { name: 'Dashboard' }).waitFor();
  });

  await step('two-factor: a recovery code signs in once; the owner sees who has it on', async () => {
    await other.getByRole('button', { name: 'Sign out' }).click();
    await other.waitForURL('**/login');
    await other.getByLabel('E-mail').fill(tempEmail);
    await other.getByLabel('Password').fill(tempPassword);
    await other.getByRole('button', { name: 'Sign in' }).click();
    await other.getByLabel(/Code from your authenticator app/).fill(recovery[0]);
    await other.getByRole('button', { name: 'Sign in' }).click();
    await other.getByRole('heading', { name: 'Dashboard' }).waitFor();
    await other.goto(`${base}/account`);
    await other.getByText('9 recovery codes left.').waitFor();
    await page.reload();
    const row = page.locator('div', { hasText: tempEmail }).last();
    await row.getByText('two-factor on').waitFor();
  });

  await step('two-factor: the owner resets it for a lost phone; the user is then switched off', async () => {
    const row = page.locator('div', { hasText: tempEmail }).last();
    await row.getByRole('button', { name: 'Reset two-factor' }).click();
    await row.getByText('no two-factor').waitFor();
    // A reset ends the user's sessions: they sign in again, now with the password alone.
    await other.goto(`${base}/account`);
    await other.waitForURL('**/login**');
    await other.getByLabel('E-mail').fill(tempEmail);
    await other.getByLabel('Password').fill(tempPassword);
    await other.getByRole('button', { name: 'Sign in' }).click();
    await other.waitForURL((url) => !url.pathname.startsWith('/login'));
    await other.goto(`${base}/account`);
    await other.getByRole('button', { name: 'Set up two-factor' }).waitFor();
    await row.getByRole('button', { name: 'Disable' }).click();
    await row.getByText('disabled').waitFor();
    // A disabled user's session ends at once.
    await other.goto(`${base}/`);
    await other.waitForURL('**/login**');
    await second.close();
  });

  await step('sign out ends the session', async () => {
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL('**/login');
    await page.goto(`${base}/`);
    await page.waitForURL('**/login');
  });
} finally {
  await browser.close();
}

console.log(results.join('\n'));
console.log(problems.length ? `\nBrowser problems:\n${problems.join('\n')}` : '\nNo console errors from the panel.');
if (problems.length) process.exitCode = 1;
