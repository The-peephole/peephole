# Peephole Privacy Policy

Effective date: December 28, 2026

Peephole is a Chrome extension that analyzes public GitHub repositories so that
you can inspect their technology stack, structure, and deployment information
before cloning them. Peephole does not use analytics, advertising, or tracking
services, and it does not sell user data.

## Service status and versions

**Version 0.3.1 and later.** The hosted Peephole preview service is no longer
operated. Version 0.3.1 and later have no sign-in and make no connection to
any Peephole server. They read public repository data directly from GitHub in
your browser and keep only user-interface state in browser session storage.
Remote previews and **Connect GitHub** are temporarily unavailable in these
versions. Repository analysis is unchanged.

**Versions up to 0.3.0.** Earlier versions could, when you chose **Connect
GitHub** or requested a preview, send data to a Peephole preview service, as
described in the sections below. That service is no longer operated by the
maintainers, the older versions still contain its web address, and the
maintainers cannot confirm who operates anything at that address today. If you
have an older version, update the extension to the latest version (Chrome
normally does this automatically; you can check at `chrome://extensions`), and
do not use **Connect GitHub** or request a preview in an older version.

**Data of the former service.** The maintainers no longer have access to the
infrastructure that hosted the former service. Whether data it stored still
exists has not been confirmed. See "Data held by the former preview service"
below.

The sections on GitHub authentication, preview and build data, full-stack
preview, configuration values, and server-side storage describe versions up to
0.3.0 and the former service. They are kept so that people who used those
versions can see what was handled. Some features described below exist only in
some of those versions.

## Data Peephole accesses

When you visit a GitHub repository page, the extension reads the page URL and a
small amount of visible repository-header metadata to identify the repository.
It does not read unrelated pages or your general browser history.

For public-repository analysis, the extension requests public information from
GitHub, including:

- the repository owner, name, numeric repository ID, default branch, commit
  SHA, public/private flag, and declared homepage;
- names, paths, types, and sizes of selected files in the repository root;
- bounded contents of selected public project files, such as `package.json`,
  `README.md`, lockfile/configuration indicators, Vite configuration, and
  example environment-variable templates; and
- depending on the installed version, the additional public repository data
  described below.

**Branch discovery.** Newer versions may list up to 100 of the repository's
public branch names, together with each branch's current commit, through the
GitHub API so that you can choose a branch. A selected branch is always
resolved to one exact commit before Peephole analyzes or previews it. Branch
names are public repository metadata. Peephole does not treat them as
credentials and does not store them persistently.

**Repository structure.** In newer versions, analysis is not limited to the
repository root. To find candidate project directories, Peephole may read a
bounded number of public directory listings (names, paths, types, and sizes)
and a bounded set of selected public files under those candidate paths, such as
nested `package.json` files, lockfile indicators, and example
environment-variable templates. The number of listings and files, and the
total bytes read, are capped. From example environment-variable templates,
Peephole uses only the variable _names_. It does not keep or display template
values, and it never reads real `.env` files.

**Deployment evidence.** Newer versions may query the repository's public
GitHub Deployments, and a bounded number of their status records, to show
confirmed deployment evidence. Peephole keeps only bounded fields: the
deployment ID, ref, commit, environment name and production flag, status
state, environment URL, and timestamps. A deployment URL is shown to you as a
link. Peephole does not fetch, crawl, or embed it.

**GitHub theme.** To match the Side Panel to the GitHub page, newer versions
read a bounded snapshot of the page's computed GitHub/Primer theme colors: the
light or dark scheme plus a fixed set of color values. This snapshot is local
user-interface state, not a credential or analytics. It is not sent to the
Peephole service.

Peephole rejects private repositories. It does not use your GitHub OAuth
credential to fetch repository contents.

## GitHub authentication

_Versions up to 0.3.0 and the former service only. Version 0.3.1 and later have
no sign-in._

In those versions, building a preview required you to choose **Connect
GitHub**. Peephole used a GitHub App OAuth flow to verify your identity. During
that flow:

- the extension and Peephole server handle a short-lived authorization code,
  signed state, and PKCE verifier;
- the Peephole server exchanges the code with GitHub and temporarily handles
  the resulting GitHub OAuth access token;
- the server sends that token to GitHub's `/user` API only to obtain your
  numeric GitHub user ID; and
- Peephole uses the resulting identifier in the form `github:<numeric-id>` as
  the requester identity for preview jobs and quotas.

According to the server implementation, the GitHub OAuth access token was not
persisted, and it was not returned to or stored by the extension.

After identity verification, the server issues a signed Peephole session that
normally expires after 30 minutes. The extension stores that session token and
its expiry in `browser.storage.session`, not persistent local storage. Signing
out removes it. Peephole also removes the legacy personal-access-token storage
key used by older builds.

## Preview and build data

_Versions up to 0.3.0 and the former service only. Version 0.3.1 and later
cannot request previews._

When you request a preview, the extension sends the public repository ID,
owner, name, exact commit SHA, and preview contract version to the Peephole
API. In newer versions, if you explicitly select a supported frontend target
within the repository, the request also includes that target's repository
path (its `sourceRoot`). The extension never sends a build command or plan.
The server independently validates the requested target and resolves the
build plan from the referenced public repository before creating the job. It
accepts only a bounded, validated repository-relative path, not an arbitrary
filesystem path or command. The worker then
downloads the selected public commit and runs the supported build inside a
resource-limited gVisor sandbox.

Preview processing creates job and build records that can include:

- the requester identifier described above;
- repository and commit identifiers;
- the build plan, cache key and cache result;
- job status, timestamps, expiry, idempotency metadata, attempt/lease metadata,
  and error code or message; and
- artifact identifiers and time-limited artifact URLs.

The service also uses the connecting IP address for abuse prevention and
per-IP quotas. The PostgreSQL quota table stores a SHA-256 hash of the IP-based
scope rather than the plain IP address. Network infrastructure may still
process IP addresses as part of delivering requests.

Successful builds produce static HTML, JavaScript, CSS, images, and other
public-repository build output. Artifacts are made available through a
time-limited HTTPS URL. Anyone who receives a valid artifact URL may be able to
view it until it expires, so do not share the URL unnecessarily.

## Full-stack preview

_Versions up to 0.3.0 and the former service only. Version 0.3.1 and later have
no full-stack preview._

Newer versions may offer a full-stack preview for a narrow supported shape: a
Vite + React frontend and an Express backend using npm in the same public
repository. It runs only when you choose **Run full-stack preview**, and it
requires the same **Connect GitHub** session as a static preview.

**What the extension sends.** The request contains the public repository ID,
owner, name, exact commit SHA, the selected frontend and backend repository
paths, and, if you entered any, the configuration name/value pairs described
below. As for static previews, the extension never sends a command or plan;
the server re-derives the plan from the public repository at that commit.

**How it runs.** The server builds the frontend and starts the backend
process in a separate gVisor sandbox. The backend cannot open outbound
network connections, except to its own temporary database when one is
provided. Requests to `/api` on the preview's HTTPS address are forwarded to
that backend. The full-stack preview record stores the requester identifier,
repository, commit, target paths, status, preview URL, timing, idempotency,
and error information, like a static preview job.

**Who can reach it.** Like a static artifact, the full-stack preview address
is not limited to you. Anyone who has a valid preview URL can load the
frontend and call the backend's `/api` routes until the preview stops or
expires. The backend is the repository's own code, so what it returns is
controlled by that code.

**Server-generated values.** For a backend that declares them, the server may
generate random values for exactly four names (`JWT_SECRET`,
`SESSION_SECRET`, `COOKIE_SECRET`, `CSRF_SECRET`) and give them to that
backend process. They are created by Peephole, not taken from you, and are
not shown to you.

**Temporary PostgreSQL database.** If the backend declares a PostgreSQL `pg`
dependency and `DATABASE_URL`, the server creates one temporary database and
database user for that preview on the Peephole host and gives the connection
details only to that backend process. You never enter database credentials.
Anything the backend, or a visitor using the preview, stores in that database
belongs to that preview. Stopping the preview, expiry, or failure drops the
database and its user. After a server crash, leftover temporary databases are
removed during startup before the service accepts requests.

### Configuration values you enter

When a backend declares environment-variable names in a public
`.env.example`-style template, newer versions may show text fields for some of
those names so that you can supply **non-sensitive** configuration, such as a
display message or a feature mode. Peephole accepts input only for names that
do not look like secrets, credentials, database settings, network addresses,
or browser-public build variables. Names such as API keys, passwords, tokens,
and URLs are never given an input field. Each value is limited to 1,024 bytes
and all values together to 6,144 bytes.

These values are **not kept confidential from the preview**:

- they are given to the repository's own backend code, which can read them
  and may return them to anyone who opens the preview URL;
- before you can run the preview, the Side Panel asks you to confirm that you
  understand this; and
- Peephole cannot tell whether text you type into an allowed field is a
  secret. Do not enter API keys, passwords, tokens, or personal information.

How the current implementation handles them:

- **In the browser**, values stay in the Side Panel page's memory while you
  type. They are not written to extension storage. They are cleared when the
  server accepts the preview, and when you change the repository, commit, or
  selected target.
- **In transit**, they are sent over HTTPS in the full-stack preview request.
- **On the server**, they are held in the Peephole service's process memory
  until the backend starts. They are not written to Peephole's database, job
  queue, or idempotency record. When the backend starts, they are written to a
  memory-backed (tmpfs) file and passed to that backend process only. The
  file is removed when the backend stops, and leftover files are removed by
  periodic and startup cleanup.
- **Unused values** are discarded when the preview is cancelled or fails, and
  otherwise expire after the provisioning period. A server restart before the
  backend starts discards them; the preview then fails and asks you to enter
  them again.
- **Logs.** Peephole's code does not write these values to its application
  logs or error messages; errors name the variable, not its value. Peephole
  does not record the backend process's own output.

These describe the implementation of the former service; they are not a guarantee that a
value can never be exposed. In particular, the repository's code, anyone with
the preview URL, and your own browser profile (including other extensions or
developer tools with access to the page) may be able to see what you enter.

## Local and server-side storage

Version 0.3.1 and later store no Peephole session and no preview state; they
remove a Peephole session left in `browser.storage.session` by an older
version. The remainder of this section describes versions up to 0.3.0.

The extension keeps repository analysis, branch, deployment, and metadata
caches in the extension background process's memory. It does not persist those
caches. The only authentication credential stored by the extension is the
short-lived Peephole session in `browser.storage.session`. Newer versions also
store the GitHub theme snapshot described above in `browser.storage.session`,
keyed by browser tab. That snapshot is user-interface state, not a credential,
and the browser clears session storage when the browser session ends.
Versions with full-stack preview also keep, per browser tab, a snapshot of an
accepted full-stack preview in `browser.storage.session`: the analysis of the
selected public repository target and the preview's ID, target paths, status,
URL, error, and timestamps. This lets you stop or reopen the preview after the
panel reloads. It does not include configuration values, the request, or the
Peephole session.

The former production service stored preview job, full-stack preview, queue,
cache, quota, and artifact authorization metadata in PostgreSQL, and generated
static artifacts on its host. Temporary source archives, workspaces,
containers, and network resources were job resources that the implementation
cleaned up after execution, with ownership-aware recovery for interrupted jobs.

## Retention

For the former service, the implementation provided the following operational
expiration boundaries:

- signed OAuth state normally expires after 10 minutes;
- Peephole access sessions normally expire after 30 minutes;
- active preview jobs initially have a 15-minute execution expiry; and
- full-stack previews are time-limited; stopping or expiry ends the backend
  and removes its temporary database, configuration file, and sandbox
  resources;
- ready preview artifacts and their artifact authorization are normally valid for up to
  60 minutes. Expired artifact files and authorization metadata are processed
  by periodic maintenance; unsigned orphan artifact directories use a two-hour
  cleanup grace period.

Expiration controls access and job state, but it is not the same as deletion of
every database row. The implementation did not establish an automatic deletion
schedule for all historical job, cache, quota, and cancelled queue records.
Those records could remain until operational deletion. Server journal,
reverse-proxy access-log, backup, and infrastructure-log retention was also not
defined by the application repository and depended on production operations.
Because the maintainers can no longer access that infrastructure, no deletion
schedule can be established or confirmed.

## Data held by the former preview service

Versions up to 0.3.0 connected to a hosting account that the maintainers no
longer have access to. The maintainers therefore cannot inspect, export, or
delete anything the former service stored. **Whether that data still exists,
or whether the hosting provider or anyone else has deleted it, has not been
confirmed, and this policy does not claim either.**

Based on how the service was implemented, the following could have been held:

- the numeric GitHub user ID, in the form `github:<id>`, used as the requester
  identity of preview jobs and quotas;
- repository, commit, preview job, and artifact records, including
  time-limited artifact addresses;
- a hash of an IP-based scope used for abuse quotas, and IP addresses
  processed by network infrastructure and logs; and
- server logs and backups, whose retention was never defined.

According to the implementation, the GitHub OAuth access token was not
persisted, and values typed into configuration fields were kept in the
service's memory only and were not written to its database. These statements
describe the implementation. They are not a verified inventory of what exists.

## Data sharing and service providers

Version 0.3.1 and later request public repository data from GitHub directly
from your browser, so GitHub receives those requests, including your IP
address, as it would from any browser. They send nothing to a Peephole server.

For versions up to 0.3.0 and the former service, data could be processed by:

- **GitHub**, for OAuth identity verification, public repository API requests,
  and downloading a public commit archive;
- **package registries and package hosts referenced by the public project**,
  when the isolated install step downloaded dependencies; and
- **hosting and network infrastructure providers**, which included AWS, to
  operate the Peephole API, database, worker, and artifact delivery.

Repository-controlled install scripts ran without extension privileges in an
isolated sandbox. They could access the public repository files and bounded
public-Internet egress during installation, so a repository's own script could
contact an external public service. The former service blocked sandbox access
to host, private, link-local, metadata, and other sandbox networks, but it did
not operate an authenticated package proxy.

Peephole does not transfer data to advertising platforms or data brokers and
does not use it for personalized advertising, lending, or credit decisions.
Humans do not read user data except with specific user consent for support,
when necessary for security or abuse investigation, when required by law, or
when data has been aggregated and anonymized for permitted internal operations.

Peephole's use and transfer of information received from Google APIs adheres to
the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/user-data),
including the Limited Use requirements.

## Security

The extension communicates with GitHub over HTTPS. Versions up to 0.3.0 also
communicated with the former Peephole service over HTTPS; that OAuth flow used
signed, expiring state and PKCE, the former service ran untrusted repository
code in a gVisor sandbox with network, memory, time, and disk controls, and
preview artifacts were served from a separate origin without extension
privileges.

No system can guarantee absolute security. Do not use Peephole with a
repository that contains confidential information; Peephole is designed only
for public repositories.

## Your choices

You can use public repository analysis without connecting any GitHub identity.
Version 0.3.1 and later have no sign-in. You can uninstall the extension to
remove its browser storage.

If you used **Connect GitHub** in a version up to 0.3.0, you may have
authorized the Peephole GitHub App. You can review and revoke that
authorization yourself in GitHub under Settings → Applications → Authorized
GitHub Apps. Revoking it, disconnecting in the extension, or uninstalling does
not delete anything the former service may have kept, and the maintainers
cannot access it.

To ask a privacy question, open an issue at
[github.com/The-peephole/peephole/issues](https://github.com/The-peephole/peephole/issues).
Do not include credentials, session tokens, private information, or database
connection details in a public issue. Because the maintainers cannot access
the former service's data, this policy does not promise that a request to
delete that data can be carried out or verified.

## Children's data

Peephole is a developer tool and is not directed to children under 13. We do
not knowingly collect children's personal information.

## Changes to this policy

We may update this policy when Peephole's behavior or operational practices
change, including if a hosted service is operated again. Material changes will
be published in this repository with a revised effective date.
