import type { IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"

import type { PreviewRequester } from "../../types/preview"
import type { PreviewControlPlane } from "./controlPlane"
import {
  createPreviewHttpHandler,
  type PreviewAdmissionObserver,
  type PreviewHttpRequest,
  type PreviewHttpResponse,
} from "./http"
import {
  GITHUB_GATEWAY_PATH,
  disabledGitHubGatewayResponse,
} from "./githubGateway"
import {
  NodePreviewApiServer,
  type HttpRequestObserver,
} from "./nodeHttpServer"
import type { IssuedPreviewSession } from "./previewSession"
import type { PreviewApiServerConfig } from "./serverConfig"
import type { FullStackPreviewControlPlane } from "../fullstack-preview-api/controlPlane"
import {
  createFullStackPreviewHttpHandler,
  isFullStackPreviewHttpPath,
} from "../fullstack-preview-api/http"

export interface StartNodePreviewApiOptions {
  controlPlane: PreviewControlPlane
  fullStackControlPlane?: FullStackPreviewControlPlane
  /** Session-authenticated public GitHub read gateway; when absent the
   * route answers "disabled" so the extension keeps its direct path. */
  githubGateway?: (request: PreviewHttpRequest) => Promise<PreviewHttpResponse>
  config: PreviewApiServerConfig
  resolveRequester: (
    request: IncomingMessage,
  ) => PreviewRequester | Promise<PreviewRequester>
  beginGitHubAuth?: (request: IncomingMessage) => Promise<string>
  completeGitHubAuth?: (request: IncomingMessage) => Promise<string>
  issueSession?: (
    request: IncomingMessage,
    body: unknown,
  ) => Promise<IssuedPreviewSession>
  isReady: () => boolean | Promise<boolean>
  /** Optional metrics ports (M3); absent when metrics are off. */
  httpObserver?: HttpRequestObserver
  admissionObserver?: PreviewAdmissionObserver
}

export interface RunningNodePreviewApi {
  address: AddressInfo
  stop(): Promise<void>
}

export async function startNodePreviewApi(
  options: StartNodePreviewApiOptions,
): Promise<RunningNodePreviewApi> {
  const handlePreviewRequest = createPreviewHttpHandler(options.controlPlane, {
    admission: options.admissionObserver,
  })
  const handleFullStackRequest = options.fullStackControlPlane
    ? createFullStackPreviewHttpHandler(options.fullStackControlPlane)
    : undefined
  const server = new NodePreviewApiServer({
    handlePreviewRequest: (request) => {
      if (request.path === GITHUB_GATEWAY_PATH) {
        return options.githubGateway
          ? options.githubGateway(request)
          : Promise.resolve(disabledGitHubGatewayResponse())
      }
      return handleFullStackRequest && isFullStackPreviewHttpPath(request.path)
        ? handleFullStackRequest(request)
        : handlePreviewRequest(request)
    },
    resolveRequester: options.resolveRequester,
    beginGitHubAuth: options.beginGitHubAuth,
    completeGitHubAuth: options.completeGitHubAuth,
    issueSession: options.issueSession,
    isReady: options.isReady,
    httpObserver: options.httpObserver,
    maxBodyBytes: options.config.maxBodyBytes,
    requestTimeoutMs: options.config.requestTimeoutMs,
  })
  const address = await server.listen({
    host: options.config.host,
    port: options.config.port,
  })

  return {
    address,
    stop: () => server.close(),
  }
}
