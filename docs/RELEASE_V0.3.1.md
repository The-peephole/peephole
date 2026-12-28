# Peephole v0.3.1 release record

| Channel | Status |
| --- | --- |
| Source branch | `fix/retire-legacy-production-origin`, Draft PR #73. **Not merged.** |
| Product code | Unchanged since commit `465194c`. Later commits only change documentation (`PRIVACY.md`, release and security records). |
| `PRIVACY.md` | Updated on this branch (commit `70dc065`); it goes live when merged to `main` (the store links to that file). |
| GitHub release / tag | **NOT CREATED.** The existing `v0.3.0` tag and release are unchanged. |
| Chrome Web Store submission | **NOT SUBMITTED.** The text under "Chrome Web Store" is final, pending the owner's approval. |
| Chrome Web Store public version | **0.3.0**, "updated October 19, 2026" (anonymous read of the public listing on 2026-12-28; the Dashboard state needs the owner's login and is UNKNOWN). The listing's privacy-policy link is `.../blob/main/PRIVACY.md`. |
| Public package | `peephole-0.3.1-chrome.zip`, built with `npm run zip:public` (see "Verification record"). |
| Hosted preview service | **Not operated.** The AWS account that hosted it is closed. v0.3.1 does not depend on it. |
| Operational security actions | **NOT PERFORMED.** Classified and planned in [SEC_02_OPERATIONAL_SECURITY_PLAN.md](SEC_02_OPERATIONAL_SECURITY_PLAN.md); each change needs the owner's approval. |
| Manual acceptance | Procedure in [V0_3_1_MANUAL_ACCEPTANCE.md](V0_3_1_MANUAL_ACCEPTANCE.md) (signed-in page and docked Side Panel). **Not yet performed.** |

This record is written before submission. The v0.1.0 to v0.3.0 records are
kept unchanged ([RELEASE_V0.3.0.md](RELEASE_V0.3.0.md) and earlier).

## Purpose

v0.3.1 is a maintenance release. It does **not** remove the preview feature
from the source. It temporarily stops the extension from using the remote
Peephole preview service and makes it impossible for the extension (or a
future build) to use the original production address again.

Why: the hosted service and the AWS account behind it were retired. The
published v0.3.0 package contains an API address and an artifact domain that
are derived from the old Elastic IP. Ownership of that address is not known,
and an IP-derived hostname can be served by whoever holds the IP. This record
does not claim that any data was exposed or that the address was reassigned;
it removes the dependency so that the question no longer matters for users who
update. Analysis: [SEC_01_LEGACY_ORIGIN_RETIREMENT.md](SEC_01_LEGACY_ORIGIN_RETIREMENT.md).

## What changes

Kept:

- public GitHub repository analysis, framework and technology detection,
  dependency and repository-structure analysis, deployment discovery, branch
  selection and theme synchronization;
- the UI for those features and the repository action on GitHub pages;
- all server, worker, sandbox, database and preview source code, and the
  local development flow (`npm run dev`, `npm run dev:preview-server`, a
  local `WXT_PREVIEW_API_BASE_URL`). Nothing was deleted so a local or a future
  hosted service can be restored.

Temporarily disabled in the public build:

- connection to the remote Preview API and sign-in with the Peephole GitHub
  App;
- static preview and full-stack preview, including configuration values;
- access to and restoration of remote artifacts and retained full-stack
  previews.

Blocked everywhere:

- the retired production address. The build fails if it is configured and the
  extension refuses it at run time.

Cleaned up:

- a Peephole access session left in `browser.storage.session` by an older
  version is removed. Nothing else is deleted.

## Manifest changes

Compared with the shipped v0.3.0 package (read from the release ZIP) and with
a development build of the same source:

| Field | v0.3.0 (shipped) | v0.3.1 public build | v0.3.1 development build |
| --- | --- | --- | --- |
| `version` | 0.3.0 | **0.3.1** | 0.3.1 |
| `permissions` | `identity`, `sidePanel`, `storage` | **`sidePanel`, `storage`** | `identity`, `sidePanel`, `storage` (unchanged) |
| `host_permissions` | `https://api.github.com/*`, the legacy Preview API origin | **`https://api.github.com/*` only** | GitHub, plus the configured local API when set (unchanged) |
| CSP `frame-src` | `'self' http://127.0.0.1:*` and the legacy artifact wildcard | **`'none'`** | `'self' http://127.0.0.1:*` (unchanged) |
| `description` | Preview a GitHub repository before you clone it. | **Analyze a public GitHub repository's stack and structure before you clone it. Remote preview is temporarily unavailable.** (120 characters) | unchanged |
| Content script, web-accessible icon | `https://github.com/*/*`, `icons/peephole-32.png` | unchanged | unchanged |

Reasons: `identity` is used only by the GitHub sign-in window
(`core/preview/githubConnection.ts`); a build without sign-in does not need
it. `frame-src` exists only for preview iframes, which do not exist in this
build, so framing is denied entirely. `sidePanel` and `storage` are used by
repository analysis itself (side panel, theme and per-tab navigation state).
Removing permissions does not require users to re-approve the extension.

## Release notes (English)

**Peephole 0.3.1 — maintenance release**

- The remote preview service is temporarily unavailable. Static and
  full-stack previews, and signing in with GitHub, are turned off in this
  version. The Build preview button explains this.
- Repository analysis keeps working: technology and framework detection,
  dependencies, repository structure, branches and deployment information for
  public GitHub repositories.
- The extension no longer connects to the previous Peephole service address
  and no longer requests the sign-in permission or any permission for that
  service. A leftover Peephole sign-in session from an older version is
  removed.
- The preview, sign-in and server source code is still in the repository so
  the feature can return when a service is available again.

## 릴리스 노트 (한국어)

**Peephole 0.3.1 — 유지보수 릴리스**

- 원격 프리뷰 서비스를 일시적으로 사용할 수 없습니다. 이 버전에서는 정적·풀스택
  프리뷰와 GitHub 로그인이 꺼져 있으며, Build preview 버튼에 그 이유가
  표시됩니다.
- 저장소 분석은 그대로 동작합니다. 공개 GitHub 저장소의 기술·프레임워크 감지,
  의존성, 저장소 구조, 브랜치, 배포 정보를 확인할 수 있습니다.
- 이전 Peephole 서비스 주소에는 더 이상 연결하지 않으며, 로그인 권한과 해당
  서비스에 대한 권한도 요청하지 않습니다. 이전 버전이 남긴 Peephole 로그인
  세션은 삭제됩니다.
- 프리뷰·로그인·서버 소스 코드는 저장소에 그대로 있어서, 서비스를 다시 운영할 수
  있게 되면 기능을 복원할 수 있습니다.

## Chrome Web Store (final text, NOT submitted)

The texts below are the ones to submit, pending the owner's approval. The
Dashboard labels and the live answers are not recorded in this repository;
confirm each item in the live Dashboard.

### Short summary (132 characters maximum; this is 126)

> Analyze public GitHub repositories (stack, structure, deployments) in a Side Panel. Remote preview is temporarily unavailable.

### Single purpose

> Peephole analyzes the public GitHub repository currently open by the user and shows its technology stack, structure and deployment information in the Chrome Side Panel.

### Full description (English)

> Peephole adds a button to GitHub repository pages and opens a Side Panel that
> analyzes the public repository you are viewing before you clone it:
>
> - detected frameworks, languages and tooling;
> - dependencies, package manager and build configuration evidence;
> - repository and workspace structure, including nested project folders;
> - branches and the exact commit being analyzed;
> - public deployment information published through GitHub.
>
> **Service update:** the Peephole remote preview service (static and
> full-stack previews and GitHub sign-in) is temporarily unavailable. Analysis
> does not need it and keeps working. Peephole only reads public repository
> data from GitHub and does not use an account, analytics or advertising.

### Permission justifications (v0.3.1)

| Permission or scope | Copy-ready justification | Change from v0.3.0 |
| --- | --- | --- |
| `sidePanel` | Opens and updates Peephole's repository analysis UI in Chrome's Side Panel. | Unchanged. |
| `storage` | Stores per-tab user-interface state in `browser.storage.session`: the GitHub theme snapshot and Side Panel navigation state. Removes legacy keys from earlier versions. | Reworded: no sign-in session is stored any more. |
| `https://api.github.com/*` | Fetches public repository metadata, branches, deployments, directory listings and selected public files for analysis. | Unchanged. |
| Content script `https://github.com/*/*` | Adds the Peephole button on GitHub repository pages and reads the repository identity and the page's theme colors. | Unchanged. |
| Web-accessible `icons/peephole-32.png` on `https://github.com/*` | Lets the button display the packaged icon. | Unchanged. |
| `identity` | — | **Removed.** Remove its justification. |
| Legacy Peephole API host | — | **Removed.** Remove its justification. |

### Dashboard items that need a manual change or re-check

1. **Description, short summary, single purpose:** replace with the texts above.
2. **Permission justifications:** remove `identity` and the preview API host
   entry; reword `storage`.
3. **Data usage / user-data disclosure (re-check every checkbox):** v0.3.1 has
   no sign-in and sends nothing to a Peephole server. Candidates to clear:
   *Authentication information*, *Personally identifiable information*, and
   *Location* (it was disclosed conservatively only because the old service
   processed requester IPs for quotas). Keep *Website content* and, if the
   Dashboard distinguishes it, *Web history* (the extension reads the current
   GitHub repository URL). Do not select fewer disclosures than the behavior
   requires.
4. **Remote code:** unchanged ("No").
5. **Privacy policy:** see the next section. The listing URL tracks `main`, so
   the amended policy is published only when this PR is merged. Merge first,
   then submit.
6. **Screenshots and promotional images:** any image that shows a preview or
   the sign-in flow no longer matches the product; replace or remove it.
   Keep the Side Panel analysis screenshots.
7. **Store release notes:** use the English notes above.
8. **Privacy practices certifications:** accept only while the build and the
   published policy stay accurate.

### Privacy policy (implemented on this branch, commit `70dc065`)

`PRIVACY.md` now has a "Service status and versions" section, scopes the
sign-in, preview, full-stack and server-storage sections to versions up to
0.3.0 and the former service, adds "Data held by the former preview service"
(not inspectable by the maintainers; whether it still exists or was deleted is
**not confirmed**, and the policy claims neither), replaces the
deletion-request promise with what users can do themselves (revoke the
Peephole GitHub App in GitHub settings, update or uninstall), and keeps the
issue link for privacy questions. The effective date is set to
December 28, 2026; confirm it on the day the PR is merged.

The policy is served from `main`, and installed v0.3.0 copies behave as the
earlier text described until they update; the new text covers both situations.

## Verification record

Environment: Windows, Node.js 24.12.0, npm 11.6.2, `wxt` 0.21.4. No request
was made to the retired address; every behavior check intercepts `fetch` and
`browser` APIs or inspects build output.

| Check | Result |
| --- | --- |
| `npm run format:check`, `npm run lint`, `npm run typecheck`, `git diff --check` | PASS |
| `npm test` | 3,214 passed, 150 skipped, 0 failed (153 files passed, 17 skipped). Baseline at v0.3.0 was 3,165 / 150. |
| Development build (`npm run build`) | PASS; permissions and CSP unchanged. |
| `npm run build:public`, `npm run zip:public` | PASS; two consecutive ZIP builds are byte-identical. |
| Build with the retired address (API or artifact domain) | Fails as intended. |
| Public build with hostile environment (remote URLs, legacy address, all feature flags, a developer `.env.local`) | Manifest and bundle identical to a clean public build; no remote address in any file. |
| Side panel and options page entry points, retired build, valid stale session in storage | Notice shown; session key removed; no `fetch`; sign-in cannot start. Disabling the retired check or the session cleanup makes these tests fail. |

Public package `peephole-0.3.1-chrome.zip`: 14 files, 235,838 bytes,
SHA-256 `5116c07d8cf70fe1ae2850b8a903c2669a3fd8458f55e3520b410d016a0a208a`.
Manifest: version 0.3.1; permissions `sidePanel`, `storage`;
`host_permissions` `https://api.github.com/*`; CSP
`script-src 'self'; object-src 'self'; frame-src 'none';`. No `sslip.io`,
`nip.io`, legacy address, loopback address or React development runtime in the
bundle. The package is built from the source; documentation changes do not
alter it.

Not verified: loading the package in a real Chrome profile and the Chrome Web
Store review outcome. `frame-src 'none'` is a standard CSP value but has not
been confirmed in Chrome's extension loader for this package.

### Browser acceptance (SEC-03A, 2026-12-28)

The ZIP above was unpacked into a new directory and loaded into Chrome 159
in a **throw-away profile** (a separate `--user-data-dir`; the user's own
Chrome profile and installed extensions were not touched). Chrome 159 ignores
`--load-extension`, so the build was installed with the DevTools protocol
method `Extensions.loadUnpacked`. The retired address was blocked at the DNS
layer (a resolver rule) and the whole browser's network log was inspected
afterwards.

| Check | Result |
| --- | --- |
| Chrome loads the unpacked v0.3.1 build | PASS: enabled, no manifest errors, no install warnings; host access only `api.github.com` and `github.com` (content script). `chrome.runtime.getManifest()` equals the expected permissions, host permissions and CSP. |
| Options page | PASS: unavailable notice, status "disconnected", Connect GitHub disabled. |
| Side Panel (public Vite + React repository) | PASS: analysis renders; stack React + Vite, npm; build plan; deployment section ("Not detected"); preview target selector. |
| Branch selection (fixture with several branches) | PASS: choosing another branch re-analyzes at that branch's commit (`759e7c5` → `e10b081` on the full-stack fixture). |
| GitHub theme sync | PASS: changing the GitHub page theme (visible tab) switches the panel `light` → `dark`. |
| Service-unavailable notice | PASS: shown; Build preview disabled; no Connect GitHub button; no full-stack controls. |
| Console and CSP | PASS: 0 errors/warnings and 0 CSP violations on the Side Panel, the options page and the GitHub page; Chrome's extension error list empty. |
| Side Panel network | PASS: only its own origin and `api.github.com`. |
| Retired address | PASS: 0 requests and 0 DNS lookups in the NetLog of the whole browser (about 240,000 events, service worker included). A positive control (an unrelated dummy name under the same blocked suffix) is detected by the same check. |
| Reference: shipped v0.3.0 in the same harness | Loads with the legacy host permission as expected; also performs no request on page load. |

Limits and findings you should know:

- **The Peephole control does not appear on the logged-out GitHub page, and
  it does not in the shipped v0.3.0 either.** The content script mounts only
  next to the signed-in Watch/Star/Fork labels (`Watch: …`, `Star owner/repo`,
  `Fork owner/repo`); the logged-out header has `You must be signed in to …`
  labels. This is existing behavior unrelated to SEC-01/02, and no GitHub
  login was used. To exercise the mount and click path anyway, the test
  **simulated** the signed-in labels on the page DOM: the control mounted and
  a real mouse click bound the Side Panel to the repository. Behavior on a
  genuinely signed-in page was **not** tested.
- The Side Panel was opened as a normal tab with the exact URL the extension
  builds; the docked Side Panel was not driven (headless Chrome).
- The theme observer is frame-scheduled, so it only reacts in a visible tab
  (normal browser behavior); the test brought the GitHub tab to the front.
- Anonymous GitHub API requests share a 60/hour quota, which is why the
  full-stack fixture and the Vite + React fixture were checked in separate
  runs.
- The run's logs, screenshots, network logs and scripts are kept by the
  maintainer outside the repository, with SHA-256 checksums.

### Manual pre-submission checklist

The full procedure (dedicated test profile, signed-in GitHub page, docked Side
Panel, expected result for each step) is in
[V0_3_1_MANUAL_ACCEPTANCE.md](V0_3_1_MANUAL_ACCEPTANCE.md). In short, repeat
these once by hand with a signed-in GitHub session for the control itself:

1. `chrome://extensions` → Developer mode → Load unpacked the public build:
   no error is listed for the manifest or the CSP; the permission list shows
   only the Side Panel, storage and GitHub access.
2. Open a public repository on GitHub, click Peephole: analysis loads; Build
   preview is disabled with the unavailable message; there is no Connect
   GitHub button; Options shows the same message.
3. DevTools → Network on the Side Panel and the service worker: requests go
   only to `api.github.com`.
4. Record the final ZIP SHA-256 once more before upload.

## Privacy policy review (SEC-03A)

Reviewed against the earlier `PRIVACY.md` (effective October 18, 2026) and the
two situations that exist at the same time: **installed v0.3.0 copies** that
still behave as described, and **data the former service may still hold**.

The findings below were the input to the policy change above; items 1–7 are
now handled in `PRIVACY.md` as described in the last column, and item 8 is
deliberately not cited in the policy.

| # | Finding in the earlier text | Why it needs attention | Handling |
| --- | --- | --- | --- |
| 1 | It describes a running service in the present tense ("builds … in an isolated Peephole preview service", "The production service stores …", "communicates with … the production Peephole service"). | The hosting account is closed and the service is not operated. | Add the "Service status" section proposed above and scope those sections to versions up to 0.3.0. |
| 2 | v0.3.0 stays installed and published until v0.3.1 is live. Using sign-in or a preview there still sends data to the old address. | The policy calls that destination "the Peephole server". Its current operator is not known. | Say that older versions may contact an address the maintainers no longer operate, that users should update, and that they should not use sign-in or previews in older versions. Do not state that the address is, or is not, controlled by anyone. |
| 3 | Retention: expiry "controls access … not deletion"; log, backup and infrastructure retention "depends on production operations". | The maintainers cannot reach the infrastructure, so they cannot delete or inspect anything. | Replace deletion promises with a factual statement that the maintainers no longer have access. Do not write that data was deleted. |
| 4 | "Your choices" offers deletion requests through a GitHub issue. | The maintainers cannot act on them. | Remove the promise. Point users to what they can do themselves: revoke the Peephole GitHub App under GitHub → Settings → Applications, and uninstall or update the extension. |
| 5 | Data categories held by the former service (per the current implementation): the numeric GitHub user ID as `github:<id>`, repository/commit/job and artifact records, a hashed IP-based quota scope. The OAuth access token was not persisted and M12 configuration values were kept in memory only. | These are what could remain, and also what could not. | Keep the factual list, labelled as "the former service", so users can judge the exposure; do not overstate or understate it. |
| 6 | "Data sharing" names AWS as the hosting provider. | Still true historically. | Mark as past tense for the former service. |
| 7 | The listing links to `…/blob/main/PRIVACY.md`. | Any edit goes live when it reaches `main`, not when the extension is published. | Merge the policy change before (or together with) the Dashboard submission, and update the effective date then. |
| 8 | AWS told the owner the closed account's resources may be permanently deleted after a stated date (2027-02-12, as reported by the owner; not verified here). | A deletion date is not evidence of deletion. | Do not cite it as a retention schedule in the policy. |

Nothing here changes the extension.

## Release target and rebuild check

The product code of v0.3.1 is the code of commit `465194c`; every later commit
on the branch changes documentation only (`git diff --name-only 465194c HEAD`
lists only `docs/` and `PRIVACY.md`). The release commit is the commit that
`main` points at after PR #73 is merged. Before tagging and before uploading to
the Chrome Web Store:

1. On that commit run `npm ci`, then `npm run zip:public`.
2. The ZIP's SHA-256 must equal
   `5116c07d8cf70fe1ae2850b8a903c2669a3fd8458f55e3520b410d016a0a208a` (the
   build is reproducible and documentation does not enter the package). A
   different hash means the code differs from what was verified: stop and
   investigate.
3. Tag `v0.3.1` on that commit and attach that ZIP to the GitHub Release.
