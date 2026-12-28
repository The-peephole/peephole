import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import {
  getExtensionDescription,
  getExtensionFrameSrc,
  getExtensionPermissions,
  resolvePreviewServiceConfig,
} from "../core/preview/config"

const unset = {
  retired: undefined,
  apiBaseUrl: undefined,
  artifactBaseDomain: undefined,
}
const retired = resolvePreviewServiceConfig({ ...unset, retired: "true" })
const development = resolvePreviewServiceConfig({
  ...unset,
  apiBaseUrl: "http://127.0.0.1:8787",
})

describe("least-privilege manifest for the retired public build", () => {
  it("drops the sign-in permission and keeps what analysis uses", () => {
    expect(getExtensionPermissions(retired)).toEqual(["sidePanel", "storage"])
  })

  it("keeps the development permissions unchanged", () => {
    expect(getExtensionPermissions(development)).toEqual([
      "identity",
      "sidePanel",
      "storage",
    ])
    expect(getExtensionPermissions(resolvePreviewServiceConfig(unset))).toEqual(
      ["identity", "sidePanel", "storage"],
    )
  })

  it("denies all framing when retired and keeps the existing policy otherwise", () => {
    expect(getExtensionFrameSrc(retired)).toBe("frame-src 'none';")
    expect(getExtensionFrameSrc(development)).toBe(
      "frame-src 'self' http://127.0.0.1:*;",
    )
    expect(
      getExtensionFrameSrc({
        retired: false,
        artifactBaseDomain: "preview.example.test",
      }),
    ).toBe(
      "frame-src 'self' http://127.0.0.1:* https://*.preview.example.test;",
    )
  })

  it("describes the public build honestly and leaves the development text", () => {
    expect(getExtensionDescription(development)).toBe(
      "Preview a GitHub repository before you clone it.",
    )
    const text = getExtensionDescription(retired)
    expect(text).toContain("temporarily unavailable")
    expect(text.length).toBeLessThanOrEqual(132) // Chrome Web Store limit
  })
})

describe("v0.3.1 version consistency", () => {
  const root = process.cwd()
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"))

  it("package.json, lockfile root and manifest agree", () => {
    expect(pkg.version).toBe("0.3.1")
    expect(lock.version).toBe("0.3.1")
    expect(lock.packages[""].version).toBe("0.3.1")
    expect(readFileSync(join(root, "wxt.config.ts"), "utf8")).toContain(
      'version: "0.3.1"',
    )
  })
})
