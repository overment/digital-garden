// Extracted from Wonderlands (MIT), revision 8cce218579fd963f3c0b6008321071271c09c72f.
// Copyright (c) 2026 overment. See THIRD-PARTY-NOTICES.md.
export type GardenPageVisibility = 'private' | 'protected' | 'public'

export type GardenPageExposure = Exclude<GardenPageVisibility, 'private'> | 'hidden'

export interface GardenBuildWarning {
  code: 'asset_link_rewritten' | 'hidden_link' | 'unresolved_link'
  message: string
  sourcePath: string
  target?: string
}

export interface GardenManifestPage {
  artifactPath: string
  coverImageArtifactPath?: string
  description?: string
  excerpt?: string
  listingPageNumber?: number
  order?: number
  routePath: string
  sourcePath: string
  sourceSlug: string
  tags: string[]
  title: string
  visibility: Exclude<GardenPageExposure, 'hidden'>
}

export interface GardenManifestAsset {
  artifactPath: string
  sourcePath: string
}

export interface GardenManifestSearchBundle {
  artifactPrefix: string
  fileCount: number
  indexedPageCount: number
}

export interface GardenManifestSearch {
  enabled: boolean
  engine: 'pagefind'
  protectedBundle: GardenManifestSearchBundle | null
  publicBundle: GardenManifestSearchBundle
}

export interface GardenBuildManifest {
  assets: GardenManifestAsset[]
  pages: GardenManifestPage[]
  protectedPageCount: number
  publicPageCount: number
  search?: GardenManifestSearch
  sourceFingerprintSha256: string
  warnings: GardenBuildWarning[]
}
