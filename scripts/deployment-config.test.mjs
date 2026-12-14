import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildEmulatorConfig,
  buildPreviewConfig,
  guestFrameAncestors,
  normalizeHttpOrigin,
  runCli as renderFirebaseConfig,
} from './generate-firebase-config.mjs';
import {
  parseExpirySeconds,
  preparePreviewChannels,
  validateChannelId,
} from './prepare-preview-channels.mjs';

const firebaseJson = () =>
  JSON.parse(readFileSync(new URL('../firebase.json', import.meta.url), 'utf8'));

const HOST_PREVIEW_URL = 'https://klartext-host--pr-72-abc123.web.app';
const GUEST_PREVIEW_URL = 'https://klartext-guest--pr-72-def456.web.app';

test('committed production Guest CSP names only the production Host origins', () => {
  assert.equal(
    guestFrameAncestors(firebaseJson()),
    'frame-ancestors https://klartext.nooney.dev https://klartext-host.web.app https://klartext-host.firebaseapp.com',
  );
  assert.doesNotMatch(guestFrameAncestors(firebaseJson()), /\*\.web\.app|localhost/);
  for (const site of firebaseJson().hosting) {
    assert.equal(site.headers[0].regex, '^.*');
    assert.equal(site.headers[0].source, undefined);
  }
});

test('emulator config allows exactly the configured localhost Host origin', () => {
  const rendered = buildEmulatorConfig(firebaseJson());
  assert.equal(guestFrameAncestors(rendered), 'frame-ancestors http://localhost:5050');
  assert.equal(rendered.emulators.hosting.port, 5050);
  assert.equal(rendered.hosting[0].headers[0].headers[0].value, "frame-ancestors 'none'");
  assert.doesNotMatch(guestFrameAncestors(rendered), /nooney\.dev|web\.app|localhost:\*/);
});

test('preview config allows exactly the paired Host preview origin', () => {
  const rendered = buildPreviewConfig(firebaseJson(), `${HOST_PREVIEW_URL}/some/path?x=1`);
  assert.equal(guestFrameAncestors(rendered), `frame-ancestors ${HOST_PREVIEW_URL}`);
  assert.doesNotMatch(
    guestFrameAncestors(rendered),
    /\*\.web\.app|localhost|nooney\.dev|klartext-host\.web\.app|klartext-host\.firebaseapp\.com/,
  );
});

test('preview config rejects origins outside the Host site preview namespace', () => {
  for (const origin of [
    'http://klartext-host--pr-72-abc123.web.app',
    'https://klartext-host.web.app',
    'https://klartext-guest--pr-72-abc123.web.app',
    'https://klartext-host--pr-72-abc123.evil.web.app',
    'https://evil.example.com',
  ]) {
    assert.throws(() => buildPreviewConfig(firebaseJson(), origin), /Host preview origin/);
  }
  assert.throws(
    () => buildPreviewConfig(firebaseJson(), 'https://klartext-host--pr-73-abc123.web.app', 'klartext-host', 'pr-72'),
    /not the pr-72 channel/,
  );
  assert.throws(
    () => buildPreviewConfig(firebaseJson(), HOST_PREVIEW_URL, 'klartext-host', 'pr/72'),
    /channel id/,
  );
});

test('origin normalization reduces URLs to scheme/host/port', () => {
  assert.equal(normalizeHttpOrigin('https://example.com:443/a?q=1#x'), 'https://example.com');
  assert.equal(normalizeHttpOrigin('http://localhost:5050/index.html'), 'http://localhost:5050');
  assert.throws(() => normalizeHttpOrigin('file:///tmp/firebase.json'), /http or https/);
});

test('renderer CLI writes the selected environment config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'klartext-firebase-config-'));
  try {
    const output = join(dir, 'firebase.preview.json');
    assert.equal(
      renderFirebaseConfig(
        ['preview', '--host-origin', HOST_PREVIEW_URL, '--output', output],
        process.cwd(),
      ),
      0,
    );
    const rendered = JSON.parse(readFileSync(output, 'utf8'));
    assert.equal(guestFrameAncestors(rendered), `frame-ancestors ${HOST_PREVIEW_URL}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expiry parser accepts firebase-tools durations and enforces the channel maximum', () => {
  assert.equal(parseExpirySeconds('12h'), 12 * 60 * 60);
  assert.equal(parseExpirySeconds('7d'), 7 * 24 * 60 * 60);
  assert.equal(parseExpirySeconds('30d'), 30 * 24 * 60 * 60);
  assert.throws(() => parseExpirySeconds('31d'), /30d/);
  assert.throws(() => parseExpirySeconds('1w'), /duration/);
});

test('channel ids are constrained before use in Hosting API paths', () => {
  assert.equal(validateChannelId('pr-72'), 'pr-72');
  for (const invalid of ['', 'PR-72', 'pr_72', 'pr/72', '-pr-72']) {
    assert.throws(() => validateChannelId(invalid), /channel id/);
  }
});

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

test('preparePreviewChannels creates missing paired channels and returns exact origins', async () => {
  const calls = [];
  const result = await preparePreviewChannels({
    projectId: 'klartext-b836c',
    hostSite: 'klartext-host',
    guestSite: 'klartext-guest',
    channelId: 'pr-72',
    expires: '7d',
    accessToken: 'test-token',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const site = url.includes('/sites/klartext-host/') ? 'klartext-host' : 'klartext-guest';
      if (options.method === 'GET') return jsonResponse(404, { error: { message: 'not found' } });
      return jsonResponse(200, {
        url: site === 'klartext-host' ? HOST_PREVIEW_URL : GUEST_PREVIEW_URL,
      });
    },
  });

  assert.deepEqual(result, {
    hostUrl: HOST_PREVIEW_URL,
    hostOrigin: HOST_PREVIEW_URL,
    guestUrl: GUEST_PREVIEW_URL,
    guestOrigin: GUEST_PREVIEW_URL,
  });
  const posts = calls.filter((call) => call.options.method === 'POST');
  assert.equal(posts.length, 2);
  for (const post of posts) {
    assert.match(post.url, /channelId=pr-72/);
    assert.deepEqual(JSON.parse(post.options.body), { ttl: `${7 * 24 * 60 * 60}s` });
    assert.equal(post.options.headers.authorization, 'Bearer test-token');
  }
});

test('preparePreviewChannels reuses existing channels without posting', async () => {
  let posts = 0;
  const result = await preparePreviewChannels({
    projectId: 'klartext-b836c',
    hostSite: 'klartext-host',
    guestSite: 'klartext-guest',
    channelId: 'pr-72',
    accessToken: 'test-token',
    fetchImpl: async (url, options) => {
      if (options.method === 'POST') posts += 1;
      const host = url.includes('/sites/klartext-host/');
      return jsonResponse(200, { url: host ? HOST_PREVIEW_URL : GUEST_PREVIEW_URL });
    },
  });
  assert.equal(posts, 0);
  assert.equal(result.hostOrigin, HOST_PREVIEW_URL);
  assert.equal(result.guestOrigin, GUEST_PREVIEW_URL);
});

test('preparePreviewChannels rejects a URL outside the requested site namespace', async () => {
  await assert.rejects(
    preparePreviewChannels({
      projectId: 'klartext-b836c',
      hostSite: 'klartext-host',
      guestSite: 'klartext-guest',
      channelId: 'pr-72',
      accessToken: 'test-token',
      fetchImpl: async () => jsonResponse(200, { url: 'https://attacker--pr-72-abc123.web.app' }),
    }),
    /preview channel/,
  );
});

test('preview workflow creates both channels, renders the CSP, then deploys Guest first', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/firebase-hosting-pull-request.yml', import.meta.url),
    'utf8',
  );
  const ensure = workflow.indexOf('Ensure paired preview channels exist');
  const render = workflow.indexOf('Generate the exact Guest preview CSP');
  const guestDeploy = workflow.indexOf('Deploy the Guest preview channel');
  const hostDeploy = workflow.indexOf('Deploy the Host preview channel');
  assert.ok(ensure !== -1 && render !== -1 && guestDeploy !== -1 && hostDeploy !== -1);
  assert.ok(ensure < render, 'channels must exist before their exact URLs are rendered');
  assert.ok(render < guestDeploy, 'the exact CSP must be in firebase.json before Guest deploy');
  assert.ok(guestDeploy < hostDeploy, 'Guest must still deploy before the Host consumes its URL');
  assert.match(workflow, /--channel pr-\$\{\{ github\.event\.pull_request\.number \}\} --output firebase\.json/);
});

test('emulator-facing package scripts use the generated emulator Firebase config', () => {
  const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const script of ['emulators', 'emulators:dev', 'seed', 'test:integration', 'e2e', 'screenshots']) {
    assert.match(packageJson.scripts[script], /firebase --config firebase\.emulator\.json/);
  }
});
