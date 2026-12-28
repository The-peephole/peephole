# SEC-01 — Legacy production endpoint retirement

Status: implemented on branch `fix/retire-legacy-production-origin`
(local commits only; not pushed, not merged, not released). Candidate
release: v0.3.1 (see [RELEASE_V0.3.1.md](RELEASE_V0.3.1.md)).

This is a living maintenance record. The v0.1.0–v0.3.0 release records keep
their historical text unchanged.

## 1. Why

The AWS account that hosted the production Preview API was closed. The v0.1.0
to v0.3.0 extension builds contain an address derived from that deployment's
Elastic IP:

- API: `https://api.<legacy-ip>.sslip.io/` (the extension `host_permissions`
  entry and the OAuth/Preview/Full-stack base URL);
- artifact frame origin: `https://*.<legacy-ip>.nip.io` (extension CSP
  `frame-src`).

The legacy IP is the one recorded in `docs/RELEASE_V0.1.0.md` and the
Chrome Web Store notes. Because the hostnames embed the IP, whoever holds that
IP controls those names. Current ownership of the address is **UNKNOWN**; it
must be assumed reassignable.

The source tree itself never hard-coded the address: it was injected at build
time through `WXT_PREVIEW_API_BASE_URL` / `WXT_PREVIEW_ARTIFACT_BASE_DOMAIN`.
The exposure is therefore (a) the already published v0.3.0 package and
(b) any future build made with the old values.

## 2. What installed older versions send to that address

Only when the user acts (code reading; in a real browser, the shipped v0.3.0
made no request to the address when it was installed and a GitHub repository
page was opened). Evidence: `core/preview/githubConnection.ts`,
`core/preview/apiClient.ts`, `core/fullstack/apiClient.ts`, and the shipped
v0.3.0 bundle.

- **Connect GitHub:** the sign-in flow runs through that address (a browser
  window opens on it, and the one-time sign-in result is exchanged with it).
- **Build or full-stack preview:** the Peephole session token and the preview
  request, and, where the user typed any, configuration values.
- **Previews:** the extension displays preview content from the legacy artifact
  domain.

The session token is kept only in `browser.storage.session` (cleared when the
browser restarts or the extension updates). v0.3.0 did not ship the GitHub
gateway, so no token is attached to GitHub reads. Because the maintainers
cannot confirm who operates that address, **users of v0.3.0 and earlier should
update and should not sign in or request previews in an older version.** This
is derived from code reading; no request to the address was made or tested.

## 3. What this change does

Policy lives in one place, `core/preview/config.ts`, and every entry point
(`wxt.config.ts`, background, options page, side panel) resolves the service
through `resolvePreviewServiceConfig`.

1. **Retired address is refused everywhere.** `isRetiredLegacyHost` matches the
   address in dotted and dashed form, including hex/integer spellings that the
   URL parser normalizes. `parsePreviewApiBaseUrl` and
   `parsePreviewArtifactBaseDomain` throw, so a build (manifest) or a running
   extension cannot use it; the trusted-artifact-URL helpers reject it too.
2. **Public builds are explicitly "retired".** `npm run build:public` /
   `npm run zip:public` (`scripts/build-public.mjs`) run the normal production
   build with `WXT_PREVIEW_SERVICE_RETIRED=true` in the process environment and
   neutralize the other remote values (see "Build notes").
3. **A retired build has no remote service**: no Preview/Full-stack/backend
   API client, no GitHub sign-in, no GitHub gateway, no preview
   `host_permissions` entry, no artifact `frame-src` origin; the full-stack,
   backend-runtime and user-environment features are forced off so retained
   per-tab full-stack state is never restored.
4. **Stale state.** The one session key (`peepholePreviewSession`) is removed
   at background start, side panel open and options page open of a retired
   build. Nothing else is deleted.
5. **UI.** The Build preview button is disabled with: "Peephole's remote
   preview service is temporarily unavailable. Repository analysis, stack
   detection and deployment discovery still work." The options page shows the
   same message and the Connect button is disabled.

Unchanged: repository analysis, framework/stack detection, dependency and
structure analysis, deployment discovery, theme sync, Branch Preview, all
server/worker code, and development (`npm run dev`, local
`WXT_PREVIEW_API_BASE_URL=http://127.0.0.1:8787`, `npm run build`).

## 4. Build notes

- Never use a WXT `--mode` other than `production` for a public package. WXT
  defines `process.env.NODE_ENV` as the mode name, so `--mode public` bundled
  React's development runtime (about 1.08 MB instead of about 0.64 MB). This
  was found while implementing SEC-01.
- Vite inlines `import.meta.env.WXT_*` values as literals even when the
  resolver ignores them, so `build-public.mjs` overwrites them with non-empty
  neutral values (`retired` / `false`). An empty value is treated as unset and
  would lose to `.env.local`. This keeps a developer's local values and the old
  address out of the public bundle.
- To build locally against a local API in production mode, use `npm run build`
  (not `build:public`).
- Public-build checklist: manifest `host_permissions` is exactly
  `https://api.github.com/*`; CSP `frame-src` is `'self' http://127.0.0.1:*`;
  no `sslip.io` / `nip.io` string and no legacy IP in any bundle file; no
  `jsx-dev-runtime` chunk.

## 5. Verification (portable, no real network request)

- Unit: `tests/legacyOriginRetirement.test.tsx` (host matcher, parsers,
  resolver, session cleanup, panel notice, script/package guards, source
  guard), `tests/retiredSidePanelEntry.test.tsx` (the real side panel entry
  point with `fetch` and `browser` intercepted: retired build, control build,
  configured-with-legacy build).
- Mutation checks: disabling retired detection or the session cleanup makes
  `retiredSidePanelEntry` fail.
- Build matrix: default, local-API, legacy-API (must fail), legacy-artifact
  (must fail), public with hostile environment, public with a legacy
  environment, public clean, `zip:public`, public with a developer
  `.env.local`.

## 6. External actions (NOT performed; need the owner's approval)

Nothing below was changed. No request was made to the legacy address, GitHub
App settings were not opened, and nothing was submitted to the Chrome Web
Store.

The credential plan, with the classification of every item and the shared-use
checks that must happen before anything is revoked, is in
[SEC_02_OPERATIONAL_SECURITY_PLAN.md](SEC_02_OPERATIONAL_SECURITY_PLAN.md);
v0.3.1 preparation is in [RELEASE_V0.3.1.md](RELEASE_V0.3.1.md).

### 6.1 GitHub App
See the SEC-02 plan. In short: remove only the Callback URL entry that points
at the retired address (keep local-development entries), and change secrets or
tokens only after confirming they are not shared with anything else. The App,
its installations and user authorizations are not deleted.

### 6.2 Chrome Web Store
1. Check the Dashboard for the currently published version (UNKNOWN: the last
   repository record says v0.3.0 was pending review).
2. Prepare v0.3.1 (below) and submit it as soon as it is verified. Chrome
   updates installed extensions automatically after publication; removing the
   host permission does not require users to re-approve.
3. Update the store description and privacy answers: preview/sign-in are
   unavailable; remove the claim about creating previews on a Peephole
   server; the host-permission justification for the preview API disappears.
4. If v0.3.1 cannot be published quickly, consider temporarily unpublishing
   the item; this stops new installs but does not remove installed copies.

### 6.3 v0.3.1 preparation
Done in the follow-up change (SEC-02); see
[RELEASE_V0.3.1.md](RELEASE_V0.3.1.md): the version is 0.3.1 in
`package.json`, the lockfile root and `wxt.config.ts`; the retired public build
no longer requests `identity` and denies all framing; the ZIP and its SHA-256
are recorded there. The first SEC-01 change had left `identity` in place on
purpose, to keep that change minimal.

### 6.4 Restoring the service later
- Local: `npm run dev` / `npm run build` with `WXT_PREVIEW_API_BASE_URL`
  pointing at a local `npm run dev:preview-server`.
- New deployment: use an address you control (preferably an owned domain, not
  an IP-derived name), set the server `PEEPHOLE_*` domains and the GitHub App
  callback to it, build with `npm run build` and the new
  `WXT_PREVIEW_API_BASE_URL` / `WXT_PREVIEW_ARTIFACT_BASE_DOMAIN`, then release
  as a new extension version. Do not reuse the retired address (it is
  rejected by design).
