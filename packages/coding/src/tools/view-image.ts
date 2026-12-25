import { tmpdir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import type { ImageRef } from '../contracts/model.js'
import { IMAGE_LIMITS } from '../images/format.js'
import { ImageError } from '../images/store.js'
import { IMAGE_MESSAGES as MSG } from '../messages/images.js'
import { isInsideWorkspace } from '../policy/engine.js'
import type { ToolContext, ToolDefinition, ToolExecution } from './registry.js'

interface ViewImageInput { paths: string[] }

/** Opens image files for the model; shared with read_file, which meets images by their content. */
export function viewImages(paths: readonly string[], context: ToolContext): ToolExecution {
  const store = context.imageStore
  if (!store) return { ok: false, error: { code: 'execution_failed', message: MSG.toolCannotView } }
  const images: ImageRef[] = []
  const problems: string[] = []
  for (const path of paths) {
    try { images.push(store.addFile(resolve(context.policy.workspaceRoot, path), path)) }
    catch (error) {
      if (!(error instanceof ImageError)) throw error
      problems.push(error.message)
    }
  }
  if (!images.length) return { ok: false, error: { code: 'execution_failed', message: problems.join('\n') } }
  return { ok: true, output: [MSG.list(images), ...problems].join('\n'), images }
}

export const viewImageTool: ToolDefinition = {
  name: 'view_image',
  description: MSG.toolDescription,
  inputSchema: {
    type: 'object',
    properties: { paths: { type: 'array', items: { type: 'string' }, description: MSG.toolPaths } },
    required: ['paths'],
    additionalProperties: false,
  },
  effect: 'read',
  // Screenshots usually land in the temp directory, so absolute paths that really lead there need
  // no workspace. Relative paths resolve against the workspace and always go through the policy.
  paths: input => (input as ViewImageInput).paths.filter(path => !(isAbsolute(path) && isInsideWorkspace(tmpdir(), path))),
  async execute(input, context) {
    const { paths } = input as ViewImageInput
    if (paths.length < 1 || paths.length > IMAGE_LIMITS.count) return { ok: false, error: { code: 'invalid_input', message: MSG.pathCount(IMAGE_LIMITS.count) } }
    return viewImages(paths, context)
  },
}
