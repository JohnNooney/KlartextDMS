---
status: accepted
---

# Two Hosting sites with per-PR preview channels; Peer Origins via referrer and runtime config

Host and Guest deploy as two Firebase Hosting sites in `klartext-b836c` — `klartext-host` and `klartext-guest` — so the iframe is genuinely cross-origin in production, which is the point of the exercise (see `docs/deployment.md` for the topology, `firebase.json` outline, and per-Environment config table). Every PR gets a preview channel on both sites, so the real cross-origin configuration is exercised before merge. Each app learns its Peer Origin differently: the Guest reads the Host's origin from `document.referrer` at runtime — free in every Environment including hashed preview URLs — while the Host reads the Guest's origin from a static `assets/config.json` fetched before bootstrap (committed per Environment; CI overwrites it with the captured Guest channel URL on previews). Issue #72 narrowed the Guest's `frame-ancestors` to exact origins: production names only its canonical and retained Firebase-alias Host origins, CI pre-creates both preview channels so the Guest preview CSP can name only the paired Host preview origin, and the emulator config names only its configured localhost Host origin. The Bus allow-list remains a second browser-enforced boundary, not a substitute for CSP.

## Considered options

- **One site serving `host/` and `guest/` paths.** Rejected: same-origin, defeats the cross-origin constraint that motivates the project.
- **Build-time env files for the Guest origin.** Rejected: preview channel URLs carry a per-site random hash (`SITE--CHANNEL-HASH.web.app`) that cannot be baked into a build; a uniform runtime `config.json` covers all four Environments with one mechanism.
- **Guest `frame-ancestors` with a `https://*.web.app` wildcard.** Initially accepted because preview Host origins were thought unknowable before deploy; reversed in issue #72. Pre-creating the paired channels exposes both stable hashed URLs before either version deploys, so the wildcard's extra exposure is unnecessary.
- **Guest `frame-ancestors` with exact origins only** (strict live config, CI-generated paired-origin config for previews, generated localhost config for emulators). Accepted in issue #72: one generation mechanism covers preview and emulator variants while the committed `firebase.json` remains the exact production config.
- **Pin both Hosting emulator ports explicitly.** Not possible: firebase-tools only exposes the first site's port; later sites auto-assign (~+5). Accepted as convention — Host first in the `firebase.json` array → :5050, Guest → :5055 (moved off the default :5000 in #34: macOS's AirPlay Receiver holds it) — with the emulator hub API (`localhost:4400/emulators`) as the escape hatch if assignment ever shifts.
- **Custom domains.** Initially rejected as unnecessary, then adopted in issue #73 without changing the topology: `klartext.nooney.dev` / `klartext-guest.nooney.dev` are the canonical production origins while the Firebase `web.app` and `firebaseapp.com` aliases remain explicitly supported.

## Consequences

- Channel preparation and deploy order matter in preview: CI creates/reuses both empty channels first so their stable URLs are known, renders the Guest's exact paired-Host CSP, then deploys the Guest channel first so its URL can feed the Host's `config.json`.
- `document.referrer` must remain reliable: no `Referrer-Policy` stricter than `strict-origin-when-cross-origin` on the Host, and no `referrerpolicy` attribute stripping it on the iframe.
- Live, preview, and emulator Hosting configs are environment-specific renderings. The committed `firebase.json` is exact production configuration; generated files are gitignored locally or ephemeral in CI, so no broad `web.app` or localhost wildcard ships to live Hosting.
- Playwright e2e runs against built output on the Hosting emulator, so headers and rewrites are genuinely tested — not just the dev servers.
