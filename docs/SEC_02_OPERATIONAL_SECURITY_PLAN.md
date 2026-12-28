# SEC-02 — Credential retirement plan for the retired production service

Status: **PLAN ONLY. Nothing in this document has been executed.** No GitHub
App setting, token, secret or AWS resource was changed, and no request was made
to the retired address. Every change below needs the owner's explicit approval
and is made by the owner in the provider's own interface.

The plan is deliberately conservative about what is known. It does not claim
that any credential was exposed. The hosting account is closed, so the
maintainers cannot inspect the server; credentials that lived only there are
treated as "cannot be proven unused" and are retired only where that is safe.

Related: [SEC_01_LEGACY_ORIGIN_RETIREMENT.md](SEC_01_LEGACY_ORIGIN_RETIREMENT.md),
[RELEASE_V0.3.1.md](RELEASE_V0.3.1.md),
[V0_3_1_MANUAL_ACCEPTANCE.md](V0_3_1_MANUAL_ACCEPTANCE.md).

## 1. What could and could not be read (SEC-03B, read-only)

Credential values were never read or printed.

| Question | How it was checked | Result |
| --- | --- | --- |
| Who can manage it? | The maintainer's signed-in GitHub account (`gh`, token not printed) | The account is a user and an **active admin of the `The-peephole` organization**, so it can manage organization-owned Apps. |
| Which Apps are installed on the organization? | `GET /orgs/The-peephole/installations` | Two, both unrelated to Peephole's sign-in: `claude` and `chatgpt-codex-connector`. The Peephole GitHub App is **not** an installed App (it is used only for user authorization, so this is expected). They must not be touched. |
| Slug, ID and owner of the Peephole GitHub App | Public lookup of likely slugs; search of 14,574 local text files (repository and restored operational records) | **Not found.** No local record of the slug, Client ID or owner exists. UNKNOWN. |
| Callback URL list, retired callback, local-development callbacks | App settings can be read through the API only with the App's own signed credential, which is not available and must not be used | **UNKNOWN.** The production callback value is not recorded locally either; only its form (`…/v1/auth/github/callback`) is. |
| Client Secrets: count, creation dates, last use | Same as above | **UNKNOWN.** |
| Whether the App is shared with another project | Same as above | **UNKNOWN.** |
| The server GitHub token and the Gateway token | GitHub has no API that lists a user's personal access tokens | **UNKNOWN.** Not identifiable without the owner's token list. |

So the owner must read the App settings and the token list directly. Section 4
says exactly what to look at and record.

## 2. Classification

Classes: **KEEP**; **RETIRABLE** (used only by the retired production
environment); **REISSUE** (needed again later, so replace rather than delete);
**HOLD** (shared use not confirmed, so no change yet).

| # | Item | Class | Rule |
| --- | --- | --- | --- |
| 1 | Callback URL entry that points at the retired production address | **RETIRABLE** (priority 1) | Remove this one entry once its host is confirmed to be the retired address. |
| 2 | Callback URL entries for local development | **KEEP** | Needed for the local sign-in flow. |
| 3 | The GitHub App itself, its Client ID, its installations and users' authorizations | **KEEP** | Not deleted, not uninstalled; do not use "Revoke all user tokens", visibility or ownership changes. |
| 4 | Client Secret(s) | **HOLD** until section 4 is done | If a secret is used only by the retired server, it is RETIRABLE: delete it and **do not create a new one**. If the same secret is also in the maintainer's local development files, it is REISSUE: replace it when local sign-in is next needed, not now. If it cannot be told apart, keep it. |
| 5 | GitHub App private key(s) | **RETIRABLE** if the key list shows none in use | The documentation says the server did not use installation tokens. Delete only a key that has no use recorded. |
| 6 | `PEEPHOLE_GITHUB_TOKEN` (server GitHub reads) | **HOLD** | May be a personal token used by other tools. Retire only if its name and last-use show it was dedicated to Peephole. |
| 7 | `PEEPHOLE_GITHUB_GATEWAY_TOKEN` | **RETIRABLE** if it exists | The documentation calls it a dedicated scope-less classic token; the gateway defaulted to off and it may never have been created. Confirm the token's name first. |
| 8 | OAuth state and session signing secrets | **KEEP** (nothing to do) | Existed only in the server environment; no provider setting exists. Generate new ones for any future deployment. |
| 9 | Database URL and tenant role passwords | **HOLD** | Server-local. Act only if the same password was reused somewhere. |
| 10 | AWS access keys / CLI profile on the workstation | **HOLD** | Contents were not inspected. If the account is reactivated, deactivate and delete; otherwise nothing to do. |
| 11 | Local `.env.local` files and tool settings inside the encrypted archive of the old PC | **HOLD** | Not opened. Update them only after items 4 and 6 are decided. |
| 12 | Chrome Web Store account, extension ID | **KEEP** | Unrelated to the server. |
| 13 | The organization's other installed Apps (`claude`, `chatgpt-codex-connector`) and the maintainer's own `gh` login | **KEEP** | Out of scope; never revoke as part of this plan. |

Never create a new secret just to replace one that is being retired. A new
secret is issued only when a working sign-in is actually going to be used again.

## 3. Change requests (each needs approval; none executed)

| ID | Target | Change | Impact | Rollback | Verify afterwards |
| --- | --- | --- | --- | --- | --- |
| CR-1 | The Peephole GitHub App → General → Callback URL list | Remove only the entry whose host is the retired address. Keep every other entry. If the list would become empty and GitHub does not allow that (UNKNOWN), keep one local-development entry. | Sign-in through the retired address can no longer complete. Local sign-in is unaffected. | Add the entry back. | The list no longer contains the retired host; nothing else changed. |
| CR-2 | Same App → Client secrets | Only if section 4 shows a secret used solely by the retired server: delete it. No replacement is created. | The retired server could no longer exchange sign-in codes with it (it cannot run anyway). | Not restorable; a new secret can be issued if needed. | The secret no longer appears; local sign-in unchanged. |
| CR-3 | Same App → Private keys | Only if a key has no recorded use: delete it. | None for current features. | Not restorable; can be issued again. | Key list. |
| CR-4 | Personal access token list → the Gateway token | If the token exists and its name shows it is the Peephole gateway token: revoke. | None for other tools (scope-less token). | Not restorable. | Token list. |
| CR-5 | Personal access token list → the server GitHub token | Only after its name, scopes and last use show it is dedicated to Peephole: revoke. Otherwise **do nothing**. | If shared, revoking breaks unrelated tools. | Not restorable. | Other tools still work. |

Order: CR-1 first, then the rest as the evidence allows. CR-1 is independent of
all secrets and has the smallest impact.

## 4. Read-only review for the owner (record, do not change)

Record in the private operational record, not in this repository:

1. Find the App. Look in both places: the organization (`github.com` →
   `The-peephole` → Settings → Developer settings → GitHub Apps) and the
   personal account (Settings → Developer settings → GitHub Apps). Note which
   one owns the Peephole App, its slug and its Client ID.
2. Open **General** and note, without copying any secret:
   - every Callback URL and its host (which one is the retired address; which
     are `127.0.0.1`/local);
   - the Client secrets list: how many, created date, last used;
   - the Private keys list: how many, created date, last used;
   - whether "Request user authorization (OAuth) during installation" and
     "Expire user authorization tokens" are on;
   - where the App can be installed.
3. Open **Advanced** and note recent deliveries, if any.
4. Open Settings → Developer settings → **Personal access tokens** (classic and
   fine-grained): note each token's name, scopes and last-used date. Identify
   the two used by Peephole by name or by last-use; if neither can be
   identified, treat them as HOLD.
5. Decide whether the same App or tokens are used by another project or tool
   (for example other repositories, CI, or local tools) before approving any
   change request.

For future assistance: share only names, counts, dates and Callback hosts, never
secret values.

## 5. Must not be done as part of this plan
Deleting or transferring the GitHub App; uninstalling Apps; "Revoke all user
tokens"; revoking the maintainer's own `gh` login or other personal
credentials in bulk; touching the Chrome Web Store account; creating a secret
that nothing will use.

## 6. Open questions
- Which account owns the App, and which callbacks, secrets and keys it holds.
- Whether the App or any token is shared with another project.
- Whether GitHub accepts an App with no callback URL.
- Whether the encrypted archive of the old PC holds copies of any of these.
