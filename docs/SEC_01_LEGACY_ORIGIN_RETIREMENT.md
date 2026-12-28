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
Chrome Web Store notes (`3.34.33.24`). Because the hostnames embed the IP, anyone who is later assigned that IP can
serve valid TLS certificates for every name under it. Current ownership of the
address is **UNKNOWN**; it must be assumed reassignable.

The source tree itself never hard-coded the address: it was injected at build
time through `WXT_PREVIEW_API_BASE_URL` / `WXT_PREVIEW_ARTIFACT_BASE_DOMAIN`.
The exposure is therefore (a) the already published v0.3.0 package and
(b) any future build made with the old values.

## 2. What an installed v0.3.0 can send to that address

Evidence: `core/preview/githubConnection.ts`, `core/preview/apiClient.ts`,
`core/fullstack/apiClient.ts`, and the shipped v0.3.0 bundle (host
permission and CSP read from the release ZIP).

| Trigger | Sent to the legacy host |
| --- | --- |
| User clicks Connect GitHub | `GET v1/auth/github/start` opens an interactive browser window on that host (`redirect_uri`, `client_state`, PKCE `code_challenge`); then `POST v1/auth/session` with the OAuth `code`, `state` and `codeVerifier`. |
| User builds a static preview | `Authorization: Bearer <session>` plus the repository/commit/build plan. |
| User starts a full-stack preview | Bearer session plus the preview request; with the M12 build flag, **user-typed configuration values**. |
| A preview becomes ready | The extension frames an artifact URL under the legacy artifact domain (sandboxed iframe, separate site). |

A server answering at that address could therefore present a look-alike sign-in
page inside the OAuth window, receive typed configuration values, and supply
arbitrary job status/artifact URLs. The session token lives only in
`browser.storage.session` (cleared when the browser restarts or the extension
updates). v0.3.0 did **not** ship the GitHub gateway, so no token is attached
to GitHub reads. All of the above is derived from code reading; no request to
the address was made or tested.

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

The detailed, shared-credential-aware plan is in
[SEC_02_OPERATIONAL_SECURITY_PLAN.md](SEC_02_OPERATIONAL_SECURITY_PLAN.md);
v0.3.1 preparation is recorded in [RELEASE_V0.3.1.md](RELEASE_V0.3.1.md). The
steps below are the original outline.

### 6.1 GitHub App
1. Open the Peephole GitHub App settings (owner account) and record the
   current "Callback URL" and webhook settings. The production callback is
   expected to be `https://api.<legacy-ip>.sslip.io/v1/auth/github/callback`
   (inferred from `PEEPHOLE_GITHUB_APP_CALLBACK_URL` in `.env.example`;
   **verify**).
2. Remove or replace that Callback URL so GitHub can no longer redirect an
   authorization `code` to the retired host. Whether GitHub accepts an empty
   callback for this app is UNKNOWN; if not, point it at a non-routable
   placeholder you control, or suspend the App.
3. Rotate: generate a new Client Secret and delete the old one; revoke the
   server-side classic PAT(s) used for `PEEPHOLE_GITHUB_TOKEN`. The session
   signing and OAuth state secrets lived only in the unreachable server
   environment; they cannot be rotated anywhere else and become irrelevant
   once the server is gone.
4. Optionally revoke existing user authorizations (App settings).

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
