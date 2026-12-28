# v0.3.1 manual browser acceptance

Purpose: verify by hand what the automated browser run could not (see
[RELEASE_V0.3.1.md](RELEASE_V0.3.1.md), "Browser acceptance"):

- the Peephole control on a **really signed-in** GitHub page;
- the **docked** Chrome Side Panel;
- the unavailable notice, disabled Preview and absent sign-in in that real panel.

The automated run already covered: manifest loading, the options page, analysis,
stack detection, branch selection, theme sync, console/CSP, and the absence of any
request to the retired address (whole-browser network log).

## Rules

- Use a **dedicated test profile**. Never load the build into your everyday
  Chrome profile and do not enable Chrome sync in the test profile.
- **You** sign in to GitHub, in that profile, yourself. A separate test GitHub
  account is preferable. Nobody else types your credentials or 2FA code.
- Do **not** install the old v0.3.0 in this profile and do not use a Peephole
  "Connect GitHub" button of any older version.
- Do not contact the retired address. The launcher below also makes it
  unresolvable in that browser instance.

## 1. Prepare

The maintainer keeps a small launcher script with the release evidence
(outside this repository). Run it from a PowerShell window. It verifies the
ZIP's SHA-256 (`5116c07d8cf70fe1ae2850b8a903c2669a3fd8458f55e3520b410d016a0a208a`),
extracts it into a new empty folder, and starts Chrome with a new dedicated
profile on `chrome://extensions`. It prints the folder to load. It opens no
debugging port.

Without the script, do the same by hand: check the hash, extract the ZIP into a
new empty folder, and start Chrome with
`--user-data-dir=<a new empty folder> chrome://extensions`.

## 2. Load the build

1. In the new Chrome window open `chrome://extensions`, switch **Developer
   mode** on, click **Load unpacked**, and choose the folder the launcher
   printed.
2. Expected: the card "Peephole 0.3.1" appears, no **Errors** button, and under
   **Details → Site access** only `github.com` and `api.github.com`. There is
   no permission mentioning sign-in/identity.

## 3. Sign in to GitHub yourself

Open `https://github.com/login` in a new tab and sign in (test account
preferred). Do not enable "stay signed in" sync features of Chrome.

## 4. Checks

| # | Do | Expected |
| --- | --- | --- |
| 1 | Open `https://github.com/The-peephole/peephole-fixture-vite-react` | A **Peephole** control appears next to Watch / Fork / Star in the repository header. (It does not appear when signed out; that is existing behavior.) |
| 2 | Click it | Chrome's **docked Side Panel** opens on the right and shows the owner, repository and commit. |
| 3 | Read the panel | Stack: React + Vite, npm; Build plan "Compatible"; a **Deployment** section ("Not detected" is correct for this repository). |
| 4 | Look at the preview area | The text "Peephole's remote preview service is temporarily unavailable…"; the **Build preview** button is greyed out; **no Connect GitHub** button; no full-stack preview controls. |
| 5 | Change **Preview branch** | The panel re-analyzes and the commit changes (for example to `preview/alternate-design`). |
| 6 | GitHub → Settings → Appearance: switch Light ↔ Dark while the repository tab is visible | The Side Panel colors follow within a few seconds. |
| 7 | Open `https://github.com/The-peephole/peephole-fixture-fullstack` and click the control | Structure shows `frontend` and `backend`; Stack may say "Unknown" at the root (expected); no preview controls. |
| 8 | `chrome://extensions` → Peephole → **Details → Extension options** | The options page shows the unavailable message, status "disconnected", and a disabled **Connect GitHub** button. |
| 9 | Right-click inside the Side Panel → **Inspect** → **Console** | No errors or CSP messages. |
| 10 | Same DevTools → **Network** (reload the panel) | Requests only to the extension itself and `api.github.com`. |
| 11 | `chrome://extensions` → Peephole → **service worker** link → **Network** and **Console** | Same: only `api.github.com`, no errors. |

## 5. Optional: prove no request to the retired address

1. Open `chrome://net-export`, choose **Start Logging to Disk**, and save to a
   new file. (The default log mode leaves out cookies and credentials but does
   list the URLs you visited, so keep the file private.)
2. Repeat checks 1–7, then **Stop Logging**.
3. Search the file for the retired names (`sslip.io`, `nip.io` and the retired
   IP). In PowerShell:

   ```powershell
   Select-String -Path <logfile> -Pattern 'sslip\.io','nip\.io','3\.34\.33\.24' -SimpleMatch:$false | Select-Object -First 3
   ```

   Expected: no output.

## 6. Record

For each row write PASS / FAIL and a screenshot (do not capture your GitHub
account details). Anything unexpected, especially a request to a host other
than `api.github.com`, a console error, or a Connect GitHub button, is a FAIL:
stop and report it.

## 7. Clean up

1. In the test profile, sign out of GitHub (github.com → Sign out) and close
   Chrome.
2. Delete the test profile folder and the extracted extension folder printed by
   the launcher (the launcher states both paths).
3. Your everyday profile and installed extensions were never involved.
