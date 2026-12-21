// Extracted from Wonderlands (MIT), revision 8cce218579fd963f3c0b6008321071271c09c72f.
// Copyright (c) 2026 overment. See THIRD-PARTY-NOTICES.md.
import { constants } from 'node:fs'
import { copyFile, link, mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { DomainError } from '../errors.ts'
import { artifactFile } from '../public-artifact.ts'
import { err, ok, type Result } from '../result.ts'
import { writeGardenSearchArtifacts } from '../search/pagefind-index.ts'
import type { GardenBuildWriteResult, GardenBuiltAsset, GardenBuiltPage } from './types.ts'

const createDirectoryEnsurer = () => {
  const ensured = new Set<string>()

  return async (outputRef: string) => {
    const directoryRef = dirname(outputRef)

    if (ensured.has(directoryRef)) {
      return
    }

    await mkdir(directoryRef, { recursive: true })
    ensured.add(directoryRef)
  }
}

const writeBuiltPage = async (input: {
  ensureDirectory: (outputRef: string) => Promise<void>
  outputRootRef: string
  page: GardenBuiltPage
}): Promise<void> => {
  const outputRef = artifactFile(input.outputRootRef, input.page.artifactPath)

  await input.ensureDirectory(outputRef)
  await writeFile(outputRef, input.page.content, { encoding: 'utf8', flag: 'wx' })
}

const copyBuiltAsset = async (input: {
  asset: GardenBuiltAsset
  ensureDirectory: (outputRef: string) => Promise<void>
  outputRootRef: string
  preferHardlinkFromRef?: string
}): Promise<void> => {
  const outputRef = artifactFile(input.outputRootRef, input.asset.artifactPath)

  await input.ensureDirectory(outputRef)

  if (input.preferHardlinkFromRef) {
    try {
      await link(input.preferHardlinkFromRef, outputRef)
      return
    } catch {
      // Fall back to a full copy when the filesystem cannot hardlink.
    }
  }

  await copyFile(input.asset.sourceRef, outputRef, constants.COPYFILE_EXCL)
}

const writeGardenBuildOutput = async (input: {
  build: {
    protectedAssets: readonly GardenBuiltAsset[]
    protectedPages: readonly GardenBuiltPage[]
    publicAssets: readonly GardenBuiltAsset[]
    publicPages: readonly GardenBuiltPage[]
  }
  outputRootRef: string
}): Promise<Result<GardenBuildWriteResult, DomainError>> => {
  const publicRootRef = resolve(input.outputRootRef, 'public')
  const protectedRootRef = resolve(input.outputRootRef, 'protected')
  const ensureDirectory = createDirectoryEnsurer()

  try {
    await mkdir(publicRootRef)
    await mkdir(protectedRootRef)

    for (const page of input.build.publicPages) {
      await writeBuiltPage({
        ensureDirectory,
        outputRootRef: publicRootRef,
        page,
      })
    }

    for (const page of input.build.protectedPages) {
      await writeBuiltPage({
        ensureDirectory,
        outputRootRef: protectedRootRef,
        page,
      })
    }

    for (const asset of input.build.publicAssets) {
      await copyBuiltAsset({
        asset,
        ensureDirectory,
        outputRootRef: publicRootRef,
      })
    }

    for (const asset of input.build.protectedAssets) {
      await copyBuiltAsset({
        asset,
        ensureDirectory,
        outputRootRef: protectedRootRef,
        preferHardlinkFromRef: resolve(publicRootRef, asset.artifactPath),
      })
    }

    const search = await writeGardenSearchArtifacts({
      protectedPageCount: input.build.protectedPages.filter((page) => !page.synthetic).length,
      protectedRootRef,
      publicPageCount: input.build.publicPages.filter((page) => !page.synthetic).length,
      publicRootRef,
    })

    if (!search.ok) {
      return search
    }

    return ok({
      protectedRootRef,
      publicRootRef,
      search: search.value,
    })
  } catch (error) {
    return err({
      message: `failed to write garden build output: ${error instanceof Error ? error.message : 'Unknown write failure'}`,
      type: 'conflict',
    })
  }
}

export { copyBuiltAsset, createDirectoryEnsurer, writeBuiltPage, writeGardenBuildOutput }
