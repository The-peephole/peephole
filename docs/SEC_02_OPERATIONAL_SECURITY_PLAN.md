# SEC-02 — Operational security plan for the retired production service

Status: **PLAN ONLY. Nothing in this document has been executed.** No GitHub
App setting, token, secret or AWS resource was changed, opened or tested, and
no request was made to the retired address. Every action needs the owner's
explicit approval and is performed by the owner in the provider's UI.

This plan is deliberately conservative about what is known. It does not claim
that any credential was exposed or that the old address was reassigned.
Because the hosting account is closed and unreachable, the maintainers cannot
inspect the server, so the plan treats credentials that lived only on that
server as "cannot be proven unused" and retires them where it is safe to do so.

Related: [SEC_01_LEGACY_ORIGIN_RETIREMENT.md](SEC_01_LEGACY_ORIGIN_RETIREMENT.md),
[RELEASE_V0.3.1.md](RELEASE_V0.3.1.md).

## 1. Credential inventory and blast radius

Sources: `.env.example`, `docs/GITHUB_APP_AUTH.md`,
`docs/GITHUB_API_REQUEST_OPTIMIZATION.md`, local restore notes. Values were
never read or printed.

The rule for every row: **identify the credential first, check what else uses
it, and only then revoke.** A revoke that is wrong is more damaging than a
credential left alone for a few more days, because several of these may be
shared with other projects or with the owner's own tooling.

| # | Credential / setting | Where it lived | Could it be shared? | Planned action | Check before acting | Collateral if wrong |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | GitHub App **Callback URL** (expected to be the retired Preview API's `/v1/auth/github/callback`; inferred from `.env.example`, **verify**) | GitHub App settings of the Peephole App | Only if the App itself is shared; GitHub lets one App hold several callback URLs | Remove only the entry that points at the retired host. Keep entries used for local development. | Open the App settings and read the whole list; confirm which App it is. | Removing a local-dev callback breaks local sign-in only. |
| 2 | GitHub App **Client Secret** (`PEEPHOLE_GITHUB_APP_CLIENT_SECRET`) | Server environment; likely also in local `.env.local` files | Possibly copied into local dev `.env.local` (three files existed in the old PC backup, inside the encrypted archive) | Generate a new secret, then delete the old one. Update local `.env.local` files that really use this App. | Confirm no other deployment uses the same App. | Local sign-in stops until `.env.local` is updated. |
| 3 | GitHub App **private key(s)** | GitHub App settings | The docs say the server does not use installation tokens; a key may exist anyway | List the keys in the App settings; delete a key only if it has no known consumer. | Check "last used" for each key. | A used key would stop working. |
| 4 | `PEEPHOLE_GITHUB_TOKEN` (server GitHub reads) | Server environment | **Yes, possibly.** The docs allow a fine-grained or a classic PAT; it may be a personal token also used by other tools | Find which token it is (name, creation date, last-used, scopes). Revoke only if it is dedicated to Peephole. If it is shared, replace it in the other consumers first, or leave it and note the decision. | GitHub → Settings → Developer settings → tokens: name/notes, "last used". Do not revoke the token behind the `gh` login on the workstation. | Revoking a shared PAT breaks unrelated tools. |
| 5 | `PEEPHOLE_GITHUB_GATEWAY_TOKEN` | Server environment (gateway default OFF; may never have been created) | The docs call it dedicated, scope-less classic PAT | If it exists, revoke it. | Confirm the name/purpose in the token list. | Low; scope-less token reads public data only. |
| 6 | `PEEPHOLE_GITHUB_OAUTH_STATE_SECRET`, `PEEPHOLE_SESSION_SIGNING_SECRET` | Server environment only | No external verifier exists | No provider action possible. Treat as retired. Generate new values for any future deployment. | None | None |
| 7 | `PEEPHOLE_DATABASE_URL` and the temporary-database roles | Server-local PostgreSQL | Only if the same password was reused elsewhere | None if the password was unique. If reused anywhere, change it there. | Owner's password manager. | — |
| 8 | AWS access keys / CLI profile and the account's remaining resources | Workstation (`~/.aws` exists; contents not inspected) and the closed account | Possibly other projects use the same profile | When the account is reactivated or still honors the key, deactivate then delete the key. Otherwise nothing to do. Do not paste keys into any tool. | Inspect the profile names locally, not the values. | A key used by another project would stop working. |
| 9 | Local `.env.local` files and `.claude/settings.local.json` (inside the encrypted archive in the old PC backup) | Workstation backup | They may contain the values above | Do not decrypt automatically. After items 2 and 4 are decided, the owner updates them. | The owner opens the archive deliberately. | — |
| 10 | Chrome Web Store account, extension ID, signing | Google / Chrome Web Store | Unrelated to the server | **No action.** Not touched by this plan. | — | — |

Explicitly **out of scope** and must not be revoked as part of this plan: the
workstation's `gh` login, any token or key belonging to other projects, the
Chrome Web Store account, GitHub accounts and the repositories.

## 2. Proposed sequence (each step needs approval)

1. **Read-only review (no change).** The owner opens the GitHub App settings
   and the personal access token list and records, for items 1–5, the current
   state: callback URLs, secret/key creation and last-used dates, token names
   and last-used dates. This is also the evidence for any suspicious use: the
   GitHub security/audit logs and the tokens' "last used" fields show whether
   anything unexpected happened. Absence of anomalies is not proof of absence.
2. **Decide shared or dedicated** for item 4 and item 8 with that evidence.
3. **Remove the retired Callback URL** (item 1). If GitHub rejects an empty
   list for this App (UNKNOWN), keep one local-development callback or
   suspend the App instead.
4. **Rotate the Client Secret** (item 2) and update local `.env.local` files
   that use it.
5. **Revoke dedicated tokens** (items 4 if dedicated, 5) and delete unused
   keys (item 3).
6. **AWS** (item 8): only if access to the account is regained; nothing else.
7. **Record** what was done (dates, which items, who) in the private
   operational record, not in this repository.

Order matters: removing the Callback URL first closes the path where GitHub
could redirect an authorization code to the retired host. Rotating the secret
second makes any copy of the old secret useless.

## 3. Verification after each step (by the owner)

- The Callback list no longer contains the retired host.
- The old Client Secret is no longer listed; local sign-in works with the new
  one (or fails predictably until `.env.local` is updated).
- Revoked tokens show as removed; unrelated tools (`gh`, CI, other services)
  still work.
- No other App, repository or token setting changed (compare with the
  step-1 record).

## 4. Rollback and risk notes

- GitHub secrets and tokens cannot be restored once deleted; they can only be
  issued again. That is why shared credentials are identified before any
  deletion.
- The consequences of a wrong Callback removal are limited to sign-in for
  local development, which can be re-added.
- Chrome extension users are protected by publishing v0.3.1, not by these
  steps; until they update, v0.3.0 keeps its old behavior.

## 5. Open questions (UNKNOWN today)

- Which callback URLs, secrets and keys the App currently holds.
- Whether `PEEPHOLE_GITHUB_TOKEN` is dedicated or a personal token used
  elsewhere, and whether the gateway token was ever created.
- Whether the old PC's encrypted archive contains copies of these values.
- Whether GitHub allows this App to exist with no callback URL.
