/**
 * Renders environment-specific Firebase Hosting configuration (issue #72).
 *
 * The committed firebase.json is the production configuration: its Guest
 * frame-ancestors policy names only the production Host origins. Firebase has
 * no per-channel templating, so CI renders a one-off preview config after the
 * paired preview channel URLs are known, while local emulator commands render
 * a config naming the exact local Host origin. No generated variant carries
 * the former broad https://*.web.app or localhost port wildcard sources.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export class FirebaseConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FirebaseConfigError';
  }
}

function fail(message) {
  throw new FirebaseConfigError(message);
}

/** Parses an http(s) URL and returns only its scheme/host/port origin. */
export function normalizeHttpOrigin(input, what = 'origin') {
  if (typeof input !== 'string' || !input.trim()) fail(`${what} is required`);
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    fail(`${what} is not a valid URL: ${input}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    fail(`${what} must use http or https: ${input}`);
  }
  if (url.username || url.password) fail(`${what} must not contain credentials`);
  return url.origin;
}

/** Validates an exact Firebase Hosting preview-channel origin for one site. */
export function normalizePreviewSiteOrigin(input, siteId, what = 'preview channel origin') {
  const origin = normalizeHttpOrigin(input, what);
  const url = new URL(origin);
  if (url.protocol !== 'https:') fail(`${what} must use https: ${origin}`);
  const labels = url.hostname.split('.');
  if (labels.length !== 3 || labels[1] !== 'web' || labels[2] !== 'app' || !labels[0].startsWith(`${siteId}--`)) {
    fail(`${what} must be a ${siteId} preview channel on web.app: ${origin}`);
  }
  return origin;
}

/** Validates both the site and channel id embedded in a Firebase preview hostname. */
export function normalizePreviewChannelOrigin(input, siteId, channelId, what = 'preview channel origin') {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(channelId ?? '')) {
    fail(`invalid Firebase Hosting channel id: ${channelId}`);
  }
  const origin = normalizePreviewSiteOrigin(input, siteId, what);
  const firstLabel = new URL(origin).hostname.split('.')[0];
  if (!firstLabel.startsWith(`${siteId}--${channelId}-`)) {
    fail(`${what} is not the ${channelId} channel of ${siteId}: ${origin}`);
  }
  return origin;
}

function guestCspHeader(config) {
  const guest = config?.hosting?.find((site) => site?.target === 'guest');
  if (!guest) fail('firebase config has no hosting target named "guest"');
  for (const rule of guest.headers ?? []) {
    const header = rule?.headers?.find(
      (candidate) => candidate?.key?.toLowerCase() === 'content-security-policy',
    );
    if (header) return header;
  }
  fail('guest hosting target has no Content-Security-Policy header');
}

/** The Guest frame-ancestors value in a firebase.json-shaped object. */
export function guestFrameAncestors(config) {
  return guestCspHeader(config).value;
}

/** Returns a deep copy of config with the Guest CSP replaced by frameAncestors. */
export function withGuestFrameAncestors(config, frameAncestors) {
  if (!/^frame-ancestors(?: [\x21-\x7e]+)+$/.test(frameAncestors)) {
    fail(`invalid frame-ancestors directive: ${frameAncestors}`);
  }
  if (frameAncestors.includes('*.web.app') || frameAncestors.includes('localhost:*')) {
    fail(`frame-ancestors must not contain broad wildcard sources: ${frameAncestors}`);
  }
  const copy = structuredClone(config);
  guestCspHeader(copy).value = frameAncestors;
  return copy;
}

/** Emulator/e2e config: the Host is the first Hosting emulator site. */
export function buildEmulatorConfig(config) {
  const port = config?.emulators?.hosting?.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail('firebase config has no valid emulators.hosting.port');
  }
  return withGuestFrameAncestors(config, `frame-ancestors http://localhost:${port}`);
}

/** Preview config: exactly the pre-created paired Host preview channel origin. */
export function buildPreviewConfig(config, hostOrigin, hostSite = 'klartext-host', channelId = undefined) {
  const origin = channelId
    ? normalizePreviewChannelOrigin(hostOrigin, hostSite, channelId, 'Host preview origin')
    : normalizePreviewSiteOrigin(hostOrigin, hostSite, 'Host preview origin');
  return withGuestFrameAncestors(config, `frame-ancestors ${origin}`);
}

function usage() {
  return [
    'Usage:',
    '  node scripts/generate-firebase-config.mjs emulator [--config firebase.json] [--output firebase.emulator.json]',
    '  node scripts/generate-firebase-config.mjs preview --host-origin https://klartext-host--pr-n-hash.web.app [--channel pr-n] [--output firebase.preview.json]',
  ].join('\n');
}

export function runCli(argv = process.argv.slice(2), cwd = process.cwd()) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string', default: 'firebase.json' },
      output: { type: 'string' },
      'host-origin': { type: 'string' },
      'host-site': { type: 'string', default: 'klartext-host' },
      channel: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    console.log(usage());
    return 0;
  }
  const mode = positionals[0];
  if (mode !== 'emulator' && mode !== 'preview') {
    throw new FirebaseConfigError(`expected mode "emulator" or "preview"\n${usage()}`);
  }

  const configPath = isAbsolute(values.config) ? values.config : resolve(cwd, values.config);
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const rendered =
    mode === 'emulator'
      ? buildEmulatorConfig(config)
      : buildPreviewConfig(config, values['host-origin'], values['host-site'], values.channel);
  const output = values.output ?? `firebase.${mode}.json`;
  const outputPath = isAbsolute(output) ? output : resolve(cwd, output);
  writeFileSync(outputPath, `${JSON.stringify(rendered, null, 2)}\n`);
  console.log(`[firebase-config] wrote ${mode} config with exact Guest frame-ancestors → ${outputPath}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = runCli();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
