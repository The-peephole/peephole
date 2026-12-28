#!/usr/bin/env node
// SEC-01: build or zip the PUBLIC extension (Chrome Web Store / GitHub Release).
//
//   npm run build:public    ->  node scripts/build-public.mjs build
//   npm run zip:public      ->  node scripts/build-public.mjs zip
//
// The original production service was retired. A public build must contain no
// Peephole API client, no GitHub sign-in, no remote preview, no preview host
// permission and no artifact frame origin; repository analysis keeps working.
//
// This runs the normal production `wxt` build with WXT_PREVIEW_SERVICE_RETIRED
// set in the PROCESS environment, which outranks every .env file (including a
// developer's .env.local) and ignores every other WXT_PREVIEW_* value. A custom
// `--mode` is deliberately not used: WXT defines process.env.NODE_ENV as the
// mode name, so any mode other than "production" bundles React's development
// runtime.
//
// Development flows (`npm run dev`, `npm run build`, `npm run zip`) are not
// affected.
import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

const COMMANDS = new Set(["build", "zip"])
const command = process.argv[2]
if (!COMMANDS.has(command) || process.argv.length > 3) {
  process.stderr.write("Usage: node scripts/build-public.mjs <build|zip>\n")
  process.exit(2)
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const wxtBin = join(root, "node_modules", "wxt", "bin", "wxt.mjs")

// Vite inlines every import.meta.env.WXT_* value as a literal at build time,
// even when the resolver ignores it. Overwrite the remote-service values with
// neutral constants so a public bundle never carries an address (or a feature
// flag) from the build machine's environment or .env files. The values must be
// NON-empty: WXT treats an empty process value as unset, so a .env.local entry
// would win over it.
const NEUTRAL = {
  WXT_PREVIEW_API_BASE_URL: "retired",
  WXT_PREVIEW_ARTIFACT_BASE_DOMAIN: "retired",
  WXT_FULLSTACK_PREVIEW_ENABLED: "false",
  WXT_BACKEND_RUNTIME_ENABLED: "false",
  WXT_USER_ENVIRONMENT_ENABLED: "false",
  WXT_GITHUB_GATEWAY_ENABLED: "false",
}

const result = spawnSync(process.execPath, [wxtBin, command], {
  cwd: root,
  stdio: "inherit",
  env: {
    ...process.env,
    ...NEUTRAL,
    WXT_PREVIEW_SERVICE_RETIRED: "true",
  },
})
if (result.error) {
  process.stderr.write(`Could not start wxt: ${result.error.message}\n`)
  process.exit(1)
}
process.exit(result.status ?? 1)
