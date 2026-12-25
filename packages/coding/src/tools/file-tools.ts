import type { ToolDefinition } from './registry.js'
import { fileReadTools } from './file-read.js'
import { fileSearchTools } from './file-search.js'
import { fileEditTools } from './file-edit.js'
import { viewImageTool } from './view-image.js'
import { semanticSearchTool } from './semantic-search.js'

export const fileTools: ToolDefinition[] = [...fileReadTools, viewImageTool, ...fileSearchTools, semanticSearchTool, ...fileEditTools]
