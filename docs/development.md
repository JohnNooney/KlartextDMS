# Development internals

Contributor-facing detail that stays out of the README: the e2e Environment
wiring, App Check debug tokens, and the toolchain/port notes.

## E2E

`pnpm e2e` renders `firebase.emulator.json` (exact localhost Guest
`frame-ancestors`, issue #72), builds both apps for the e2e Environment
(`pnpm build:e2e`: Guest with `VITE_USE_FIREBASE_EMULATORS`/`VITE_FAKE_AI_PROVIDER`,
Host `config.json` pointing at the Guest on :5055), and runs the four emulators
with `--config firebase.emulator.json` over `node scripts/seed.mjs && pnpm test:e2e`.
First run needs `pnpm --filter @klartext/e2e exec playwright install chromium`.
To iterate, run `pnpm firebase:emulator-config`, keep
`firebase --config firebase.emulator.json emulators:start --only auth,firestore,storage,hosting`
running, and rerun `pnpm test:e2e` (optionally with a spec path via
`pnpm --filter @klartext/e2e exec playwright test tests/<file>`). Each spec file
restores the seed itself; `node scripts/seed.mjs` is only needed to reset a
running emulator by hand.

`pnpm screenshots` is the same harness scoped to
`e2e/tests/screenshots.spec.ts`, which rewrites the committed
`docs/screenshots/*.png` shown in the README.

## App Check debug token

`pnpm dev` writes `apps/host/public/assets/config.local.json` (gitignored) from
the root `.env`'s `KLARTEXT_HOST_DEBUG_TOKEN`, which the Host turns into
`self.FIREBASE_APPCHECK_DEBUG_TOKEN` before `initializeAppCheck`; the Guest
takes `KLARTEXT_GUEST_DEBUG_TOKEN` via `vite.config.ts`'s `envDir`/`envPrefix`
(see `.env.example`). Preview builds get them from the same-named GitHub
secrets; production never carries one.

App Check only initializes when a credential exists — a debug token or the
site key. Plain emulator runs carry neither, so App Check stays off locally
(the emulators don't enforce it) and no token setup is needed. The token
path still matters for preview channels and for dev against the real
backend (e.g. a genuine Gemini round-trip).

## Node / Angular

The workspace pins Node 24 (`.nvmrc`, `engines`). The Host sits on Angular 21 —
picked when the pin was Node 20, the newest major whose toolchain still
supported it (Angular 22 requires ≥22.22). Bump deliberately.

## macOS ports

The Hosting emulator runs on :5050 (Guest auto-assigned :5055) because the
default :5000 collides with macOS's AirPlay Receiver.

## Orphaned emulator processes

`pnpm emulators:kill` frees every port the suite binds (UI, hub, reserved,
Firestore, Auth, Storage, Hosting) — needed after a force-closed terminal
leaves the Java emulators running and the next `pnpm dev` fails with
"port taken".

## Sign-in under the emulators

The Email/Password form shows only under `useEmulators` — in production the
allowlist (`allowedEmails`) gates sign-in to the owner's account.
