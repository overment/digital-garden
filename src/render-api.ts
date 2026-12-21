/** Stable seam between the extracted Garden compiler and the Node runtime. */
export interface BuildSiteInput {
  sourceRoot: string
  /** A new staging directory, never the currently served release. */
  outputRoot: string
}

export interface SiteBuild {
  publicRoot: string
  /** The compiler's JSON-serializable build manifest. */
  manifest: object
}

export interface ResolveArtifactInput {
  publicRoot: string
  /** URL pathname, not an absolute filesystem path. */
  requestPath: string
}

export interface PublicArtifact {
  /** Canonical, validated file inside publicRoot. */
  filePath: string
  contentType: string
  /** Optional transformed HTML; otherwise stream filePath. */
  body?: string | Uint8Array
}

export interface Renderer {
  buildSite(input: BuildSiteInput): Promise<SiteBuild>
  resolvePublicArtifact(input: ResolveArtifactInput): Promise<PublicArtifact | null>
}
