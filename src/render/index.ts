import { mkdir, realpath, rm } from 'node:fs/promises'
import { basename, dirname, relative, resolve, sep } from 'node:path'
import type {
  BuildSiteInput,
  PublicArtifact,
  ResolveArtifactInput,
  SiteBuild,
} from '../render-api.ts'
import { compileGardenBuildOutput } from './compiler/build-site.ts'
import { resolveArtifact, writePublicArtifactIndex } from './public-artifact.ts'

/** Build only into a new staging directory outside the source tree. */
export async function buildSite(input: BuildSiteInput): Promise<SiteBuild> {
  const sourceRoot = await realpath(input.sourceRoot)
  const outputParent = await realpath(dirname(resolve(input.outputRoot)))
  const outputRoot = resolve(outputParent, basename(resolve(input.outputRoot)))
  const overlap = (root: string, path: string) => {
    const child = relative(root, path)
    return child === '' || (!child.startsWith(`..${sep}`) && child !== '..')
  }
  if (overlap(sourceRoot, outputRoot) || overlap(outputRoot, sourceRoot)) {
    throw new Error('Source and output directories must not overlap')
  }
  await mkdir(outputRoot)
  try {
    const built = await compileGardenBuildOutput({
      outputRootRef: outputRoot,
      vaultRootRef: sourceRoot,
    })
    if (!built.ok) throw new Error(built.error.message)
    await writePublicArtifactIndex(built.value.publicRootRef, built.value.manifest)
    return { publicRoot: built.value.publicRootRef, manifest: built.value.manifest }
  } catch (error) {
    await rm(outputRoot, { recursive: true, force: true })
    throw error
  }
}

/** Resolve only verified public output, never the source or protected tree. */
export async function resolvePublicArtifact(
  input: ResolveArtifactInput,
): Promise<PublicArtifact | null> {
  return resolveArtifact(input)
}
