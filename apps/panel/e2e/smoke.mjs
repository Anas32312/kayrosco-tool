/**
 * A browser walk through the panel, run by hand against a local stack (not in CI):
 *
 *   pnpm --filter @hub/panel e2e
 *
 * Needs the API on :4000, the panel on :3000 (PANEL_URL to change), the seeded owner
 * (SEED_OWNER_EMAIL / SEED_OWNER_PASSWORD in the root .env) and, for the review steps,
 * some items waiting (pnpm --filter @hub/worker demo:content). First run:
 * npx playwright install chromium. Screenshots go to E2E_SHOTS (default: e2e/shots).
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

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
    await page.getByText('A reviewer wrote this: area jam (all shortcut letters).').waitFor();
    await page.getByText('Edited by a moderator').waitFor();
    if ((await countWaiting()) !== waiting) throw new Error('typing in the dialog changed the queue');
  });

  await step('review: P changes the place', async () => {
    await page.keyboard.press('p');
    await page.getByRole('dialog').getByLabel('Place').selectOption({ label: 'Berat' });
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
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
