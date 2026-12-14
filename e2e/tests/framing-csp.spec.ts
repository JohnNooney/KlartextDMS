import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { repoFile } from './support';

/**
 * Browser-level checks for the Guest's frame-ancestors boundary (issue #72).
 * The e2e Environment uses the generated emulator Firebase config: production
 * keeps exact production origins, while this suite requires exactly the local
 * Host origin. Positive and negative framing probes use tiny intercepted
 * parent pages so they exercise CSP without depending on sign-in state; the
 * preview cases use synthetic web.app channel origins rather than deploying
 * real channels.
 */
// The e2e harness renders firebase.emulator.json before starting Hosting;
// read that generated file so isolated worktrees with remapped ports probe the
// same origins the emulator is actually serving.
const firebaseJson = JSON.parse(readFileSync(repoFile('firebase.emulator.json'), 'utf8')) as {
  emulators: { hosting: { port: number } };
};
const hostPort = firebaseJson.emulators.hosting.port;
const hostOrigin = `http://localhost:${hostPort}`;
// firebase-tools exposes only the first Hosting site's port; the second site
// auto-assigns +5 (ADR 0004).
const guestOrigin = `http://localhost:${hostPort + 5}`;

// Synthetic preview-channel origins let Playwright verify the browser's
// frame-ancestors enforcement for the exact shape CI generates, without
// deploying a real preview channel. scripts/deployment-config.test.mjs verifies
// that the workflow's generated CSP has exactly this value shape.
const previewHostOrigin = 'https://klartext-host--pr-72-abc123.web.app';
const previewGuestOrigin = 'https://klartext-guest--pr-72-def456.web.app';
const previewGuestCsp = `frame-ancestors ${previewHostOrigin}`;

async function serveFramingProbe(page: Page, parentOrigin: string): Promise<void> {
  // Fetch the real Guest response outside the browser, then replay it through
  // route interception. This preserves the emulator's actual CSP while avoiding
  // Chromium's orthogonal local-network-access checks for localhost subframes.
  await page.route(`${guestOrigin}/`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response });
  });
  await page.route(`${parentOrigin}/__framing-probe`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `<!doctype html><title>framing probe</title><iframe src="${guestOrigin}/"></iframe>`,
    }),
  );
}

async function servePreviewFramingProbe(page: Page, parentOrigin: string): Promise<void> {
  await page.route(`${previewGuestOrigin}/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      headers: { 'content-security-policy': previewGuestCsp },
      body: '<!doctype html><title>preview Guest probe</title><div>preview Guest loaded</div>',
    }),
  );
  await page.route(`${parentOrigin}/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `<!doctype html><title>preview Host probe</title><iframe src="${previewGuestOrigin}/"></iframe>`,
    }),
  );
}

function childFrameUrl(page: Page): string | undefined {
  return page.frames().find((frame) => frame !== page.mainFrame())?.url();
}

async function expectChildFrameBlocked(page: Page): Promise<void> {
  await expect
    .poll(
      () => {
        const url = childFrameUrl(page);
        return url && url !== 'about:blank' ? url : 'pending';
      },
      { timeout: 10_000 },
    )
    .toMatch(/^chrome-error:/);
}

test.describe('Guest frame-ancestors CSP', () => {
  test('serves exact Host and Guest framing policies', async ({ request }) => {
    const hostResponse = await request.get(`${hostOrigin}/`);
    expect(hostResponse.headers()['content-security-policy']).toBe("frame-ancestors 'none'");

    const guestResponse = await request.get(`${guestOrigin}/`);
    const guestCsp = guestResponse.headers()['content-security-policy'];
    expect(guestCsp).toBe(`frame-ancestors ${hostOrigin}`);
    expect(guestCsp).not.toContain('*.web.app');
    expect(guestCsp).not.toContain('localhost:*');
  });

  test('allows the configured localhost Host origin to frame the Guest', async ({ page }) => {
    await serveFramingProbe(page, hostOrigin);
    await page.goto(`${hostOrigin}/__framing-probe`);

    await expect
      .poll(() => childFrameUrl(page), { timeout: 10_000 })
      .toBe(`${guestOrigin}/`);
  });

  test('rejects framing from an unrelated origin on the same Host port', async ({ page }) => {
    // localhost and 127.0.0.1 are different origins. Serving the probe from the
    // latter makes it an unrelated ancestor even though the port is familiar.
    const unrelatedHostOrigin = `http://127.0.0.1:${hostPort}`;
    await serveFramingProbe(page, unrelatedHostOrigin);
    await page.goto(`${unrelatedHostOrigin}/__framing-probe`);

    await expectChildFrameBlocked(page);
  });

  test('preview-shaped CSP allows only the paired Host preview origin', async ({ page }) => {
    await servePreviewFramingProbe(page, previewHostOrigin);
    await page.goto(`${previewHostOrigin}/`);

    await expect
      .poll(() => childFrameUrl(page), { timeout: 10_000 })
      .toBe(`${previewGuestOrigin}/`);
    await expect(page.frames()[1]!.getByText('preview Guest loaded')).toBeVisible();
  });

  test('preview-shaped CSP rejects an unrelated web.app origin', async ({ page }) => {
    const unrelatedPreviewOrigin = 'https://unrelated--pr-72-abc123.web.app';
    await servePreviewFramingProbe(page, unrelatedPreviewOrigin);
    await page.goto(`${unrelatedPreviewOrigin}/`);

    await expectChildFrameBlocked(page);
  });
});
