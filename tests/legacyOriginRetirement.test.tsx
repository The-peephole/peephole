// @vitest-environment jsdom

import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

import { PreviewJobPanel } from "../components/PreviewJobPanel"
import {
  getPreviewFrameSrc,
  isRetiredLegacyHost,
  isTrustedFullStackPreviewUrl,
  isTrustedPreviewArtifactUrl,
  parsePreviewApiBaseUrl,
  parsePreviewArtifactBaseDomain,
  PREVIEW_SERVICE_RETIRED_MESSAGE,
  resolvePreviewServiceConfig,
} from "../core/preview/config"
import { clearSessionForRetiredService } from "../core/preview/retiredService"
import { supportedAnalysis } from "./analysisFixture"

;(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

// vitest runs from the repository root; jsdom's import.meta.url is not file:.
const repoRoot = process.cwd()
// Built from parts so this file is not itself a hit for the source guard below.
const LEGACY_IP = ["3", "34", "33", "24"].join(".")
const LEGACY_DASHED = LEGACY_IP.replaceAll(".", "-")

describe("SEC-01 retired legacy production address", () => {
  it.each([
    LEGACY_IP,
    `api.${LEGACY_IP}.sslip.io`,
    `${LEGACY_IP}.nip.io`,
    `artifact-12345678-1234-1234-1234-123456789abc.${LEGACY_IP}.nip.io`,
    `api-${LEGACY_DASHED}.sslip.io`,
    `${LEGACY_DASHED}.nip.io`,
    `API.${LEGACY_IP}.SSLIP.IO`,
  ])("recognizes %s", (host) => {
    expect(isRetiredLegacyHost(host)).toBe(true)
  })

  it.each([
    "api.github.com",
    "127.0.0.1",
    "api.203.0.113.10.sslip.io",
    "api.13.34.33.24.sslip.io", // different address: leading digit
    "api.3.34.33.241.sslip.io", // different address: trailing digit
    "api.3.34.33.2.sslip.io",
    "example.test",
  ])("does not flag %s", (host) => {
    expect(isRetiredLegacyHost(host)).toBe(false)
  })

  it.each([
    `https://api.${LEGACY_IP}.sslip.io/`,
    `https://api.${LEGACY_IP}.sslip.io`,
    `https://API.${LEGACY_IP}.SSLIP.IO/v1`,
    `https://api-${LEGACY_DASHED}.sslip.io/`,
    `https://${LEGACY_IP}/`,
    "https://0x03222118/", // hex spelling of the same address
    "https://52568344/", // 32-bit integer spelling
  ])("refuses %s as a preview API address", (value) => {
    expect(() => parsePreviewApiBaseUrl(value)).toThrow(/retired/)
  })

  it("still accepts local development and other HTTPS origins", () => {
    expect(parsePreviewApiBaseUrl("http://127.0.0.1:8787")).toBe(
      "http://127.0.0.1:8787/",
    )
    expect(parsePreviewApiBaseUrl("https://api.example.test")).toBe(
      "https://api.example.test/",
    )
    expect(parsePreviewApiBaseUrl("https://api.203.0.113.10.sslip.io/")).toBe(
      "https://api.203.0.113.10.sslip.io/",
    )
  })

  it.each([
    `${LEGACY_IP}.nip.io`,
    `${LEGACY_DASHED}.nip.io`,
    ` ${LEGACY_IP}.NIP.IO `,
  ])("refuses %s as an artifact domain and never frames it", (domain) => {
    expect(() => parsePreviewArtifactBaseDomain(domain)).toThrow(/retired/)
    expect(() => getPreviewFrameSrc(domain)).toThrow(/retired/)
  })

  it("never trusts an artifact or full-stack URL under the retired domain", () => {
    const domain = `${LEGACY_IP}.nip.io`
    const artifact = `https://artifact-12345678-1234-1234-1234-123456789abc.${domain}/`
    const previewId = "fullstack-12345678-1234-1234-1234-123456789abc"
    expect(isTrustedPreviewArtifactUrl(artifact, domain)).toBe(false)
    expect(
      isTrustedFullStackPreviewUrl(
        `https://${previewId}.${domain}/`,
        domain,
        previewId,
      ),
    ).toBe(false)
    // Loopback artifacts used in local development are unaffected.
    expect(isTrustedPreviewArtifactUrl("http://127.0.0.1:4321/", domain)).toBe(
      true,
    )
  })
})

describe("resolvePreviewServiceConfig", () => {
  const unset = {
    retired: undefined,
    apiBaseUrl: undefined,
    artifactBaseDomain: undefined,
  }

  it("keeps the local development configuration working", () => {
    expect(
      resolvePreviewServiceConfig({
        ...unset,
        apiBaseUrl: "http://127.0.0.1:8787",
      }),
    ).toEqual({
      retired: false,
      apiBaseUrl: "http://127.0.0.1:8787/",
      artifactBaseDomain: null,
    })
    expect(resolvePreviewServiceConfig(unset)).toEqual({
      retired: false,
      apiBaseUrl: null,
      artifactBaseDomain: null,
    })
    expect(
      resolvePreviewServiceConfig({ ...unset, retired: "false" }).retired,
    ).toBe(false)
    expect(resolvePreviewServiceConfig({ ...unset, retired: "" }).retired).toBe(
      false,
    )
  })

  it("removes every remote value from a retired build, whatever else is set", () => {
    for (const value of ["true", " TRUE "]) {
      expect(
        resolvePreviewServiceConfig({
          retired: value,
          apiBaseUrl: "https://api.example.test/",
          artifactBaseDomain: "example.test",
        }),
      ).toEqual({ retired: true, apiBaseUrl: null, artifactBaseDomain: null })
    }
    // Even a legacy value left in a developer's .env.local cannot leak in.
    expect(
      resolvePreviewServiceConfig({
        retired: "true",
        apiBaseUrl: `https://api.${LEGACY_IP}.sslip.io/`,
        artifactBaseDomain: `${LEGACY_IP}.nip.io`,
      }),
    ).toEqual({ retired: true, apiBaseUrl: null, artifactBaseDomain: null })
  })

  it("fails the build for the legacy address when the build is not retired", () => {
    expect(() =>
      resolvePreviewServiceConfig({
        ...unset,
        apiBaseUrl: `https://api.${LEGACY_IP}.sslip.io/`,
      }),
    ).toThrow(/retired/)
    expect(() =>
      resolvePreviewServiceConfig({
        ...unset,
        artifactBaseDomain: `${LEGACY_IP}.nip.io`,
      }),
    ).toThrow(/retired/)
  })

  it.each(["1", "yes", "ture", "retired"])(
    "rejects an ambiguous retirement flag %s instead of guessing",
    (value) => {
      expect(() =>
        resolvePreviewServiceConfig({ ...unset, retired: value }),
      ).toThrow(/WXT_PREVIEW_SERVICE_RETIRED/)
    },
  )
})

describe("clearSessionForRetiredService", () => {
  it("clears exactly the stored session and tolerates storage failure", async () => {
    const clear = vi.fn().mockResolvedValue(undefined)
    await clearSessionForRetiredService(clear)
    expect(clear).toHaveBeenCalledOnce()
    await expect(
      clearSessionForRetiredService(vi.fn().mockRejectedValue(new Error("x"))),
    ).resolves.toBeUndefined()
  })
})

describe("retired side panel behaviour", () => {
  const roots: Array<ReturnType<typeof createRoot>> = []
  afterEach(() => {
    vi.unstubAllGlobals()
    for (const root of roots) act(() => root.unmount())
    roots.length = 0
    document.body.innerHTML = ""
  })

  it("explains the outage, offers no action and sends no request", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const connectGitHub = vi.fn().mockResolvedValue(undefined)
    const container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    roots.push(root)
    await act(async () => {
      root.render(
        <PreviewJobPanel
          analysis={supportedAnalysis}
          configurationError={PREVIEW_SERVICE_RETIRED_MESSAGE}
          connectGitHub={connectGitHub}
          previewApi={null}
          previewArtifactBaseDomain={null}
        />,
      )
    })

    const button = Array.from(document.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Build preview"),
    )
    expect(button?.disabled).toBe(true)
    expect(container.textContent).toContain("temporarily unavailable")
    expect(container.textContent).not.toContain("WXT_PREVIEW_API_BASE_URL")
    expect(
      Array.from(document.querySelectorAll("button")).some((b) =>
        b.textContent?.includes("Connect GitHub"),
      ),
    ).toBe(false)
    expect(connectGitHub).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe("build and source guards", () => {
  it("public scripts retire the service through the process environment", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))
    expect(pkg.scripts["build:public"]).toBe(
      "node scripts/build-public.mjs build",
    )
    expect(pkg.scripts["zip:public"]).toBe("node scripts/build-public.mjs zip")
    // Development scripts are not retired.
    expect(pkg.scripts.dev).toBe("wxt")
    expect(pkg.scripts.build).toBe("wxt build")
    expect(pkg.scripts.zip).toBe("wxt zip")
    const script = readFileSync(
      join(repoRoot, "scripts", "build-public.mjs"),
      "utf8",
    )
    expect(script).toContain('WXT_PREVIEW_SERVICE_RETIRED: "true"')
    // Inlined import.meta.env values must not reach a public bundle.
    for (const name of [
      "WXT_PREVIEW_API_BASE_URL",
      "WXT_PREVIEW_ARTIFACT_BASE_DOMAIN",
      "WXT_FULLSTACK_PREVIEW_ENABLED",
      "WXT_BACKEND_RUNTIME_ENABLED",
      "WXT_USER_ENVIRONMENT_ENABLED",
      "WXT_GITHUB_GATEWAY_ENABLED",
    ])
      expect(script).toMatch(new RegExp(`${name}: "(retired|false)"`))
    // An empty value is treated as unset by WXT and would lose to .env.local.
    expect(script).not.toMatch(/WXT_[A-Z_]+: ""/)
    // A custom WXT --mode makes process.env.NODE_ENV the mode name and bundles
    // React's development runtime; public builds must stay on production.
    const code = script
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n")
    expect(code).not.toMatch(/--mode|-m\b/)
    expect(pkg.scripts["build:public"]).not.toContain("--mode")
    expect(pkg.scripts["zip:public"]).not.toContain("--mode")
  })

  it("extension entry points resolve the service only through the shared resolver", () => {
    for (const file of listSources(join(repoRoot, "entrypoints"))) {
      const text = readFileSync(file, "utf8")
      expect(text, file).not.toMatch(/\bparsePreviewApiBaseUrl\s*\(/)
      expect(text, file).not.toMatch(/\bparsePreviewArtifactBaseDomain\s*\(/)
    }
  })

  it("no extension source hard-codes the retired address", () => {
    const dirs = ["core", "components", "entrypoints", "utils", "types"]
    const offenders: string[] = []
    for (const dir of dirs) {
      for (const file of listSources(join(repoRoot, dir))) {
        const text = readFileSync(file, "utf8")
        if (text.includes(LEGACY_IP) || text.includes(LEGACY_DASHED))
          offenders.push(file)
      }
    }
    expect(offenders).toEqual([])
    expect(readFileSync(join(repoRoot, "wxt.config.ts"), "utf8")).not.toContain(
      LEGACY_IP,
    )
  })
})

function listSources(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...listSources(full))
    else if (/\.(ts|tsx)$/.test(name)) out.push(full)
  }
  return out
}
