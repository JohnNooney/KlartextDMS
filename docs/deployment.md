# Deployment topology and environments

Decided in [Deployment topology and environments](https://github.com/JohnNooney/KlartextDMS/issues/11). The `why` lives in [ADR 0004](adr/0004-two-hosting-sites-preview-channels.md); this file is the `what`.

## Topology

One Firebase project (`klartext-b836c`), two Hosting sites:

| Site | App | Production origin |
|---|---|---|
| `klartext-host` | Host (Angular, `apps/host`) | `https://klartext.nooney.dev` (+ `klartext-host.web.app` / `.firebaseapp.com` aliases) |
| `klartext-guest` | Guest (Vue, `apps/guest`) | `https://klartext-guest.nooney.dev` (+ `klartext-guest.web.app` / `.firebaseapp.com` aliases) |

The Guest renders in the Host's `<iframe>`, so the two are genuinely cross-origin in production — the point of the exercise.

```
                    ┌─────────────────────────────────────────┐
 dev                │  ng serve :4200  ═╦═  vite :5173        │
                    │       Host        ║       Guest         │
                    │                   ║  (iframe, x-origin  │
                    │                   ║   by port)          │
                    └───────────────────╨─────────────────────┘
 e2e                Hosting emulator: Host :5050 (first site in
                    firebase.json), Guest :5055 (auto-assigned
                    convention — see ADR 0004 escape hatch)
 preview            klartext-host--pr-N-<hash>.web.app
                    klartext-guest--pr-N-<hash>.web.app
 production         klartext.nooney.dev ═ iframe ═ klartext-guest.nooney.dev
```

All environments share the project's Auth / Firestore / Storage / AI Logic — emulated in dev and e2e, real in preview and production.

## `firebase.json` outline

```jsonc
{
  "firestore": { "rules": "firestore.rules", "indexes": "firestore.indexes.json" },
  "storage": { "rules": "storage.rules" },
  "hosting": [
    {
      "target": "host",                       // site order matters: first = :5050
      "public": "apps/host/dist/<browser>",   // Angular output dir
      "rewrites": [{ "source": "**", "destination": "/index.html" }],
      "headers": [{
        "regex": "^.*",
        "headers": [{
          "key": "Content-Security-Policy",
          "value": "frame-ancestors 'none'"   // nothing ever embeds the Host
        }]
      }]
    },
    {
      "target": "guest",
      "public": "apps/guest/dist",
      "rewrites": [{ "source": "**", "destination": "/index.html" }],
      "headers": [{
        "regex": "^.*",
        "headers": [{
          "key": "Content-Security-Policy",
          // production Host origins only — canonical custom domain + retained Firebase aliases
          "value": "frame-ancestors https://klartext.nooney.dev https://klartext-host.web.app https://klartext-host.firebaseapp.com"
        }]
      }]
    }
  ],
  "emulators": {
    "hosting": { "port": 5050 }
    // auth/firestore/storage ports per emulator defaults
  }
}
```

### Environment-specific Guest `frame-ancestors`

The committed `firebase.json` is the **production** configuration (issue #72): no `https://*.web.app`, no localhost source, and no wildcard ports. Header rules use the semantically equivalent `regex: "^.*"` rather than `source: "**"` so the Hosting emulator applies them consistently on Windows and POSIX paths. Two generated variants keep the other environments exact too:

- **Emulator/e2e** — `scripts/generate-firebase-config.mjs emulator` writes the gitignored `firebase.emulator.json` with `frame-ancestors http://localhost:5050` derived from `emulators.hosting.port`. The root `pnpm emulators*`, `seed`, `test:integration`, `e2e`, and `screenshots` scripts render it first and invoke the Firebase CLI with `--config firebase.emulator.json`.
- **Preview** — `scripts/prepare-preview-channels.mjs` creates or reuses the empty `pr-N` channels on both sites before either deploy. Their hashed URLs are stable as soon as the channels exist, so the PR workflow renders an ephemeral `firebase.json` whose Guest CSP is exactly `frame-ancestors https://klartext-host--pr-N-<hash>.web.app`, then deploys Guest first as before. No preview channel carries the production origins or any other `web.app` origin.

`.firebaserc` gains deploy targets (created by `firebase target:apply hosting host klartext-host` and `… guest klartext-guest`):

```jsonc
{
  "projects": { "default": "klartext-b836c" },
  "targets": {
    "klartext-b836c": {
      "hosting": { "host": ["klartext-host"], "guest": ["klartext-guest"] }
    }
  }
}
```

## Peer origins

Each app learns the other's origin differently:

- **Guest → Host**: `document.referrer` of the Guest's iframe document — the embedding Host's origin, at runtime, in every environment including hashed preview URLs. No config.
- **Host → Guest** (needed to set the iframe `src`): a static `assets/config.json` fetched before bootstrap, carrying `guestOrigin` and `useEmulators`. One mechanism for all environments; the file's contents vary, not the code.

| Environment | `guestOrigin` | `useEmulators` | Source of `config.json` |
|---|---|---|---|
| dev | `http://localhost:5173` | true | committed `config.json`, overlaid by gitignored `config.local.json` (App Check debug token from `.env`, written by `pnpm start`'s `prestart` hook) |
| e2e | `http://localhost:5055` | true | e2e variant written by the test run |
| preview | captured Guest channel URL | false | CI overwrites before Host deploy (including `appCheckDebugToken` from the GitHub secret) |
| production | `https://klartext-guest.nooney.dev` | false | committed `config.production.json` (`appCheckSiteKey` + `allowedEmails` — the sign-in allowlist, mirrored by the rules `isAllowedUser()`) |

The Bus's `targetOrigin` allow-list is populated from these values — still exactly one Peer Origin per app per Environment.

## App Check

Decided in [App Check enforcement and Gemini abuse limits](https://github.com/JohnNooney/KlartextDMS/issues/21).

Enforcement is `Enforced` on Firestore, Storage, and AI Logic — flipped on when the App Check SDK first lands in a deployable build, so previews and production run identical enforcement (AI Logic is auto-enforced on registration; there are no pre-App-Check clients to protect). Replay protection is `Enforced` on the AI Logic service (`firebaseml`), so the Guest requests a **limited-use** App Check token per call (`useLimitedUseAppCheckTokens: true` in `getAI`) — a regular exchanged token is rejected by `firebasevertexai` with 401 "token is invalid". Debug tokens still work: the SDK adds `limited_use` to the debug exchange.

Both apps call `initializeAppCheck` wherever a credential exists; only the provider varies:

| Environment | Provider | Token source |
|---|---|---|
| dev | debug — App Check off when no token is set | `KLARTEXT_HOST_DEBUG_TOKEN` / `KLARTEXT_GUEST_DEBUG_TOKEN` from the local `.env` (optional — the emulators don't enforce) |
| e2e | debug — CI fails the build when the secret is unset; off locally | build-time env var; GitHub secret in CI |
| preview | debug | same GitHub secret, injected at the preview build |
| production | reCAPTCHA Enterprise | site key pinned to the exact prod hostnames — no `web.app` apex, so hashed preview channels can't attest and deliberately run the debug provider |

Skipping happens only where nothing could attest anyway: a credential-less
emulator run goes straight past `initializeAppCheck` (a reCAPTCHA render
with an empty site key throws at bootstrap). The debug token restores the
full init path locally — needed for a real Gemini round-trip, whose calls
are `Enforced` even in dev.

The debug token is the only secret-ish value in the client config tree: never committed, never baked into production builds.

The v1 Gemini abuse ceiling is enforced App Check plus, all without backend code: the AI Logic per-user quota lowered to ~10 Generate Content requests/min (default 100), a project-level cap of ~500 requests/day set as a quota override in the Cloud console, and billing alerts at €5/€25. A hard auto-shutdown would need a budget-automation Cloud Function — excluded by the no-backend constraint.

The Guest uses the **Gemini Developer API** backend (`GoogleAIBackend`, revised ADR 0007) for its free tier — calls still pass through `firebasevertexai.googleapis.com` plus the matching platform API, which the console's "Get started" may not enable; calls then fail 403 `SERVICE_DISABLED`. Developer API backend needs `generativelanguage.googleapis.com`:

```bash
gcloud services enable generativelanguage.googleapis.com --project=klartext-b836c
```

(The Vertex/Agent Platform backend would instead need `aiplatform.googleapis.com`; not used.)

The opt-in live check `VERIFY_GEMINI=1 pnpm --filter @klartext/guest exec vitest run src/extraction/gemini-live.spec.ts` exercises the real round-trip (debug-token exchange → anonymous sign-in → `generateContent`) against a seeded fixture PDF; skipped by default since each run costs ~$0.004.

## Storage bucket CORS

`getBytes`/`uploadBytesResumable` are browser calls to `firebasestorage.googleapis.com`, so the real bucket needs a CORS policy for every origin that loads or uploads a PDF — preview channels and production; the emulator ignores CORS, which is why nothing surfaces in dev or e2e. Preview hostnames are hashed per PR, so `storage.cors.json` uses `origin: ["*"]` (CORS is not the access boundary — Storage rules and App Check are). The `X-Goog-Upload-*` response headers must be exposed or resumable uploads break.

One-time per bucket (no Firebase CLI equivalent):

```bash
gcloud storage buckets update gs://klartext-b836c.firebasestorage.app \
  --cors-file=storage.cors.json
```

## CI

The three gate jobs live in the reusable `.github/workflows/ci.yml` (`workflow_call`), called by both entry workflows so the same checks gate previews and live deploys:

- `checks`: pnpm install → `pnpm -r --if-present lint` (no lint tooling yet — `typecheck` is the static gate) → unit tests.
- `rules+integration`: `pnpm test:integration` — `firebase emulators:exec` over the seed plus each package's `test:integration`, where emulator-backed repository tests and the `@firebase/rules-unit-testing` suite accumulate.
- `e2e`: `pnpm e2e` — render the exact-localhost `firebase.emulator.json`, `pnpm build:e2e` (the e2e Environment builds), then run the Auth/Firestore/Storage/Hosting emulators with that config over the seed plus `pnpm test:e2e` (Playwright, chromium, Guest via `frameLocator`).

- **On PR** (`firebase-hosting-pull-request.yml`): gates → create/reuse both empty `pr-<n>` channels → render the Guest channel's exact Host-only CSP → build and deploy the **Guest channel**, capture its URL, write it into the Host's `config.json`, build and deploy the **Host channel**. The deploy action posts each preview URL on the PR.
- **On merge to main** (`firebase-hosting-merge.yml`): gates → production `config.json` → `firebase deploy` — both sites' live channels plus `firestore.rules`/`storage.rules`.
