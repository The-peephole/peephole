const LOCAL_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

export class PreviewConfigurationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PreviewConfigurationError"
  }
}

/**
 * SEC-01: the original production deployment (an Elastic IP whose hostnames
 * embed the address, e.g. `api.<ip>.sslip.io` / `<ip>.nip.io`) was retired
 * together with its AWS account. The address may now belong to someone else,
 * so the extension must never again send a session, an OAuth request, or any
 * other request there. The pattern below is the retired IPv4 address with
 * dot or dash separators; it must be a whole number in each position, so an
 * address that merely contains the same digits (an extra leading or trailing
 * digit) is not matched. The address is kept out of this comment on purpose;
 * tests/legacyOriginRetirement.test.tsx spells it out.
 */
const RETIRED_LEGACY_PRODUCTION_ADDRESS =
  /(^|[^\d])3[.-]34[.-]33[.-]24($|[^\d])/

export function isRetiredLegacyHost(hostname: string): boolean {
  return RETIRED_LEGACY_PRODUCTION_ADDRESS.test(hostname.trim().toLowerCase())
}

const RETIRED_LEGACY_HOST_MESSAGE =
  "This Peephole production address has been retired and cannot be used."

export const PREVIEW_SERVICE_RETIRED_MESSAGE =
  "Peephole's remote preview service is temporarily unavailable. Repository analysis, stack detection and deployment discovery still work."

export interface PreviewServiceBuildInput {
  /** WXT_PREVIEW_SERVICE_RETIRED: "true" | "false" | unset. */
  retired: string | undefined
  /** WXT_PREVIEW_API_BASE_URL */
  apiBaseUrl: string | undefined
  /** WXT_PREVIEW_ARTIFACT_BASE_DOMAIN */
  artifactBaseDomain: string | undefined
}

export interface PreviewServiceBuildConfig {
  retired: boolean
  apiBaseUrl: string | null
  artifactBaseDomain: string | null
}

/**
 * The single place that turns build-time environment values into the preview
 * service configuration, so the manifest, background worker, options page and
 * side panel can never disagree. A build marked retired (public builds use
 * `wxt build --mode public`, see `.env.public`) ignores every other preview
 * value: no API client, no sign-in, no host permission and no artifact frame
 * origin exist in that build. Development builds are unaffected.
 */
export function resolvePreviewServiceConfig(
  input: PreviewServiceBuildInput,
): PreviewServiceBuildConfig {
  const flag = input.retired?.trim().toLowerCase() ?? ""
  if (flag !== "" && flag !== "true" && flag !== "false") {
    throw new PreviewConfigurationError(
      "WXT_PREVIEW_SERVICE_RETIRED must be true or false.",
    )
  }
  if (flag === "true") {
    return { retired: true, apiBaseUrl: null, artifactBaseDomain: null }
  }
  return {
    retired: false,
    apiBaseUrl: parsePreviewApiBaseUrl(input.apiBaseUrl),
    artifactBaseDomain: parsePreviewArtifactBaseDomain(
      input.artifactBaseDomain,
    ),
  }
}

/**
 * Least privilege for the manifest. `identity` exists only for the GitHub
 * sign-in window (`browser.identity` is used nowhere else), so a retired build,
 * which has no sign-in, does not request it. `sidePanel` and `storage` are
 * used by repository analysis itself (side panel, theme and navigation state).
 */
export function getExtensionPermissions(
  service: Pick<PreviewServiceBuildConfig, "retired">,
): string[] {
  return service.retired
    ? ["sidePanel", "storage"]
    : ["identity", "sidePanel", "storage"]
}

/**
 * Extension-page `frame-src`. A retired build has no preview and therefore no
 * iframe at all, so framing is denied entirely (no loopback, no artifact
 * origin). Other builds keep the loopback-plus-artifact-domain policy.
 */
export function getExtensionFrameSrc(
  service: Pick<PreviewServiceBuildConfig, "retired" | "artifactBaseDomain">,
): string {
  return service.retired
    ? "frame-src 'none';"
    : getPreviewFrameSrc(service.artifactBaseDomain)
}

const EXTENSION_DESCRIPTION = "Preview a GitHub repository before you clone it."
const RETIRED_EXTENSION_DESCRIPTION =
  "Analyze a public GitHub repository's stack and structure before you clone it. Remote preview is temporarily unavailable."

export function getExtensionDescription(
  service: Pick<PreviewServiceBuildConfig, "retired">,
): string {
  return service.retired ? RETIRED_EXTENSION_DESCRIPTION : EXTENSION_DESCRIPTION
}

export function parsePreviewApiBaseUrl(
  value: string | undefined,
): string | null {
  const candidate = value?.trim()

  if (!candidate) {
    return null
  }

  let url: URL

  try {
    url = new URL(candidate)
  } catch {
    throw new PreviewConfigurationError(
      "WXT_PREVIEW_API_BASE_URL must be an absolute URL.",
    )
  }

  // Checked on the parsed hostname so alternate IPv4 spellings that the URL
  // parser normalizes (hex, decimal integer) are caught too.
  if (isRetiredLegacyHost(url.hostname)) {
    throw new PreviewConfigurationError(RETIRED_LEGACY_HOST_MESSAGE)
  }

  if (url.username || url.password || url.search || url.hash) {
    throw new PreviewConfigurationError(
      "The preview API URL cannot contain credentials, a query, or a fragment.",
    )
  }

  const isSecure = url.protocol === "https:"
  const isLocalDevelopment =
    url.protocol === "http:" && LOCAL_HTTP_HOSTS.has(url.hostname)

  if (!isSecure && !isLocalDevelopment) {
    throw new PreviewConfigurationError(
      "The preview API must use HTTPS, except on localhost during development.",
    )
  }

  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`
  return url.toString()
}

export function getPreviewApiHostPermission(baseUrl: string): string {
  return `${new URL(baseUrl).origin}/*`
}

/** Build-time public DNS root for untrusted production artifacts. */
export function parsePreviewArtifactBaseDomain(
  value: string | undefined,
): string | null {
  const domain = value?.trim().toLowerCase()
  if (!domain) return null
  if (isRetiredLegacyHost(domain)) {
    throw new PreviewConfigurationError(RETIRED_LEGACY_HOST_MESSAGE)
  }
  if (
    domain.length > 253 ||
    domain === "localhost" ||
    domain.endsWith(".localhost") ||
    /^[\d.]+$/.test(domain) ||
    !/^[a-z\d]([a-z\d-]*[a-z\d])?(\.[a-z\d]([a-z\d-]*[a-z\d])?)+$/.test(
      domain,
    ) ||
    domain.split(".").some((label) => label.length > 63)
  )
    throw new PreviewConfigurationError(
      "WXT_PREVIEW_ARTIFACT_BASE_DOMAIN must be a DNS hostname without a scheme, port, path, query, or fragment.",
    )
  // Reject alternate IPv4 spellings normalized by the browser URL parser.
  try {
    if (new URL(`https://${domain}`).hostname !== domain) throw new Error()
  } catch {
    throw new PreviewConfigurationError(
      "WXT_PREVIEW_ARTIFACT_BASE_DOMAIN must be a DNS hostname, not an IP literal.",
    )
  }
  return domain
}

export function getPreviewFrameSrc(baseDomain?: string | null): string {
  const domain = parsePreviewArtifactBaseDomain(baseDomain ?? undefined)
  return `frame-src 'self' http://127.0.0.1:*${domain ? ` https://*.${domain}` : ""};`
}

// Same rule as services/artifactServing/staticFile.ts ARTIFACT_ID_SOURCE.
// Keep server filesystem/Node imports out of the extension bundle.
const ARTIFACT_ID_PATTERN = /^artifact-[a-f\d]{8}-[a-f\d-]{27}$/
const FULLSTACK_ID_PATTERN =
  /^fullstack-[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/

/** Local loopback HTTP or exactly one authorized production artifact label. */
export function isTrustedPreviewArtifactUrl(
  value: string,
  productionBaseDomain?: string | null,
): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.username || url.password) return false
  if (url.protocol === "http:" && url.hostname === "127.0.0.1") return true
  if (!productionBaseDomain || url.protocol !== "https:") return false

  // Inspect raw authority: URL.port erases explicit :443. Reject browser
  // normalization of whitespace/backslashes and even empty query/fragment.
  const authority = /^https:\/\/([a-z\d.-]+)(?:\/[^?#]*)?$/i.exec(value)
  if (
    !authority ||
    /[\s\\?#]/.test(value) ||
    url.port ||
    url.search ||
    url.hash
  )
    return false
  let domain: string | null
  try {
    domain = parsePreviewArtifactBaseDomain(productionBaseDomain)
  } catch {
    return false
  }
  if (
    !domain ||
    url.hostname !== authority[1]?.toLowerCase() ||
    url.hostname.length > 253
  )
    return false
  const suffix = `.${domain}`
  if (!url.hostname.endsWith(suffix)) return false
  const artifactId = url.hostname.slice(0, -suffix.length)
  return ARTIFACT_ID_PATTERN.test(artifactId)
}

/** Exactly one HTTPS full-stack preview label under the configured domain. */
export function isTrustedFullStackPreviewUrl(
  value: string,
  productionBaseDomain: string | null | undefined,
  expectedPreviewId: string,
): boolean {
  if (!productionBaseDomain) return false

  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.toString() !== value ||
    /[\s\\?#]/.test(value)
  ) {
    return false
  }

  const authority = /^https:\/\/([a-z\d.-]+)(?:\/[^?#]*)?$/i.exec(value)
  let domain: string | null
  try {
    domain = parsePreviewArtifactBaseDomain(productionBaseDomain)
  } catch {
    return false
  }
  if (
    !authority ||
    !domain ||
    url.hostname !== authority[1]?.toLowerCase() ||
    url.hostname.length > 253
  ) {
    return false
  }

  const suffix = `.${domain}`
  if (!url.hostname.endsWith(suffix)) return false
  const previewId = url.hostname.slice(0, -suffix.length)
  return (
    FULLSTACK_ID_PATTERN.test(previewId) &&
    previewId.toLowerCase() === expectedPreviewId.toLowerCase()
  )
}
