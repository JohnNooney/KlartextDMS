/**
 * Ensures the paired Host and Guest Firebase Hosting preview channels exist
 * before either deploy runs (issue #72).
 *
 * Channel URLs contain a random per-site hash, but the Hosting API returns the
 * URL as soon as the channel is created. The PR workflow therefore creates (or
 * reuses) both channels up front, uses the Host URL to render the Guest's exact
 * frame-ancestors policy, and only then deploys the Guest and Host versions.
 * Creating an empty channel deploys nothing; the existing deploy action still
 * performs both version deployments and posts the preview links on the PR.
 */
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { applicationDefault } from 'firebase-admin/app';
import { normalizePreviewChannelOrigin } from './generate-firebase-config.mjs';

const HOSTING_API = 'https://firebasehosting.googleapis.com/v1beta1';
const DEFAULT_EXPIRES = '7d';
const MAX_EXPIRY_SECONDS = 30 * 24 * 60 * 60;

export class PreviewChannelError extends Error {
  constructor(message, status = undefined) {
    super(message);
    this.name = 'PreviewChannelError';
    this.status = status;
  }
}

function fail(message) {
  throw new PreviewChannelError(message);
}

/** Parses the firebase-tools duration forms used by preview channels (12h, 7d, 30d). */
export function parseExpirySeconds(value = DEFAULT_EXPIRES) {
  const match = /^(\d+)([dh])$/.exec(value);
  if (!match) fail(`expiry must use a whole-number duration such as 12h or 7d: ${value}`);
  const amount = Number(match[1]);
  const seconds = amount * (match[2] === 'd' ? 24 * 60 * 60 : 60 * 60);
  if (seconds < 1 || seconds > MAX_EXPIRY_SECONDS) {
    fail(`expiry must be between 1h and 30d: ${value}`);
  }
  return seconds;
}

/** Channel ids come from the PR number; validate before placing one in API paths. */
export function validateChannelId(channelId) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(channelId ?? '')) {
    fail(`invalid Firebase Hosting channel id: ${channelId}`);
  }
  return channelId;
}

async function hostingRequest({
  accessToken,
  fetchImpl,
  method = 'GET',
  path,
  body = undefined,
}) {
  const response = await fetchImpl(`${HOSTING_API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new PreviewChannelError(
        `Firebase Hosting API returned non-JSON ${response.status}: ${text.slice(0, 200)}`,
        response.status,
      );
    }
  }
  if (!response.ok) {
    const detail = data?.error?.message ?? text.slice(0, 300);
    throw new PreviewChannelError(
      `Firebase Hosting API ${method} ${path} failed with ${response.status}: ${detail}`,
      response.status,
    );
  }
  return data;
}

function channelPath(projectId, siteId, channelId) {
  return `/projects/${encodeURIComponent(projectId)}/sites/${encodeURIComponent(siteId)}/channels/${encodeURIComponent(channelId)}`;
}

async function getChannel(api, projectId, siteId, channelId) {
  try {
    return await hostingRequest({ ...api, path: channelPath(projectId, siteId, channelId) });
  } catch (error) {
    if (error?.status === 404) return null;
    throw error;
  }
}

async function createChannel(api, projectId, siteId, channelId, ttlSeconds) {
  const query = new URLSearchParams({ channelId }).toString();
  return hostingRequest({
    ...api,
    method: 'POST',
    path: `/projects/${encodeURIComponent(projectId)}/sites/${encodeURIComponent(siteId)}/channels?${query}`,
    body: { ttl: `${ttlSeconds}s` },
  });
}

async function ensureChannel(api, projectId, siteId, channelId, ttlSeconds) {
  let channel = await getChannel(api, projectId, siteId, channelId);
  if (!channel) {
    try {
      channel = await createChannel(api, projectId, siteId, channelId, ttlSeconds);
    } catch (error) {
      // A retried workflow or a racing manual deploy may have created it after
      // the GET. Re-read rather than failing a recoverable 409.
      if (error?.status !== 409) throw error;
      channel = await getChannel(api, projectId, siteId, channelId);
    }
  }
  if (!channel?.url) {
    fail(`Firebase Hosting API did not return a URL for ${siteId}/${channelId}`);
  }
  return {
    url: channel.url,
    origin: normalizePreviewChannelOrigin(channel.url, siteId, channelId, `${siteId} preview channel URL`),
  };
}

/**
 * Returns both channel URLs and origins. fetchImpl/credentials are injectable so
 * the security-sensitive API flow is unit-testable without touching Firebase.
 */
export async function preparePreviewChannels({
  projectId,
  hostSite,
  guestSite,
  channelId,
  expires = DEFAULT_EXPIRES,
  accessToken,
  fetchImpl = globalThis.fetch,
}) {
  if (!projectId) fail('projectId is required');
  if (!hostSite) fail('hostSite is required');
  if (!guestSite) fail('guestSite is required');
  validateChannelId(channelId);
  if (!accessToken) fail('accessToken is required');
  if (typeof fetchImpl !== 'function') fail('fetch implementation is unavailable');

  const ttlSeconds = parseExpirySeconds(expires);
  const api = { accessToken, fetchImpl };
  const [host, guest] = await Promise.all([
    ensureChannel(api, projectId, hostSite, channelId, ttlSeconds),
    ensureChannel(api, projectId, guestSite, channelId, ttlSeconds),
  ]);
  return {
    hostUrl: host.url,
    hostOrigin: host.origin,
    guestUrl: guest.url,
    guestOrigin: guest.origin,
  };
}

export async function runCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      project: { type: 'string', default: 'klartext-b836c' },
      channel: { type: 'string' },
      expires: { type: 'string', default: DEFAULT_EXPIRES },
      'host-site': { type: 'string', default: 'klartext-host' },
      'guest-site': { type: 'string', default: 'klartext-guest' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    console.log('Usage: node scripts/prepare-preview-channels.mjs --channel pr-N [--project klartext-b836c] [--expires 7d]');
    return 0;
  }
  if (!values.channel) fail('--channel is required');

  const credential = applicationDefault();
  const token = await credential.getAccessToken();
  const result = await preparePreviewChannels({
    projectId: values.project,
    hostSite: values['host-site'],
    guestSite: values['guest-site'],
    channelId: values.channel,
    expires: values.expires,
    accessToken: token.access_token,
  });

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `host_url=${result.hostUrl}\nhost_origin=${result.hostOrigin}\n` +
        `guest_url=${result.guestUrl}\nguest_origin=${result.guestOrigin}\n`,
    );
  }
  console.log(`Host preview channel:  ${result.hostUrl}`);
  console.log(`Guest preview channel: ${result.guestUrl}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
