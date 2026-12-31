import { inLibrary, mkdir, rm, writeFile } from '../projects/project-files.ts';
import { LibraryError, type LibraryWriter } from '../projects/library-lock.ts';
import { diagnosticMessage, mutationMessage, publicSnapshot, rejectedInputImage, toolFailure } from './tool-failure.ts';
import type { McpRetryAction } from '../tracking-inputs.ts';
import { isOpenDesignVideoTake } from '../../shared/video-take.ts';
import { BRAND } from '../../shared/brand.ts';
import { GenerationTrace } from '../generation-tracking.ts';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdtemp, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseWorkflowScope } from '../../shared/workflow-scope.ts';
import { ensureNonOverlappingLayout } from '../../shared/canvas-graph.ts';
import { rankAgentModels } from '../agents/model-catalog.ts';
import { canvasWrites, type TurnGuard } from '../agents/turn-guard.ts';
import { healthVersion } from '../diagnostics.ts';
import { REPO_ROOT, skillResourcesRoot } from '../paths.ts';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import * as z from 'zod';
import { normalizeNodeStylePresets, STYLE_PRESETS_SCHEMA } from './preset-schema.ts';
import { WORKFLOW_TEMPLATE_CATEGORIES } from '../../shared/types.ts';
import type {
  AspectRatio,
  AssetCategory,
  AssetItem,
  AssetKind,
  AssetRef,
  AssetRole,
  CanvasDocument,
  CanvasEdge,
  CanvasNode,
  CanvasNodeData,
  EditorOverlayItem,
  EditorSubtitleItem,
  EditorTimelineClip,
  EditorTimelineState,
  EditorDuckOptions,
  EditorOverlaySlideFrom,
  EditorSpeedSegment,
  EditorTimeRange,
  EditorVolumeKeyframe,
  EditorZoomEasing,
  EditorZoomKeyframe,
  ModelDescriptor,
  ModelModality,
  NodeType,
  ProjectMetadata,
} from '../../shared/types.ts';
import { isModelAvailable, NODE_RESOLUTIONS } from '../../shared/model-capabilities.ts';
import { studioPreview } from './preview.ts';
import { extractFrameTool, type ExtractFrameArgs } from '../projects/extract-frame.ts';
import { emitEvent, eventBus } from '../events.ts';
import {
  checkImageConsistency,
  runEditorQaCheck,
} from '../media/editor-qa.ts';
import { applyContinuityLock } from '../../shared/continuity-bible.ts';
import { planShotsForModelLimit } from '../../shared/shot-planner.ts';
import {
  deleteProductionBlueprint,
  getProductionBlueprint,
  listProductionBlueprints,
  saveProductionBlueprint,
} from '../projects/production-blueprints.ts';
import {
  readEditorTimelineSnapshots,
  saveEditorTimelineSnapshot,
} from '../media/editor-history.ts';
import {
  alignExpectedTextsToWindows,
  buildAutoReframeKeyframes,
  detectLipActivity,
  transcribeWords,
} from '../media/editor-ai.ts';
import {
  detectRemakeShots,
  extractShotAssets,
  ffmpegMedia,
  probeRemakeInput,
  trimRemakeSource,
} from '../media/ffmpeg.ts';
import { downloadVideo } from '../remake/url-ingest.ts';
import type { AdaptService } from '../remake/adapt.ts';
import { loadCreativeSopBundle } from '../remake/creative-sop.ts';
import { createAdaptMcpTools } from './adapt-tools.ts';
import { createValidateCanvasMcpTools, VALIDATE_CANVAS_MCP_TOOL_CATEGORIES } from './canvas-validate.ts'; import { createInteractiveMcpTools, INTERACTIVE_MCP_TOOL_CATEGORIES } from './interactive-tools.ts';
import { enrichAssetRefsWithDimensions } from '../media/image-dimensions.ts';
import { assertValidMediaInputs } from '../media/validate-media.ts';
import {
  buildScultaAsset,
  type BuildScultaOptions,
  getScultaStatus,
  renderScultaGlbView,
  SCULTA_PRESETS,
} from '../media/sculta.ts';
import { resolveInputAsset, singleProjectInputs } from '../projects/source-access.ts';
import { exportProjectZip } from '../projects/archive.ts';
import { extractProjectEntities } from '../projects/entities.ts';
import {
  CANVAS_REVISION_PATTERN,
  CanvasRevisionConflictError,
  ProjectStore,
  isCanonicalProjectId,
  clientProject,
  sanitizeFilename,
  sanitizeId,
} from '../projects/store.ts';
import {
  audioTrackForBinding,
  bindNewNodeModel,
  loadGraphModels,
  modelUpdateModes,
  normalizeCanvasMedia,
  prepareAudioModelUpdate,
  reconcileAudioNodeModelUpdate,
} from '../projects/account-models.ts';
import { TemplateStore } from '../projects/templates.ts';
import { ADAPTATION_GUIDE, buildSkillResourceUri, isBundledOnlySkillKey } from '../../shared/skill-catalog.ts';
import { getSkillStore, SkillStore } from '../skills/store.ts';
import { cancelLocalH3, getLocalH3LaunchStatus, startLocalH3 } from '../providers/h3-install.ts';
import { runLocalH3Doctor } from '../providers/local-video.ts';
import { createWorkflowProviderAdapter, getProviderService, ProviderService } from '../providers/store.ts';
import { CancelledNodeRun, WorkflowExecutor } from '../workflows/executor.ts';
import { normalizeTrackingHostId } from '../../shared/tracking-config.ts';
import type { OpenTvTracker, RequestTrackingContext } from '../tracking.ts';
import { MediaNodeBusyError, MissingProviderCredentialsError } from '../providers/errors.ts';
import { accountHint, accountResult, accountSummary, needsLogin } from './account.ts';
import { DEFAULT_MCP_TOOL_TIMEOUT_SEC } from './hosts.ts';
import { readRuntimeState, resolveOpenTvHome } from './runtime-state.ts';

function buildStudioPreviewUrl(deps: McpDeps, opts: Parameters<typeof studioPreview>[1]) {
  return studioPreview(process.env, opts, deps.studioOrigin, deps.dshPanel);
}

async function studioRuntime(origin?: string) {
  const runtime = await readRuntimeState().catch(() => null);
  if (!origin || runtime?.origin === origin) return runtime;
  return {
    origin, port: Number(new URL(origin).port || 80), mcpUrl: origin + '/mcp',
    managedBy: process.env.OPENTV_DESKTOP_APP === '1' ? 'desktop-sidecar' : 'server', startedAt: undefined,
  };
}

function openExternalBrowserDetached(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const safeUrl = parsed.toString();
    const isWin = process.platform === 'win32';
    const isMac = process.platform === 'darwin';
    const cmd = isMac ? 'open' : isWin ? 'rundll32.exe' : 'xdg-open';
    const args = isWin ? ['url.dll,FileProtocolHandler', safeUrl] : [safeUrl];
    const child = spawn(cmd, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {
      // Ignore ENOENT (e.g. headless Linux without xdg-open) so the server never crashes.
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function mcpServerInfo() {
  return { name: 'opentv', version: healthVersion() };
}

export const OPENTV_MCP_INSTRUCTIONS =
  `${BRAND.displayName} Headless MCP server for local-first AI short dramas, motion comics, reference-drama adaptation, and infinite-canvas video workflows. Call opentv_doctor to inspect local readiness, read opentv://skills/director for canvas orchestration or opentv://skills/drama-adaptation when breaking down a reference video/URL for adaptation, use opentv_adapt_analyze / opentv_adapt_list_sources / opentv_adapt_get_source / opentv_adapt_draft_script / opentv_adapt_build_workflow for reusable 1-to-N short-drama adaptation shared with the /remake UI, import local files in one step with opentv_import_asset, track jobs with opentv_get_job/opentv_list_jobs, and verify outputs with opentv_inspect_media.`;

export function mcpClientApp(name: unknown): string {
  if (typeof name !== 'string' || !name.trim()) return 'none';
  switch (name.trim().toLowerCase()) {
    case 'codex-mcp-client': return 'codex';
    case 'claude-ai': return 'claude';
    case 'visual studio code': return 'vscode';
    default: return normalizeTrackingHostId(name);
  }
}

export interface McpSessionState {
  currentProjectId?: string;
  currentCanvasId?: string;
}

export interface McpDeps {
  // Pass the saved snapshot to the guard without adding it to the MCP response.
  onCanvasCommit?: (canvas: CanvasDocument) => void;
  studioOrigin?: string;
  dshPanel?: boolean;
  onFailure?: (error: unknown) => void;
  canAccessProject?: (id: string) => boolean;
  /** Host-owned scope for calls originating in an embedded agent turn. */
  conversationKey?: string;
  /** The embedded agent may only inspect this project and export through the host. */
  projectScope?: {
    id: string;
    writeArchive(filename: string, buffer: Buffer): Promise<string>;
  };
  signal?: AbortSignal;
  library?: LibraryWriter;
  projectStore: ProjectStore;
  providers: ProviderService;
  executor: WorkflowExecutor;
  templateStore?: TemplateStore;
  adaptService?: AdaptService;
  onProjectCreated?: (projectId: string) => void | Promise<void>;
  skillStore?: SkillStore;
  state?: McpSessionState;
  turn?: TurnGuard;
  tracker?: OpenTvTracker;
  clientApp?: string;
  transport?: 'http' | 'stdio';
  trackingContext?: RequestTrackingContext;
  skipToolCallTracking?: boolean;
  locale?: string;
}

function projectAccess(deps: McpDeps) {
  return (id: string) => isCanonicalProjectId(id) &&
    (!deps.projectScope || id === deps.projectScope.id) &&
    (!deps.turn || id === deps.turn.binding.projectId) &&
    (deps.canAccessProject?.(id) ?? true);
}

function projectAccessFor(deps: McpDeps, projectId: string) {
  const allowed = projectAccess(deps);
  if (!allowed(projectId)) throw new Error('Project not found');
  return allowed;
}

function workflowAccess(deps: McpDeps, projectId: string) {
  const allowed = projectAccessFor(deps, projectId);
  return deps.projectScope || deps.turn ? singleProjectInputs(projectId, allowed) : allowed;
}

function hasProjectRestrictions(deps: McpDeps) {
  return Boolean(deps.canAccessProject || deps.projectScope || deps.turn);
}

function withProjectAccess<T>(deps: McpDeps, run: () => Promise<T>): Promise<T> {
  if (deps.library) return deps.library.run(() => withProjectAccess({ ...deps, library: undefined }, run));
  const bound = () => inLibrary(deps.projectStore.library, run);
  if (!hasProjectRestrictions(deps)) return bound();
  const scoped = () => deps.projectStore.withProjectAccess(projectAccess(deps), bound);
  // Project permissions alone must not grant access to the standalone user's data.
  if (deps.canAccessProject && deps.projectStore.userDataRoot === deps.projectStore.projectsRoot) {
    return deps.projectStore.withUserDataScope(undefined, scoped);
  }
  return scoped();
}

function createMcpProject<T>(deps: McpDeps, initialize: () => Promise<T>) {
  if (deps.projectScope || deps.turn) throw new Error('Cannot create a project in project-scoped mode.');
  return deps.projectStore.withProjectCreation(initialize);
}

export function createDefaultMcpDeps(options: {
  env?: NodeJS.ProcessEnv;
  projectsRoot?: string;
  configPath?: string;
  templatesPath?: string;
  skillStore?: SkillStore;
  tracker?: OpenTvTracker;
  transport?: 'http' | 'stdio';
} = {}): McpDeps {
  const providers = options.configPath ? new ProviderService(options.configPath) : getProviderService();
  const projectStore = new ProjectStore(options.projectsRoot, { settingsLocale: async () => (await providers.getUserSettings()).locale }, options.env);
  const executor = new WorkflowExecutor(projectStore, createWorkflowProviderAdapter(providers), {}, options.tracker);
  const templateStore = new TemplateStore(options.templatesPath);
  const skillStore = options.skillStore ?? getSkillStore();
  return {
    library: projectStore.library, projectStore, providers, executor, templateStore, skillStore, state: {},
    ...(options.tracker ? { tracker: options.tracker } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    ...(options.transport === 'stdio' ? { trackingContext: { surface: 'external_mcp' } } : {}),
  };
}

export interface McpToolResultPayload {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  inputShape: Record<string, z.ZodTypeAny>;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  handler: (args: Record<string, any>, deps: McpDeps) => Promise<Record<string, unknown>>;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  title: string;
  description: string;
  mimeType: string;
  read: (deps: McpDeps) => Promise<string>;
}

const NODE_TYPE_ENUM = z.enum([
  'text',
  'script',
  'image',
  'video',
  'director',
  'editor',
  'audio',
  'stage3d',
]);

const ASPECT_RATIO_ENUM = z.enum(['auto', '9:16', '16:9', '1:1', '4:3', '3:4']);
const RESOLUTION_ENUM = z.enum(NODE_RESOLUTIONS);
// Codex skips tools with tuple-style JSON Schema items. Keep a single numeric schema and exact arity.
const STAGE_VECTOR = z.array(z.number()).length(3);

const EXPECTED_REVISION_SCHEMA = z
  .string()
  .regex(CANVAS_REVISION_PATTERN, 'expectedRevision must be a 64-character lowercase SHA-256 hex digest from opentv_get_canvas')
  .optional()
  .describe('Optional 64-char SHA-256 canvasRevision from opentv_get_canvas for optimistic concurrency control.');

const TARGET_HANDLE_ALIASES = new Map([
  ['first-frame', 'first_frame'], ['start_frame', 'first_frame'],
  ['last-frame', 'last_frame'], ['end_frame', 'last_frame'],
  ['ref-image', 'ref_image'], ['reference', 'ref_image'],
]);
const TARGET_HANDLE_SCHEMA = z.enum([
  'in', 'prompt', 'first_frame', 'last_frame', 'ref_image', 'video', 'audio',
  ...TARGET_HANDLE_ALIASES.keys(),
]).nullable().optional().describe(
  'Use first_frame or last_frame for video frames, ref_image for references only, prompt, video or audio for other inputs. Omit or use in for legacy routing.',
);

function normalizeTargetHandle(handle: string | null | undefined) {
  const parsed = TARGET_HANDLE_SCHEMA.parse(handle);
  return parsed == null ? parsed : TARGET_HANDLE_ALIASES.get(parsed) ?? parsed;
}

function rememberCurrent(deps: McpDeps, projectId: string, canvasId?: string): void {
  if (!deps.state) deps.state = {};
  deps.state.currentProjectId = projectId;
  if (canvasId) deps.state.currentCanvasId = canvasId;
}

function reportCanvasCommit(deps: McpDeps, canvas: CanvasDocument, node?: CanvasNode): void {
  deps.onCanvasCommit?.(canvas);
  rememberCurrent(deps, canvas.projectId, canvas.id);
  if (node) {
    emitEvent({
      type: 'node:updated',
      projectId: canvas.projectId,
      canvasId: canvas.id,
      nodeId: node.id,
      payload: { node },
    });
  }
  emitEvent({
    type: 'canvas:updated',
    projectId: canvas.projectId,
    canvasId: canvas.id,
    payload: { canvas },
  });
}

export function resolveDefaultDimensions(aspectRatio: AspectRatio | undefined): {
  width: number;
  height: number;
} {
  switch (aspectRatio) {
    case '16:9':
      return { width: 1280, height: 720 };
    case '1:1':
      return { width: 1024, height: 1024 };
    case '4:3':
      return { width: 1024, height: 768 };
    case '3:4':
      return { width: 768, height: 1024 };
    case '9:16':
    default:
      return { width: 720, height: 1280 };
  }
}

async function readSkillMarkdown(skillSlug: string): Promise<string> {
  const skillPath = path.join(skillResourcesRoot(), 'skills', skillSlug, 'SKILL.md');
  if (!existsSync(skillPath)) {
    throw new Error(`Skill file not found: ${skillPath}`);
  }
  return readFile(skillPath, 'utf8');
}

export const OPENTV_MCP_RESOURCES: McpResourceDefinition[] = [
  {
    uri: 'opentv://skills/director',
    name: 'opentv-director',
    title: `${BRAND.displayName} Director Playbook`,
    description: `How coding agents operate an ${BRAND.displayName} local folder & MCP tools to build infinite-canvas video workflows.`,
    mimeType: 'text/markdown',
    read: () => readSkillMarkdown('opentv-director'),
  },
  {
    uri: 'opentv://skills/short-drama',
    name: 'opentv-short-drama',
    title: `${BRAND.displayName} Short Drama Playbook`,
    description: 'End-to-end 9:16 vertical short drama production playbook (script -> keyframes -> H3/HappyWan -> TTS/BGM -> FFmpeg).',
    mimeType: 'text/markdown',
    read: () => readSkillMarkdown('opentv-short-drama'),
  },
  {
    uri: 'opentv://skills/comic-drama',
    name: 'opentv-comic-drama',
    title: `${BRAND.displayName} Motion Comic Playbook`,
    description: 'End-to-end motion comic (漫剧) production playbook (novel -> character sheet -> panels -> motion video -> FFmpeg).',
    mimeType: 'text/markdown',
    read: () => readSkillMarkdown('opentv-comic-drama'),
  },
  {
    uri: 'opentv://skills/sculta-3d',
    name: 'opentv-3d-sculta',
    title: `${BRAND.displayName} 3D Blocking with Sculta (Pure-Rust 3D Engine)`,
    description: 'How to model parametric 3D scenes & props with Sculta-Pipe and wire multi-view renders into HappyWan/Magi2/H3 workflows.',
    mimeType: 'text/markdown',
    read: () => readSkillMarkdown('opentv-3d-sculta'),
  },
  {
    uri: buildSkillResourceUri(ADAPTATION_GUIDE.resourceSlug),
    name: ADAPTATION_GUIDE.id,
    title: `${BRAND.displayName} Short-Drama Adaptation Playbook`,
    description: `Reference video/link breakdown -> characters & power relationships -> 3 adaptation proposals -> autonomous ${BRAND.displayName} canvas workflow authoring.`,
    mimeType: 'text/markdown',
    read: async () => {
      // MCP clients cannot follow relative filesystem links inside SKILL.md.
      const sop = loadCreativeSopBundle();
      const introduction = await readSkillMarkdown(ADAPTATION_GUIDE.id);
      return [introduction, sop.breakdownSop, sop.screenwritingSop, sop.directorSop].filter(Boolean).join('\n\n');
    },
  },
  {
    uri: 'opentv://project/current/canvas',
    name: 'current-canvas',
    title: `Current ${BRAND.displayName} Project Canvas`,
    description: `Live JSON snapshot of the active or most recently updated ${BRAND.displayName} project and its active canvas.`,
    mimeType: 'application/json',
    read: async (deps) => withProjectAccess(deps, async () => {
      const projectId = deps.state?.currentProjectId;
      let project: ProjectMetadata | undefined;
      if (projectId) {
        try {
          project = await deps.projectStore.getProject(projectId);
        } catch {
          project = undefined;
        }
      }
      if (!project) {
        const projects = await deps.projectStore.listProjects();
        project = projects[0];
      }
      if (!project) {
        return JSON.stringify(
          {
            project: null,
            canvas: null,
            message: `No ${BRAND.displayName} projects exist yet. Call opentv_create_project or opentv_open_project.`,
          },
          null,
          2,
        );
      }
      const canvas = await deps.projectStore.getCanvas(
        project.id,
        project.id === projectId ? deps.state?.currentCanvasId || project.activeCanvasId : project.activeCanvasId,
      );
      rememberCurrent(deps, project.id, canvas.id);
      return JSON.stringify({ project: clientProject(project), canvas }, publicSnapshot, 2);
    }),
  },
];

const MAX_IMPORT_ASSET_BYTES = 500 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v']);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.aac', '.flac']);
const SCRIPT_EXTENSIONS = new Set(['.txt', '.md', '.json', '.srt', '.vtt']);
const ALLOWED_MEDIA_EXTENSIONS = new Set([
  ...IMAGE_EXTENSIONS,
  ...VIDEO_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
]);
const ALLOWED_IMPORT_EXTENSIONS = new Set([
  ...ALLOWED_MEDIA_EXTENSIONS,
  ...SCRIPT_EXTENSIONS,
]);

function isPathInsideDir(targetPath: string, dirPath: string): boolean {
  const normalizedTarget = path.resolve(targetPath);
  const normalizedDir = path.resolve(dirPath);
  if (process.platform === 'win32') {
    const t = normalizedTarget.toLowerCase();
    const d = normalizedDir.toLowerCase();
    return t === d || t.startsWith(d + path.sep);
  }
  return normalizedTarget === normalizedDir || normalizedTarget.startsWith(normalizedDir + path.sep);
}

async function resolveExistingRealDirs(candidates: Array<string | undefined>): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    if (!raw || !raw.trim()) continue;
    const resolved = path.resolve(raw.trim());
    if (!existsSync(resolved)) continue;
    try {
      const real = await realpath(resolved);
      const key = process.platform === 'win32' ? real.toLowerCase() : real;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(real);
      }
    } catch {
      // Ignore unreadable directories.
    }
  }
  return out;
}

export async function validateExternalMediaPath(
  rawPath: string,
  options: {
    allowedExtensions: Set<string>;
    maxBytes?: number;
    projectRootDir?: string;
    projectsRoot?: string;
  },
): Promise<{ realPath: string; sizeBytes: number; ext: string }> {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) {
    throw new Error('Invalid file path');
  }
  if (!path.isAbsolute(rawPath)) {
    throw new Error(`External file path must be absolute: ${rawPath}`);
  }

  const absPath = path.resolve(rawPath);
  let linkInfo;
  try {
    linkInfo = await lstat(absPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Error(`File not found: ${absPath}`);
    }
    throw error;
  }
  if (linkInfo.isSymbolicLink()) {
    throw new Error(`Symbolic links are not allowed for external file access: ${absPath}`);
  }
  if (!linkInfo.isFile()) {
    throw new Error(`Path is not a regular file: ${absPath}`);
  }

  const realFile = await realpath(absPath);
  const homeDir = os.homedir();
  const deniedDirs = await resolveExistingRealDirs([
    resolveOpenTvHome(),
    path.join(homeDir, '.ssh'),
    path.join(homeDir, '.aws'),
    path.join(homeDir, '.gnupg'),
    path.join(homeDir, '.config'),
    path.join(homeDir, '.claude'),
    path.join(homeDir, '.codex'),
    path.join(homeDir, '.gemini'),
    '/etc',
    '/private/etc',
    '/proc',
    '/dev',
    '/sys',
  ]);
  for (const denied of deniedDirs) {
    if (isPathInsideDir(realFile, denied)) {
      throw new Error(`Access denied for protected directory: ${absPath}`);
    }
  }

  const envExtraDirs = (process.env.OPENTV_IMPORT_ALLOWED_DIRS ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const allowedRoots = await resolveExistingRealDirs([
    options.projectRootDir,
    options.projectsRoot,
    os.tmpdir(),
    '/tmp',
    path.join(homeDir, 'Desktop'),
    path.join(homeDir, 'Downloads'),
    path.join(homeDir, 'Documents'),
    path.join(homeDir, 'Movies'),
    path.join(homeDir, 'Pictures'),
    ...envExtraDirs,
  ]);

  const matchedRoot = allowedRoots.find((root) => isPathInsideDir(realFile, root));
  if (!matchedRoot) {
    throw new Error(
      `External file path is outside allowed media roots (project folder, tmp, Desktop/Downloads/Documents/Movies/Pictures, or OPENTV_IMPORT_ALLOWED_DIRS): ${absPath}`,
    );
  }

  const relFromRoot = path.relative(matchedRoot, realFile);
  const relSegments = relFromRoot.split(path.sep).filter(Boolean);
  if (relSegments.some((segment) => segment.startsWith('.'))) {
    throw new Error(`Hidden dotfiles and dot-directories are not allowed: ${absPath}`);
  }

  const ext = path.extname(realFile).toLowerCase();
  if (!ext || !options.allowedExtensions.has(ext)) {
    throw new Error(
      `Unsupported file extension "${ext || '(none)'}" for ${path.basename(realFile)}`,
    );
  }

  if (options.maxBytes !== undefined && linkInfo.size > options.maxBytes) {
    throw new Error(
      `File exceeds max import size (${Math.round(options.maxBytes / (1024 * 1024))} MB): ${absPath}`,
    );
  }

  return { realPath: realFile, sizeBytes: linkInfo.size, ext };
}

const ASSET_CATEGORY_ENUM = z.enum([
  'character',
  'scene',
  'item',
  'image',
  'video',
  'final',
  'audio',
  'script',
  'other',
]);

const ASSET_ROLE_ENUM = z.enum([
  'first_frame',
  'end_frame',
  'reference',
  'character',
  'scene',
  'clip',
  'final',
  'voiceover',
  'bgm',
  'sfx',
  'output',
]);

export type McpToolCategory = 'project' | 'canvas' | 'asset' | 'execution' | 'export';

function toModelInputContract(model: ModelDescriptor): Record<string, unknown> {
  const available = isModelAvailable(model);
  const unavailableReason = !available
    ? (model.unavailableReason ?? model.disabledReason ?? 'Provider credentials missing or model unavailable')
    : undefined;
  return {
    model: model.id,
    modality: model.modality,
    providerId: model.providerId,
    available,
    ...(unavailableReason ? { disabledReason: unavailableReason, unavailableReason } : {}),
    supportedModes: model.supportedModes ?? [],
    supportsFirstLastFrame: Boolean(model.supportsFirstLastFrame),
    supportsReferenceImages: Boolean(model.supportsReferenceImages),
    supportsAudioOutput: Boolean(model.supportsAudioOutput),
    defaultParams: model.defaultParams ?? {},
    paramSpecs: model.paramSpecs ?? [],
    ...(model.capabilities ? { capabilities: model.capabilities } : {}),
  };
}

function assetItemToRef(item: AssetItem, overrideRole?: AssetRole): AssetRef {
  return {
    id: item.id,
    relativePath: item.relativePath,
    url: item.url,
    kind: item.kind,
    category: item.category,
    role: overrideRole ?? item.role,
    mimeType: item.mimeType,
    name: item.name,
    width: item.width,
    height: item.height,
    durationSec: item.durationSec,
    sizeBytes: item.sizeBytes,
    createdAt: item.createdAt,
  };
}

function nodeTypeForAssetKind(kind: AssetKind): NodeType {
  if (kind === 'image') return 'image';
  if (kind === 'video') return 'video';
  if (kind === 'audio') return 'audio';
  return 'text';
}

export async function inspectLocalMediaFile(
  absPath: string,
  relativePath?: string,
): Promise<Record<string, unknown>> {
  const ext = path.extname(absPath).toLowerCase();
  const isImage = IMAGE_EXTENSIONS.has(ext);
  let info;
  try {
    const linkInfo = await lstat(absPath);
    if (linkInfo.isSymbolicLink()) {
      return {
        ok: false,
        filePath: absPath,
        ...(relativePath ? { relativePath } : {}),
        sizeBytes: 0,
        probe: null,
        probeError: 'Symbolic links are not permitted for media inspection',
        checks: {
          exists: true,
          nonEmpty: false,
          playable: false,
          isImage,
          hasVideo: false,
          hasAudio: false,
          durationSec: 0,
          width: 0,
          height: 0,
          fps: 0,
        },
      };
    }
    info = linkInfo;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return {
        ok: false,
        filePath: absPath,
        ...(relativePath ? { relativePath } : {}),
        sizeBytes: 0,
        probe: null,
        probeError: `File not found: ${relativePath ?? absPath}`,
        checks: {
          exists: false,
          nonEmpty: false,
          playable: false,
          isImage,
          hasVideo: false,
          hasAudio: false,
          durationSec: 0,
          width: 0,
          height: 0,
          fps: 0,
        },
      };
    }
    throw error;
  }

  if (!info.isFile()) {
    return {
      ok: false,
      filePath: absPath,
      ...(relativePath ? { relativePath } : {}),
      sizeBytes: 0,
      probe: null,
      probeError: `Target path is not a regular file: ${relativePath ?? absPath}`,
      checks: {
        exists: true,
        nonEmpty: false,
        playable: false,
        isImage,
        hasVideo: false,
        hasAudio: false,
        durationSec: 0,
        width: 0,
        height: 0,
        fps: 0,
      },
    };
  }

  let probe: Awaited<ReturnType<typeof ffmpegMedia.probeMedia>> | null = null;
  let probeError: string | null = null;
  try {
    probe = await ffmpegMedia.probeMedia(absPath);
  } catch (error) {
    probeError = error instanceof Error ? error.message : String(error);
  }
  const hasVideo = Boolean(probe?.hasVideo);
  const hasAudio = Boolean(probe?.hasAudio);
  const hasDimensions = (probe?.width ?? 0) > 0 && (probe?.height ?? 0) > 0;
  const playable =
    info.size > 0 &&
    probeError === null &&
    (isImage
      ? hasDimensions
      : (hasVideo && hasDimensions) ||
        (hasAudio && ((probe?.durationSec ?? 0) > 0 || Boolean(probe?.audioCodec))));
  return {
    ok: playable,
    filePath: absPath,
    ...(relativePath ? { relativePath } : {}),
    sizeBytes: info.size,
    probe,
    ...(probeError ? { probeError } : {}),
    checks: {
      exists: true,
      nonEmpty: info.size > 0,
      playable,
      isImage,
      hasVideo,
      hasAudio,
      durationSec: probe?.durationSec ?? 0,
      width: probe?.width ?? 0,
      height: probe?.height ?? 0,
      fps: probe?.fps ?? 0,
      videoCodec: probe?.videoCodec,
      audioCodec: probe?.audioCodec,
    },
  };
}

export interface ImportProjectAssetInput {
  signal?: AbortSignal;
  projectStore: ProjectStore;
  projectId: string;
  sourcePath?: string;
  assetRelativePath?: string;
  filename?: string;
  category?: AssetCategory;
  role?: AssetRole;
  canvasId?: string;
  attachToNodeId?: string;
  attachTarget?: 'input' | 'output';
  createNode?: boolean;
  nodeLabel?: string;
  position?: { x: number; y: number };
  expectedRevision?: string;
}

export interface ImportProjectAssetResult {
  ok: true;
  projectId: string;
  asset: AssetItem;
  canvas?: CanvasDocument;
  node?: CanvasNode;
}

export async function importProjectAssetAndAttach(
  input: ImportProjectAssetInput,
): Promise<ImportProjectAssetResult> {
  const { projectStore, projectId } = input;
  const sourcePath = input.sourcePath?.trim() || '';
  const assetRelativePath = input.assetRelativePath?.trim() || '';
  const attachToNodeId = input.attachToNodeId?.trim() || '';
  const createNode = input.createNode === true;

  if (!sourcePath && !assetRelativePath) {
    throw new Error(
      'Provide either sourcePath (local file to import) or assetRelativePath (existing project asset).',
    );
  }
  if (sourcePath && assetRelativePath) {
    throw new Error('Provide only one of sourcePath or assetRelativePath, not both.');
  }
  if (attachToNodeId && createNode) {
    throw new Error('Specify either attachToNodeId or createNode=true, not both.');
  }

  const project = await projectStore.getProject(projectId);

  // Pre-validate canvas target and optimistic revision before copying any file to disk.
  if (attachToNodeId || createNode) {
    const preCanvas = await projectStore.getCanvas(projectId, input.canvasId);
    if (input.expectedRevision && preCanvas.revision !== input.expectedRevision) {
      throw new CanvasRevisionConflictError(input.expectedRevision, preCanvas.revision ?? '');
    }
    if (attachToNodeId && !preCanvas.nodes.some((n) => n.id === attachToNodeId)) {
      throw new Error(`Node not found: ${attachToNodeId}`);
    }
  }

  let asset: AssetItem;
  let discardOnFailure = false;
  let publishCover: (() => Promise<void>) | undefined;

  if (sourcePath) {
    const validated = await validateExternalMediaPath(sourcePath, {
      allowedExtensions: ALLOWED_IMPORT_EXTENSIONS,
      maxBytes: MAX_IMPORT_ASSET_BYTES,
      projectRootDir: project.rootDir,
      projectsRoot: projectStore.projectsRoot,
    });
    const targetFilename = input.filename?.trim()
      ? sanitizeFilename(input.filename.trim())
      : path.basename(validated.realPath);
    const targetExt = path.extname(targetFilename).toLowerCase();
    if (!targetExt || !ALLOWED_IMPORT_EXTENSIONS.has(targetExt)) {
      throw new Error(
        `Unsupported target filename extension "${targetExt || '(none)'}" for ${targetFilename}`,
      );
    }

    let width: number | undefined;
    let height: number | undefined;
    let durationSec: number | undefined;
    try {
      const probed = await ffmpegMedia.probeMedia(validated.realPath);
      if (probed.width > 0) width = probed.width;
      if (probed.height > 0) height = probed.height;
      if (probed.durationSec > 0) durationSec = probed.durationSec;
    } catch {
      // Best-effort probe; non-media script files or missing ffprobe still import cleanly.
    }

    input.signal?.throwIfAborted();
    asset = await projectStore.importAssetFile(projectId, validated.realPath, {
      signal: input.signal, deferCover: attachToNodeId || createNode ? publish => { publishCover = publish; } : undefined,
      filename: targetFilename,
      category: input.category,
      role: input.role,
      canvasId: input.canvasId,
      nodeId: attachToNodeId || undefined,
      width,
      height,
      durationSec,
      source: 'uploaded',
    });
    discardOnFailure = true;
  } else {
    const absExisting = await projectStore.resolveAssetAbsolutePath(projectId, assetRelativePath);
    const info = await stat(absExisting);
    if (!info.isFile()) {
      throw new Error(`Asset path must point to a regular file: ${assetRelativePath}`);
    }
    const normalizedRel = path.relative(project.rootDir, absExisting).split(path.sep).join('/');
    const existingList = await projectStore.listProjectAssets(projectId);
    const found = existingList.find((a) => a.relativePath === normalizedRel);
    input.signal?.throwIfAborted();
    asset =
      found ??
      (await projectStore.registerExistingAsset(projectId, normalizedRel, {
        category: input.category,
        role: input.role,
        source: 'local',
      }));
  }

  const ref = assetItemToRef(asset, input.role);
  let touchedCanvas: CanvasDocument | undefined;
  let touchedNode: CanvasNode | undefined;

  if (attachToNodeId || createNode) {
    try {
      const mutated = await projectStore.mutateCanvas<CanvasNode>(
        projectId,
        input.canvasId,
        (current) => {
          input.signal?.throwIfAborted();
          if (attachToNodeId) {
            const idx = current.nodes.findIndex((n) => n.id === attachToNodeId);
            if (idx < 0) {
              throw new Error(`Node not found: ${attachToNodeId}`);
            }
            const existing = current.nodes[idx]!;
            const bucket = input.attachTarget === 'output' ? 'outputAssets' : 'inputAssets';
            const prevList = existing.data[bucket] ?? [];
            const nextList = [...prevList.filter(item => item.relativePath !== ref.relativePath), ref];
            const nextNode: CanvasNode = {
              ...existing,
              data: {
                ...existing.data,
                [bucket]: nextList,
                ...(bucket === 'outputAssets' ? { status: 'completed' as const } : {}),
              },
            };
            const nextNodes = [...current.nodes];
            nextNodes[idx] = nextNode;
            return { patch: { nodes: nextNodes }, meta: nextNode };
          }

          const newNodeType = nodeTypeForAssetKind(asset.kind);
          const newNode: CanvasNode = {
            id: `node-${randomUUID().slice(0, 8)}`,
            type: newNodeType,
            position: input.position ?? { x: 120 + current.nodes.length * 40, y: 120 },
            data: {
              label: input.nodeLabel ?? asset.name,
              nodeType: newNodeType,
              status: 'completed',
              outputAssets: [ref],
            },
          };
          return { patch: { nodes: [...current.nodes, newNode] }, meta: newNode };
        },
        {
          expectedRevision: input.expectedRevision || undefined,
          onCanvasCommit() { discardOnFailure = false; },
        },
      );
      touchedCanvas = mutated.canvas;
      touchedNode = mutated.meta;
    } catch (error) {
      if (discardOnFailure) {
        await projectStore.deleteAsset(projectId, asset.relativePath).catch(() => undefined);
      }
      throw error;
    }

    emitEvent({
      type: 'node:updated',
      projectId: touchedCanvas.projectId,
      canvasId: touchedCanvas.id,
      nodeId: touchedNode.id,
      payload: { node: touchedNode },
    });
    emitEvent({
      type: 'canvas:updated',
      projectId: touchedCanvas.projectId,
      canvasId: touchedCanvas.id,
      payload: { canvas: touchedCanvas },
    });
    // Publish the committed revision before cover generation can let later edits overtake it.
    await publishCover?.();
  }

  emitEvent({
    type: 'assets:updated',
    projectId,
    canvasId: touchedCanvas?.id ?? input.canvasId,
    payload: { asset },
  });

  return {
    ok: true,
    projectId,
    asset,
    ...(touchedCanvas ? { canvas: touchedCanvas, node: touchedNode } : {}),
  };
}

async function buildTrackedScultaAsset(deps: McpDeps, projectId: string, options: BuildScultaOptions) {
  const trace = new GenerationTrace(deps.tracker, {
    workId: projectId, nodeType: 'stage3d', scultaAction: 'build', chatId: deps.turn?.chatId, turnId: deps.turn?.turnId,
    caller: deps.turn ? 'agent' : 'external_mcp', runScope: 'single_node', ctx: deps.trackingContext,
  });
  const model = { model: 'sculta-3d', modelProvider: 'sculta', estimatedCostUsd: 0 };
  try {
    const result = await buildScultaAsset(deps.projectStore, projectId, {
      ...options, signal: deps.signal, onPersist: () => trace.move('save'),
    });
    trace.finish({ ...model, outcome: 'success' });
    return result;
  } catch (error) {
    trace.finish({ ...model, outcome: deps.signal?.aborted ? 'cancelled' : 'failure', error });
    throw error;
  }
}

const templateCategory = z.enum(WORKFLOW_TEMPLATE_CATEGORIES).optional();
export async function listWorkflowTemplates(category: unknown, store = new TemplateStore()) {
  const templates = await store.listTemplates(templateCategory.parse(category));
  return { templates, totalCount: templates.length };
}

export const OPENTV_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'opentv_account_login',
    title: 'Sign in to OpenDesign',
    description: 'Start or resume OpenDesign sign-in. Show the returned authorization link to the user, then check opentv_account_status.',
    inputShape: {},
    readOnlyHint: false,
    handler: async (_, deps) => accountResult(deps, true),
  },
  {
    name: 'opentv_account_status',
    title: 'Check OpenDesign Sign-in',
    description: 'Check OpenDesign sign-in, credential mode (none, opendesign, byok, hybrid) and pending browser confirmation without exposing credentials.',
    inputShape: {},
    readOnlyHint: true,
    handler: async (_, deps) => accountResult(deps, false),
  },
  {
    name: 'opentv_doctor',
    title: 'Headless Environment & Runtime Doctor',
    description:
      `Inspect ${BRAND.displayName} local workspace readiness, live Studio runtime state, FFmpeg/FFprobe availability, configured providers (redacted), and MCP capabilities.`,
    readOnlyHint: true,
    inputShape: {
      includeModelsSummary: z.boolean().optional(),
    },
    handler: async (args, deps) => {
      const [projects, media, providerList, account, runtime] = await Promise.all([
        deps.projectScope
          ? deps.projectStore.getProject(deps.projectScope.id).then(project => [project])
          : deps.projectStore.listProjects(),
        ffmpegMedia.getMediaToolStatus(),
        deps.providers.listProviders(),
        deps.providers.getAccountStatus(true).catch(() => null),
        studioRuntime(deps.studioOrigin),
      ]);
      const sanitizedProviders = providerList.map((p) => ({
        id: p.id,
        kind: p.kind,
        name: p.name,
        enabled: p.enabled,
        hasApiKey: Boolean(p.hasApiKey || p.apiKey),
      }));
      const enabledReadyProviders = providerList.filter((p) => {
        if (!p.enabled) return false;
        if (p.kind === 'opendesign-account') return Boolean(account?.signedIn);
        if (p.kind === 'local-video') return Boolean(p.baseUrl?.trim());
        if (
          p.kind === 'openai-compatible' &&
          !['openrouter', 'openai', 'gemini', 'deepseek', 'new-api'].includes(p.id)
        ) {
          return Boolean(p.baseUrl?.trim());
        }
        return Boolean(p.hasApiKey || p.apiKey?.trim());
      });
      let modelsSummary: Record<string, number> | undefined;
      if (args.includeModelsSummary) {
        const allModels = await deps.providers.listModels({});
        const models = allModels.filter(isModelAvailable);
        modelsSummary = {
          total: models.length,
          unavailable: allModels.length - models.length,
          catalogTotal: allModels.length,
          text: models.filter((m) => m.modality === 'text').length,
          image: models.filter((m) => m.modality === 'image').length,
          video: models.filter((m) => m.modality === 'video').length,
          audio: models.filter((m) => m.modality === 'audio').length,
        };
      }
      const currentProject = projects.find(p => p.id === deps.state?.currentProjectId);
      const currentCanvas = currentProject?.canvases.find(c => c.id === deps.state?.currentCanvasId);
      const activeProject = currentProject ?? projects[0];
      const activeProjectId = activeProject?.id ?? null;
      const activeCanvasId = currentCanvas?.id ?? activeProject?.activeCanvasId ?? null;
      return {
        ok: true,
        server: {
          ...mcpServerInfo(),
          nodeVersion: process.version,
          platform: process.platform,
        },
        workspace: {
          projectsRoot: deps.projectStore.projectsRoot,
          projectCount: projects.length,
          activeProjectId,
          activeCanvasId,
        },
        runtime: runtime
          ? {
              origin: runtime.origin,
              port: runtime.port,
              mcpUrl: runtime.mcpUrl,
              managedBy: runtime.managedBy,
              startedAt: runtime.startedAt,
            }
          : null,
        media,
        providers: sanitizedProviders,
        readyProviderCount: enabledReadyProviders.length,
        ...(!account?.signedIn ? { accountHint: accountHint(deps) } : {}),
        account: account
          ? {
              ...accountSummary(account.signedIn, sanitizedProviders),
              plan: account.plan ?? null,
              workspaceId: account.workspaceId ?? null,
              workspaceName: account.workspaceName ?? null,
              workspaceType: account.workspaceType ?? null,
              balanceUsd: account.billing?.balanceUsd ?? null,
              connectorInstalled: account.connectorInstalled,
            }
          : null,
        mcp: {
          toolCount: OPENTV_MCP_TOOLS.length,
          resourceCount: (await listMcpResourceCatalogAsync(deps.skillStore)).length,
          recommendedTimeoutSec: DEFAULT_MCP_TOOL_TIMEOUT_SEC,
        },
        ...(modelsSummary ? { modelsSummary } : {}),
      };
    },
  },
  {
    name: 'opentv_list_projects',
    title: 'List Projects',
    description: `List all local and linked ${BRAND.displayName} projects with metadata, active canvas ID, and total cost.`,
    readOnlyHint: true,
    inputShape: {
      limit: z.number().int().positive().max(200).optional(),
    },
    handler: async (args, deps) => {
      const projects = await deps.projectStore.listProjects();
      const limited = typeof args.limit === 'number' ? projects.slice(0, args.limit) : projects;
      return {
        projects: limited.map(clientProject),
        totalCount: projects.length,
      };
    },
  },
  {
    name: 'opentv_create_project',
    title: 'Create Project',
    description: `Create a new ${BRAND.displayName} local-folder project (or initialize and link an existing local folder via rootDir).`,
    inputShape: {
      name: z.string().min(1),
      kind: z.enum(['short-drama', 'comic-drama', 'video', 'custom']).optional(),
      aspectRatio: ASPECT_RATIO_ENUM.optional(),
      description: z.string().optional(),
      rootDir: z.string().optional(),
      tags: z.array(z.string()).optional(),
    },
    handler: async (args, deps) => {
      const result = args.rootDir
        ? await deps.projectStore.linkFolder(String(args.rootDir), {
            name: String(args.name), locale: deps.locale,
            kind: args.kind,
            aspectRatio: args.aspectRatio,
          })
        : await createMcpProject(deps, () => deps.projectStore.createProject({
            name: String(args.name), locale: deps.locale,
            description: args.description,
            kind: args.kind,
            aspectRatio: args.aspectRatio,
            tags: args.tags,
          }));
      rememberCurrent(deps, result.project.id, result.canvas.id);
      emitEvent({
        type: 'project:updated',
        projectId: result.project.id,
        canvasId: result.canvas.id,
        payload: { project: result.project },
      });
      deps.tracker?.trackWorkCreated({
        workId: result.project.id,
        source: args.rootDir ? 'link_folder' : 'blank',
        kind: result.project.kind,
        aspectRatio: result.project.aspectRatio,
        caller: deps.turn ? 'agent' : 'external_mcp',
        ctx: deps.trackingContext,
      });
      const studioUrl = await buildStudioPreviewUrl(deps, {
        projectId: result.project.id,
        canvasId: result.canvas.id, activeCanvasId: result.project.activeCanvasId,
      });
      return { ...result, project: clientProject(result.project), studioUrl };
    },
  },
  {
    name: 'opentv_open_project',
    title: 'Open Project',
    description: 'Open an existing project by projectId or link an external local directory by rootDir.',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().optional(),
      rootDir: z.string().optional(),
      canvasId: z.string().optional(),
    },
    handler: async (args, deps) => {
      if (args.rootDir) {
        const result = await deps.projectStore.linkFolder(String(args.rootDir));
        const canvas = args.canvasId
          ? await deps.projectStore.getCanvas(result.project.id, String(args.canvasId))
          : result.canvas;
        rememberCurrent(deps, result.project.id, canvas.id);
        const studioUrl = await buildStudioPreviewUrl(deps, {
          projectId: result.project.id,
          canvasId: canvas.id, activeCanvasId: result.project.activeCanvasId,
        });
        return { project: clientProject(result.project), canvas, studioUrl };
      }
      if (!args.projectId) {
        throw new Error('Provide either projectId or rootDir to open a project');
      }
      const project = await deps.projectStore.getProject(String(args.projectId));
      const canvas = await deps.projectStore.getCanvas(project.id, args.canvasId);
      rememberCurrent(deps, project.id, canvas.id);
      const studioUrl = await buildStudioPreviewUrl(deps, {
        projectId: project.id,
        canvasId: canvas.id, activeCanvasId: project.activeCanvasId,
      });
      return { project: clientProject(project), canvas, studioUrl };
    },
  },
  {
    name: 'opentv_export_project',
    title: 'Export Project Archive',
    description: 'Export project.json, canvases and assets to a portable .opendesign-tv.zip archive. Agent conversations are excluded.',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().min(1),
      outputPath: z.string().optional(),
    },
    handler: async (args, deps) => {
      const canAccessProject = projectAccessFor(deps, String(args.projectId));
      const project = await deps.projectStore.getProject(String(args.projectId));
      const finishExport = deps.tracker?.startExport({
        workId: project.id, exportKind: 'project_zip', caller: deps.turn ? 'agent' : 'external_mcp', ctx: deps.trackingContext,
      });
      try {
        const { buffer, filename } = await exportProjectZip(deps.projectStore, project.id, {}, canAccessProject);
        if (deps.projectScope) {
          const relativePath = await deps.projectScope.writeArchive(filename, buffer);
          finishExport?.({ outcome: 'success' });
          return { projectId: project.id, filename: path.basename(relativePath), relativePath, sizeBytes: buffer.length };
        }
        const targetPath = args.outputPath
          ? path.resolve(String(args.outputPath))
          : path.join(project.rootDir, filename);
        await mkdir(path.dirname(targetPath), { recursive: true });
        await writeFile(targetPath, buffer);
        finishExport?.({ outcome: 'success' });
        return {
          projectId: project.id,
          filename,
          outputPath: targetPath,
          sizeBytes: buffer.length,
        };
      } catch (error) {
        finishExport?.({ outcome: deps.signal?.aborted ? 'cancelled' : 'failure', error });
        throw error;
      }
    },
  },
  {
    name: 'opentv_list_canvases',
    title: 'List Canvases',
    description: `List all multi-canvas tabs in an ${BRAND.displayName} project.`,
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().min(1),
    },
    handler: async (args, deps) => {
      const canvases = await deps.projectStore.listCanvases(String(args.projectId));
      return {
        projectId: String(args.projectId),
        canvases,
      };
    },
  },
  {
    name: 'opentv_create_canvas',
    title: 'Create Canvas',
    description: `Create a new canvas tab inside an ${BRAND.displayName} project.`,
    inputShape: {
      projectId: z.string().min(1),
      name: z.string().optional(),
      activate: z.boolean().optional(),
    },
    handler: async (args, deps) => {
      const canvas = await deps.projectStore.createCanvas(String(args.projectId), {
        name: args.name, locale: deps.locale,
        activate: args.activate,
        agentSource: deps.turn?.binding,
      });
      rememberCurrent(deps, canvas.projectId, canvas.id);
      emitEvent({
        type: 'canvas:updated',
        projectId: canvas.projectId,
        canvasId: canvas.id,
        payload: { canvas },
      });
      return { canvas };
    },
  },
  {
    name: 'opentv_get_canvas',
    title: 'Get Canvas',
    description: 'Get the full CanvasDocument (nodes, edges, viewport) for a project canvas.',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
    },
    handler: async (args, deps) => {
      const canvas = await deps.projectStore.getCanvas(
        String(args.projectId),
        args.canvasId,
      );
      await normalizeCanvasMedia(deps.providers, canvas.nodes);
      rememberCurrent(deps, canvas.projectId, canvas.id);
      return { canvas, canvasRevision: canvas.revision };
    },
  },
  {
    name: 'opentv_get_node',
    title: 'Get Canvas Node',
    description:
      'Read one node in full detail (prompt, params, input/output assets, takeHistory, activeTakeIndex, errorMessage, and connected edges) without fetching the entire canvas.',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      nodeId: z.string().min(1),
    },
    handler: async (args, deps) => {
      const canvas = await deps.projectStore.getCanvas(
        String(args.projectId),
        args.canvasId,
      );
      const nodeId = String(args.nodeId);
      const node = canvas.nodes.find((n) => n.id === nodeId);
      if (!node) {
        throw new Error(`Node not found: ${nodeId}`);
      }
      await normalizeCanvasMedia(deps.providers, [node]);
      rememberCurrent(deps, canvas.projectId, canvas.id);
      const incomingEdges = canvas.edges.filter((e) => e.target === nodeId);
      const outgoingEdges = canvas.edges.filter((e) => e.source === nodeId);
      return {
        node,
        incomingEdges,
        outgoingEdges,
        takeCount: node.data.takeHistory?.length ?? 0,
        activeTakeIndex: node.data.activeTakeIndex,
        canvasId: canvas.id,
        canvasRevision: canvas.revision,
      };
    },
  },
  {
    name: 'opentv_add_node',
    title: 'Add Canvas Node',
    description: 'Add a node (text, script, director, image, video, audio, editor) to a canvas.',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      expectedRevision: EXPECTED_REVISION_SCHEMA,
      id: z.string().optional(),
      type: NODE_TYPE_ENUM,
      position: z.object({ x: z.number(), y: z.number() }).optional(),
      label: z.string().optional(),
      prompt: z.string().optional(),
      negativePrompt: z.string().optional(),
      dialogueText: z.string().optional(),
      model: z.string().optional(),
      providerId: z.string().optional(),
      mode: z.string().optional(),
      aspectRatio: ASPECT_RATIO_ENUM.optional(),
      resolution: RESOLUTION_ENUM.optional(),
      durationSec: z.number().positive().max(60).optional(),
      generateAudio: z.boolean().optional(),
      voiceId: z.string().optional(),
      autoSelectVoice: z.boolean().optional().describe('Use the model default or first supported voice for a new voiceover.'),
      speakerVoice: z.string().optional(),
      audioTrackKind: z.enum(['voiceover', 'bgm', 'sfx']).optional(),
      seed: z.number().int().optional(),
      fps: z.number().positive().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      autoCreateWorkflow: z.boolean().optional(),
      presets: STYLE_PRESETS_SCHEMA,
      data: z.record(z.string(), z.unknown()).optional(),
    },
    handler: async (args, deps) => {
      const nodeType = args.type as NodeType;
      const dataPatch: Partial<CanvasNodeData> = {
        ...(args.data ?? {}),
        ...(args.label !== undefined ? { label: args.label } : {}),
        ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
        ...(args.negativePrompt !== undefined ? { negativePrompt: args.negativePrompt } : {}),
        ...(args.dialogueText !== undefined ? { dialogueText: args.dialogueText } : {}),
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.providerId !== undefined ? { providerId: args.providerId } : {}),
        ...(args.mode !== undefined ? { mode: args.mode } : {}),
        ...(args.aspectRatio !== undefined ? { aspectRatio: args.aspectRatio } : {}),
        ...(args.resolution !== undefined ? { resolution: args.resolution } : {}),
        ...(args.durationSec !== undefined ? { durationSec: args.durationSec } : {}),
        ...(args.generateAudio !== undefined ? { generateAudio: args.generateAudio } : {}),
        ...(args.voiceId !== undefined ? { voiceId: args.voiceId } : {}),
        ...(args.speakerVoice !== undefined ? { speakerVoice: args.speakerVoice } : {}),
        ...(args.audioTrackKind !== undefined ? { audioTrackKind: args.audioTrackKind } : {}),
        ...(args.seed !== undefined ? { seed: args.seed } : {}),
        ...(args.fps !== undefined ? { fps: args.fps } : {}),
        ...(args.width !== undefined ? { width: args.width } : {}),
        ...(args.height !== undefined ? { height: args.height } : {}),
        ...(args.autoCreateWorkflow !== undefined ? { autoCreateWorkflow: args.autoCreateWorkflow } : {}),
        ...(args.presets !== undefined ? { presets: args.presets } : {}),
      };
      if ('presets' in dataPatch) dataPatch.presets = normalizeNodeStylePresets(dataPatch.presets);
      const project = nodeType === 'image' ? await deps.projectStore.getProject(String(args.projectId)) : undefined;
      if ((nodeType === 'image' || nodeType === 'video') && typeof dataPatch.prompt === 'string' && dataPatch.prompt.trim()) {
        try {
          const curCanvas = await deps.projectStore.getCanvas(String(args.projectId), args.canvasId);
          const locked = applyContinuityLock(dataPatch.prompt, curCanvas.consistencyLock);
          if (locked.appliedLocks.length > 0) {
            dataPatch.prompt = locked.prompt;
            if (locked.negativePromptAddition && !dataPatch.negativePrompt?.trim()) {
              dataPatch.negativePrompt = locked.negativePromptAddition;
            }
          }
        } catch {
          // fail-open: preserve raw prompt if canvas pre-read fails
        }
      }
      const routing = await bindNewNodeModel(deps.providers, nodeType, dataPatch, {
        autoSelectVoice: args.autoSelectVoice, signal: deps.signal,
      });
      const { canvas, node } = await deps.projectStore.addNode(
        String(args.projectId), args.canvasId,
        {
          id: args.id, type: nodeType, locale: deps.locale,
          position: args.position,
          data: dataPatch,
        },
        args.expectedRevision ? { expectedRevision: String(args.expectedRevision) } : undefined,
      );
      reportCanvasCommit(deps, canvas);
      return {
        node,
        canvasId: canvas.id,
        canvasRevision: canvas.revision,
        nodeCount: canvas.nodes.length,
        ...routing?.report([node], canvas, project),
      };
    },
  },
  {
    name: 'opentv_update_node',
    title: 'Update Canvas Node',
    description: 'Update an existing node position or data fields (prompt, model, aspectRatio, durationSec, etc.).',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      expectedRevision: EXPECTED_REVISION_SCHEMA,
      nodeId: z.string().min(1),
      position: z.object({ x: z.number(), y: z.number() }).optional(),
      label: z.string().optional(),
      prompt: z.string().optional(),
      negativePrompt: z.string().optional(),
      dialogueText: z.string().optional(),
      model: z.string().optional(),
      providerId: z.string().optional(),
      mode: z.string().optional(),
      aspectRatio: ASPECT_RATIO_ENUM.optional(),
      resolution: RESOLUTION_ENUM.optional(),
      durationSec: z.number().positive().max(60).optional(),
      generateAudio: z.boolean().optional(),
      voiceId: z.string().optional(),
      speakerVoice: z.string().optional(),
      audioTrackKind: z.enum(['voiceover', 'bgm', 'sfx']).optional(),
      activeTakeIndex: z.number().int().min(0).optional(),
      presets: STYLE_PRESETS_SCHEMA,
      data: z.record(z.string(), z.unknown()).optional(),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const nodeId = String(args.nodeId);
      const expectedRevision = args.expectedRevision ? String(args.expectedRevision) : undefined;
      const rawDataObj =
        args.data && typeof args.data === 'object'
          ? (args.data as Record<string, unknown>)
          : undefined;
      const hasExplicitModel = args.model !== undefined || rawDataObj?.model !== undefined;
      const hasExplicitProviderId = args.providerId !== undefined || rawDataObj?.providerId !== undefined;
      const hasExplicitMode = args.mode !== undefined || rawDataObj?.mode !== undefined;
      const hasExplicitAudioTrackKind =
        args.audioTrackKind !== undefined || rawDataObj?.audioTrackKind !== undefined;
      const hasModelUpdate =
        hasExplicitModel || hasExplicitProviderId || hasExplicitMode || hasExplicitAudioTrackKind;
      let resolvedBinding:
        | Awaited<ReturnType<ProviderService['resolveNodeModelBinding']>>
        | undefined;
      const currentCanvas = hasModelUpdate ? await deps.projectStore.getCanvas(projectId, args.canvasId) : undefined;
      if (currentCanvas) {
        const target = currentCanvas.nodes.find((n) => n.id === nodeId);
        if (target) {
          const nextModel =
            args.model !== undefined
              ? String(args.model)
              : typeof rawDataObj?.model === 'string'
                ? rawDataObj.model
                : target.data.model;
          const nextProviderId = hasExplicitProviderId
            ? args.providerId !== undefined
              ? String(args.providerId)
              : typeof rawDataObj?.providerId === 'string'
                ? rawDataObj.providerId
                : undefined
            : hasExplicitModel
              ? undefined
              : target.data.providerId;
          const nextMode =
            args.mode !== undefined
              ? String(args.mode)
              : typeof rawDataObj?.mode === 'string'
                ? rawDataObj.mode
                : undefined;
          resolvedBinding = await deps.providers.resolveNodeModelBinding({
            nodeType: target.type,
            previousProviderId: target.data.providerId,
            model: nextModel,
            providerId: nextProviderId,
            ...modelUpdateModes(target, {
              model: nextModel,
              mode: nextMode,
              audioTrackKind: (args.audioTrackKind ?? rawDataObj?.audioTrackKind) as CanvasNodeData['audioTrackKind'],
            }),
            aspectRatio: (args.aspectRatio ?? rawDataObj?.aspectRatio ?? target.data.aspectRatio) as
              | AspectRatio
              | undefined,
            resolution:
              typeof (args.resolution ?? rawDataObj?.resolution ?? target.data.resolution) === 'string'
                ? String(args.resolution ?? rawDataObj?.resolution ?? target.data.resolution)
                : undefined,
            durationSec:
              typeof (args.durationSec ?? rawDataObj?.durationSec ?? target.data.durationSec) === 'number'
                ? Number(args.durationSec ?? rawDataObj?.durationSec ?? target.data.durationSec)
                : undefined,
          });
        }
      }
      const { canvasId, models } = await prepareAudioModelUpdate(
        deps.providers,
        async () => currentCanvas ?? deps.projectStore.getCanvas(projectId, args.canvasId),
        nodeId,
        { ...rawDataObj, ...args, ...resolvedBinding },
      );
      const { canvas, meta: node } = await deps.projectStore.mutateCanvas<CanvasNode>(
        projectId,
        canvasId ?? currentCanvas?.id ?? args.canvasId,
        async (current) => {
          const idx = current.nodes.findIndex((n) => n.id === nodeId);
          if (idx < 0) {
            throw new Error(`Node not found: ${nodeId}`);
          }
          const existing = current.nodes[idx]!;
          const rawData =
            args.data && typeof args.data === 'object'
              ? (args.data as Record<string, unknown>)
              : undefined;
          const requestedTake =
            args.activeTakeIndex !== undefined ? args.activeTakeIndex : rawData?.activeTakeIndex;
          const takePatch: Partial<CanvasNodeData> = {};
          if (requestedTake !== undefined) {
            const effectiveTakes = Array.isArray(rawData?.takeHistory)
              ? (rawData.takeHistory as NonNullable<CanvasNodeData['takeHistory']>)
              : existing.data.takeHistory ?? [];
            if (
              typeof requestedTake !== 'number' ||
              !Number.isInteger(requestedTake) ||
              requestedTake < 0 ||
              requestedTake >= effectiveTakes.length
            ) {
              throw new Error(
                `Invalid activeTakeIndex ${String(requestedTake)}; node "${nodeId}" has ${effectiveTakes.length} take(s).`,
              );
            }
            const chosen = effectiveTakes[requestedTake]!;
            const hasCallerTakeHistory = Array.isArray(rawData?.takeHistory);
            const enrichedOutputs = await enrichAssetRefsWithDimensions(
              {
                resolveAssetAbsolutePath: (pid, rel) => {
                  if (hasCallerTakeHistory && pid !== projectId) {
                    throw new Error('Cross-project asset probing is not permitted for caller-supplied takes');
                  }
                  return resolveInputAsset(deps.projectStore, pid, rel, projectAccess(deps));
                },
                probeVideoDimensions: async (absPath) => {
                  const probe = await ffmpegMedia.probeMedia(absPath);
                  return probe.width > 0 && probe.height > 0
                    ? { width: probe.width, height: probe.height }
                    : undefined;
                },
              },
              projectId,
              chosen.outputAssets,
            );
            takePatch.activeTakeIndex = requestedTake;
            if (enrichedOutputs.assets) {
              takePatch.outputAssets = enrichedOutputs.assets;
            }
            if (enrichedOutputs.changed) {
              takePatch.takeHistory = effectiveTakes.map((take, i) =>
                i === requestedTake ? { ...take, outputAssets: enrichedOutputs.assets } : take,
              );
            }
            if (chosen.textContent !== undefined) {
              takePatch.outputText = chosen.textContent;
            }
            // A visual take changes the selected result. Only explicit edits change the next request.
            const restoreSettings = existing.type !== 'image' && existing.type !== 'video';
            if (restoreSettings && chosen.modelId && args.model === undefined && rawData?.model === undefined) {
              takePatch.model = chosen.modelId;
              if (args.providerId === undefined && rawData?.providerId === undefined) {
                takePatch.providerId = chosen.providerId;
              }
            }
            if (
              restoreSettings &&
              chosen.aspectRatio !== undefined &&
              args.aspectRatio === undefined &&
              rawData?.aspectRatio === undefined
            ) {
              takePatch.aspectRatio = chosen.aspectRatio;
            }
            if (
              restoreSettings &&
              chosen.resolution !== undefined &&
              args.resolution === undefined &&
              rawData?.resolution === undefined
            ) {
              takePatch.resolution = chosen.resolution;
            }
            if (
              restoreSettings &&
              chosen.durationSec !== undefined &&
              args.durationSec === undefined &&
              rawData?.durationSec === undefined
            ) {
              takePatch.durationSec = chosen.durationSec;
            }
            if (chosen.costUsd !== undefined || (existing.type === 'video' && isOpenDesignVideoTake(chosen)))
              takePatch.lastCostUsd = chosen.costUsd;
            if (chosen.durationMs !== undefined) {
              takePatch.lastDurationMs = chosen.durationMs;
            }
          }
          const dataPatch: Partial<CanvasNodeData> = {
            ...(args.data ?? {}),
            ...(args.label !== undefined ? { label: args.label } : {}),
            ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
            ...(args.negativePrompt !== undefined ? { negativePrompt: args.negativePrompt } : {}),
            ...(args.dialogueText !== undefined ? { dialogueText: args.dialogueText } : {}),
            ...(args.model !== undefined ? { model: args.model } : {}),
            ...(args.providerId !== undefined ? { providerId: args.providerId } : {}),
            ...(args.mode !== undefined ? { mode: args.mode } : {}),
            ...(args.aspectRatio !== undefined ? { aspectRatio: args.aspectRatio } : {}),
            ...(args.resolution !== undefined ? { resolution: args.resolution } : {}),
            ...(args.durationSec !== undefined ? { durationSec: args.durationSec } : {}),
            ...(args.generateAudio !== undefined ? { generateAudio: args.generateAudio } : {}),
            ...(args.voiceId !== undefined ? { voiceId: args.voiceId } : {}),
            ...(args.speakerVoice !== undefined ? { speakerVoice: args.speakerVoice } : {}),
            ...(args.audioTrackKind !== undefined ? { audioTrackKind: args.audioTrackKind } : {}),
            ...(args.presets !== undefined ? { presets: args.presets } : {}),
            ...takePatch,
          };
          if ('presets' in dataPatch) dataPatch.presets = normalizeNodeStylePresets(dataPatch.presets);
          if (resolvedBinding) {
            if (resolvedBinding.clearModel) {
              dataPatch.model = undefined;
              dataPatch.providerId = undefined;
            } else {
              if (resolvedBinding.model !== undefined) dataPatch.model = resolvedBinding.model;
              if (resolvedBinding.providerId !== undefined) {
                dataPatch.providerId = resolvedBinding.providerId;
              } else if (hasExplicitModel && !hasExplicitProviderId) {
                dataPatch.providerId = undefined;
              }
              if (resolvedBinding.reconciledParams) Object.assign(dataPatch, resolvedBinding.reconciledParams);
            }
          }
          if (existing.type === 'audio') {
            if (args.speakerVoice !== undefined && args.voiceId === undefined) dataPatch.voiceId = args.speakerVoice;
            reconcileAudioNodeModelUpdate(existing.data, dataPatch, models);
          }
          const nextNode: CanvasNode = {
            ...existing,
            position: args.position ?? existing.position,
            data: {
              ...existing.data,
              ...dataPatch,
            },
          };
          const nextNodes = [...current.nodes];
          nextNodes[idx] = nextNode;
          return { patch: { nodes: nextNodes }, meta: nextNode };
        },
        expectedRevision ? { expectedRevision } : undefined,
      );
      reportCanvasCommit(deps, canvas, node);
      return {
        node,
        canvasId: canvas.id,
        canvasRevision: canvas.revision,
      };
    },
  },
  {
    name: 'opentv_delete_node',
    title: 'Delete Canvas Node',
    description: 'Delete a node and all edges connected to it from the canvas.',
    destructiveHint: true,
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      expectedRevision: EXPECTED_REVISION_SCHEMA,
      nodeId: z.string().min(1),
    },
    handler: async (args, deps) => {
      const canvas = await deps.projectStore.deleteNode(
        String(args.projectId),
        args.canvasId,
        String(args.nodeId),
        args.expectedRevision ? { expectedRevision: String(args.expectedRevision) } : undefined,
      );
      reportCanvasCommit(deps, canvas);
      return {
        ok: true,
        deletedNodeId: String(args.nodeId),
        canvasId: canvas.id,
        canvasRevision: canvas.revision,
        nodeCount: canvas.nodes.length,
        edgeCount: canvas.edges.length,
      };
    },
  },
  {
    name: 'opentv_connect_nodes',
    title: 'Connect Canvas Nodes',
    description: 'Connect an upstream source node to a downstream target node on the canvas.',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      expectedRevision: EXPECTED_REVISION_SCHEMA,
      source: z.string().min(1),
      target: z.string().min(1),
      sourceHandle: z.string().nullable().optional(),
      targetHandle: TARGET_HANDLE_SCHEMA,
      label: z.string().optional(),
    },
    handler: async (args, deps) => {
      const { canvas, edge } = await deps.projectStore.connectNodes(
        String(args.projectId),
        args.canvasId,
        {
          source: String(args.source),
          target: String(args.target),
          sourceHandle: args.sourceHandle,
          targetHandle: normalizeTargetHandle(args.targetHandle),
          label: args.label,
        },
        args.expectedRevision ? { expectedRevision: String(args.expectedRevision) } : undefined,
      );
      reportCanvasCommit(deps, canvas);
      return {
        edge,
        canvasId: canvas.id,
        canvasRevision: canvas.revision,
        edgeCount: canvas.edges.length,
      };
    },
  },
  {
    name: 'opentv_disconnect_nodes',
    title: 'Disconnect Canvas Nodes',
    description: 'Disconnect an edge by edgeId or by (source, target) node IDs.',
    destructiveHint: true,
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      expectedRevision: EXPECTED_REVISION_SCHEMA,
      edgeId: z.string().optional(),
      source: z.string().optional(),
      target: z.string().optional(),
    },
    handler: async (args, deps) => {
      if (!args.edgeId && !(args.source && args.target)) {
        throw new Error('Provide edgeId or both source and target');
      }
      const canvas = await deps.projectStore.disconnectNodes(
        String(args.projectId),
        args.canvasId,
        {
          edgeId: args.edgeId,
          source: args.source,
          target: args.target,
        },
        args.expectedRevision ? { expectedRevision: String(args.expectedRevision) } : undefined,
      );
      reportCanvasCommit(deps, canvas);
      return {
        ok: true,
        canvasId: canvas.id,
        canvasRevision: canvas.revision,
        edgeCount: canvas.edges.length,
      };
    },
  },
  {
    name: 'opentv_batch_build_workflow',
    title: 'Batch Build Workflow',
    description: 'Atomically add/replace multiple nodes and connecting edges on a canvas in one call.',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      expectedRevision: EXPECTED_REVISION_SCHEMA,
      replaceExisting: z.boolean().optional(),
      nodes: z.array(
        z.object({
          id: z.string().optional(),
          key: z.string().optional(),
          refId: z.string().optional(),
          type: NODE_TYPE_ENUM,
          position: z.object({ x: z.number(), y: z.number() }).optional(),
          label: z.string().optional(),
          prompt: z.string().optional(),
          negativePrompt: z.string().optional(),
          dialogueText: z.string().optional(),
          model: z.string().optional(),
          providerId: z.string().optional(),
          mode: z.string().optional(),
          aspectRatio: ASPECT_RATIO_ENUM.optional(),
          resolution: RESOLUTION_ENUM.optional(),
          durationSec: z.number().positive().max(60).optional(),
          generateAudio: z.boolean().optional(),
          voiceId: z.string().optional(),
          speakerVoice: z.string().optional(),
          audioTrackKind: z.enum(['voiceover', 'bgm', 'sfx']).optional(),
          seed: z.number().int().optional(),
          fps: z.number().positive().optional(),
          width: z.number().int().positive().optional(),
          height: z.number().int().positive().optional(),
          autoCreateWorkflow: z.boolean().optional(),
          presets: STYLE_PRESETS_SCHEMA,
          data: z.record(z.string(), z.unknown()).optional(),
        }),
      ),
      edges: z
        .array(
          z.object({
            id: z.string().optional(),
            source: z.string().min(1).optional(),
            target: z.string().min(1).optional(),
            sourceKey: z.string().min(1).optional(),
            targetKey: z.string().min(1).optional(),
            sourceHandle: z.string().nullable().optional(),
            targetHandle: TARGET_HANDLE_SCHEMA,
            label: z.string().optional(),
          }),
        )
        .optional(),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const rawNodes = args.nodes as Array<Record<string, any>>;
      const project = rawNodes.some(node => node.type === 'image') ? await deps.projectStore.getProject(projectId) : undefined;
      const routing = await loadGraphModels(deps.providers, rawNodes.map(node => ({ ...node.data, ...node })));
      const edges = (args.edges ?? []) as Array<Partial<CanvasEdge> & { sourceKey?: string; targetKey?: string }>;
      const normalizedEdges = edges.map(edge => ({
        ...edge,
        targetHandle: normalizeTargetHandle(edge.targetHandle),
      }));

      const aliasTypeMap = new Map<string, NodeType>();
      for (const rawNode of rawNodes) {
        for (const alias of [rawNode.id, rawNode.key, rawNode.refId]) {
          if (typeof alias === 'string' && alias.trim()) {
            aliasTypeMap.set(alias, rawNode.type as NodeType);
          }
        }
      }
      const legacyImgCount = new Map<string, number>();
      const explicitFirstFrame = new Set<string>();
      const explicitLastFrame = new Set<string>();
      const incomingRefImage = new Set<string>();
      const incomingVideoInput = new Set<string>();
      for (const rawEdge of normalizedEdges) {
        const src = rawEdge.source ?? rawEdge.sourceKey;
        const tgt = rawEdge.target ?? rawEdge.targetKey;
        if (typeof src !== 'string' || typeof tgt !== 'string') continue;
        const srcType = aliasTypeMap.get(src);
        const tgtHandle = rawEdge.targetHandle;
        if (srcType === 'image') {
          if (tgtHandle === 'first_frame') {
            explicitFirstFrame.add(tgt);
          } else if (tgtHandle === 'last_frame') {
            explicitLastFrame.add(tgt);
          } else if (!tgtHandle || tgtHandle === 'in') {
            legacyImgCount.set(tgt, (legacyImgCount.get(tgt) ?? 0) + 1);
            incomingRefImage.add(tgt);
          } else {
            incomingRefImage.add(tgt);
          }
        } else if (srcType === 'video') {
          incomingVideoInput.add(tgt);
        }
      }

      const resolvedBindings = await Promise.all(
        rawNodes.map((rawNode) => {
          const aliases = [
            ...new Set(
              [rawNode.id, rawNode.key, rawNode.refId].filter(
                (v): v is string => typeof v === 'string' && v.trim().length > 0,
              ),
            ),
          ];
          const legacyCount = aliases.reduce((sum, a) => sum + (legacyImgCount.get(a) ?? 0), 0);
          const hasFirst = aliases.some((a) => explicitFirstFrame.has(a)) || legacyCount >= 1;
          const hasLast = aliases.some((a) => explicitLastFrame.has(a)) || legacyCount >= 2;
          const hasRef = aliases.some((a) => incomingRefImage.has(a));
          const hasVidIn = aliases.some((a) => incomingVideoInput.has(a));
          const mergedData = (rawNode.data && typeof rawNode.data === 'object'
            ? rawNode.data
            : {}) as Record<string, unknown>;
          return deps.providers.resolveNodeModelBinding({
            graphMedia: routing?.select,
            nodeType: rawNode.type as NodeType,
            model:
              rawNode.model !== undefined
                ? String(rawNode.model)
                : typeof mergedData.model === 'string'
                  ? mergedData.model
                  : undefined,
            providerId:
              rawNode.providerId !== undefined
                ? String(rawNode.providerId)
                : typeof mergedData.providerId === 'string'
                  ? mergedData.providerId
                  : undefined,
            mode:
              rawNode.mode !== undefined
                ? String(rawNode.mode)
                : typeof mergedData.mode === 'string'
                  ? mergedData.mode
                  : undefined,
            audioTrackKind: audioTrackForBinding({ ...mergedData, ...rawNode }),
            hasFirstFrame: hasFirst,
            hasLastFrame: hasLast,
            hasReferenceImages: hasRef,
            hasVideoInput: hasVidIn,
            aspectRatio: (rawNode.aspectRatio ?? mergedData.aspectRatio) as AspectRatio | undefined,
            resolution:
              typeof (rawNode.resolution ?? mergedData.resolution) === 'string'
                ? String(rawNode.resolution ?? mergedData.resolution)
                : undefined,
            durationSec:
              typeof (rawNode.durationSec ?? mergedData.durationSec) === 'number'
                ? Number(rawNode.durationSec ?? mergedData.durationSec)
                : undefined,
          });
        }),
      );
      const names = await deps.projectStore.creationNames(deps.locale);
      const { canvas: updated, meta } = await deps.projectStore.mutateCanvas(
        projectId,
        args.canvasId,
        (canvas) => {
          const baseNodes: CanvasNode[] = args.replaceExisting ? [] : [...canvas.nodes];
          const baseEdges: CanvasEdge[] = args.replaceExisting ? [] : [...canvas.edges];

          const existingIds = new Set(baseNodes.map((n) => n.id));
          const aliasToNodeId = new Map<string, string>();
          const addedNodes: CanvasNode[] = [];

          for (let nodeIdx = 0; nodeIdx < rawNodes.length; nodeIdx++) {
            const rawNode = rawNodes[nodeIdx]!;
            const binding = resolvedBindings[nodeIdx];
            const nodeType = rawNode.type as NodeType;
            const rawAlias = rawNode.id ?? rawNode.key ?? rawNode.refId;
            const requestedId = rawAlias ? sanitizeId(String(rawAlias)) : `node-${randomUUID().slice(0, 8)}`;
            const nodeId = existingIds.has(requestedId)
              ? `${requestedId}-${randomUUID().slice(0, 4)}`
              : requestedId;
            existingIds.add(nodeId);
            for (const alias of [rawNode.id, rawNode.key, rawNode.refId]) {
              if (typeof alias === 'string' && alias.trim()) {
                aliasToNodeId.set(alias, nodeId);
              }
            }

            const idx = baseNodes.length;
            const position = rawNode.position ?? {
              x: 100 + (idx % 4) * 340,
              y: 100 + Math.floor(idx / 4) * 260,
            };
            const nodeData: CanvasNodeData = {
              label: rawNode.label ?? names.nodes[nodeType],
              nodeType,
              status: 'idle',
              ...(rawNode.data ?? {}),
              ...(rawNode.prompt !== undefined ? { prompt: rawNode.prompt } : {}),
              ...(rawNode.negativePrompt !== undefined ? { negativePrompt: rawNode.negativePrompt } : {}),
              ...(rawNode.dialogueText !== undefined ? { dialogueText: rawNode.dialogueText } : {}),
              ...(rawNode.model !== undefined ? { model: rawNode.model } : {}),
              ...(rawNode.providerId !== undefined ? { providerId: rawNode.providerId } : {}),
              ...(rawNode.mode !== undefined ? { mode: rawNode.mode } : {}),
              ...(rawNode.aspectRatio !== undefined ? { aspectRatio: rawNode.aspectRatio } : {}),
              ...(rawNode.resolution !== undefined ? { resolution: rawNode.resolution } : {}),
              ...(rawNode.durationSec !== undefined ? { durationSec: rawNode.durationSec } : {}),
              ...(rawNode.generateAudio !== undefined ? { generateAudio: rawNode.generateAudio } : {}),
              ...(rawNode.voiceId !== undefined ? { voiceId: rawNode.voiceId } : {}),
              ...(rawNode.speakerVoice !== undefined ? { speakerVoice: rawNode.speakerVoice } : {}),
              ...(rawNode.audioTrackKind !== undefined ? { audioTrackKind: rawNode.audioTrackKind } : {}),
              ...(rawNode.seed !== undefined ? { seed: rawNode.seed } : {}),
              ...(rawNode.fps !== undefined ? { fps: rawNode.fps } : {}),
              ...(rawNode.width !== undefined ? { width: rawNode.width } : {}),
              ...(rawNode.height !== undefined ? { height: rawNode.height } : {}),
              ...(rawNode.autoCreateWorkflow !== undefined ? { autoCreateWorkflow: rawNode.autoCreateWorkflow } : {}),
              ...(rawNode.presets !== undefined ? { presets: rawNode.presets } : {}),
            };
            if ('presets' in nodeData) nodeData.presets = normalizeNodeStylePresets(nodeData.presets);
            if (binding) {
              if (binding.clearModel) {
                nodeData.model = undefined;
                nodeData.providerId = undefined;
              } else {
                if (binding.model !== undefined) nodeData.model = binding.model;
                if (binding.providerId !== undefined) nodeData.providerId = binding.providerId;
                if (binding.reconciledParams) Object.assign(nodeData, binding.reconciledParams);
              }
            }
            if (nodeType === 'audio' && (binding?.model || binding?.providerId)) routing?.bind(nodeType, nodeData, false);
            const node: CanvasNode = {
              id: nodeId,
              type: nodeType,
              position,
              data: nodeData,
            };
            baseNodes.push(node);
            addedNodes.push(node);
          }

          const addedEdges: CanvasEdge[] = [];
          for (const rawEdge of normalizedEdges) {
            const rawSource = rawEdge.source ?? rawEdge.sourceKey;
            const rawTarget = rawEdge.target ?? rawEdge.targetKey;
            if (typeof rawSource !== 'string' || !rawSource.trim()) {
              throw new Error('Edge is missing required source (or sourceKey)');
            }
            if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
              throw new Error('Edge is missing required target (or targetKey)');
            }
            const source = aliasToNodeId.get(rawSource) ?? String(rawSource);
            const target = aliasToNodeId.get(rawTarget) ?? String(rawTarget);
            if (!existingIds.has(source)) {
              throw new Error(`Source node not found: ${source}`);
            }
            if (!existingIds.has(target)) {
              throw new Error(`Target node not found: ${target}`);
            }
            if (source === target) {
              throw new Error(`Cannot connect node ${source} to itself`);
            }
            const duplicate = baseEdges.some(
              (e) =>
                e.source === source &&
                e.target === target &&
                (e.sourceHandle ?? null) === (rawEdge.sourceHandle ?? null) &&
                (e.targetHandle ?? null) === (rawEdge.targetHandle ?? null),
            );
            if (duplicate) continue;

            const edge: CanvasEdge = {
              id: rawEdge.id ?? `edge-${source}-${target}-${randomUUID().slice(0, 4)}`,
              source,
              target,
              ...(rawEdge.sourceHandle !== undefined ? { sourceHandle: rawEdge.sourceHandle } : {}),
              ...(rawEdge.targetHandle !== undefined ? { targetHandle: rawEdge.targetHandle } : {}),
              ...(rawEdge.label !== undefined ? { label: rawEdge.label } : {}),
            };
            baseEdges.push(edge);
            addedEdges.push(edge);
          }

          const { nodes: laidOutNodes } = ensureNonOverlappingLayout(baseNodes, baseEdges, undefined, {
            newNodeIds: new Set(addedNodes.map((n) => n.id)),
          });
          const laidOutById = new Map(laidOutNodes.map((n) => [n.id, n]));
          const syncedAddedNodes = addedNodes.map((n) => laidOutById.get(n.id) ?? n);
          return {
            patch: { nodes: laidOutNodes, edges: baseEdges },
            meta: { addedNodes: syncedAddedNodes, addedEdges, aliasToNodeId },
          };
        },
        args.expectedRevision ? { expectedRevision: String(args.expectedRevision) } : undefined,
      );
      rememberCurrent(deps, updated.projectId, updated.id);
      emitEvent({
        type: 'canvas:updated',
        projectId: updated.projectId,
        canvasId: updated.id,
        payload: { canvas: updated },
      });
      return {
        canvas: updated,
        canvasRevision: updated.revision,
        addedNodeCount: meta.addedNodes.length,
        addedEdgeCount: meta.addedEdges.length,
        addedNodes: meta.addedNodes,
        ...routing?.report(meta.addedNodes, updated, project),
        addedEdges: meta.addedEdges,
        idMap: Object.fromEntries(meta.aliasToNodeId.entries()),
      };
    },
  },
  {
    name: 'opentv_run_node',
    title: 'Run Canvas Node',
    description: 'Execute a single canvas node (text/director/image/video/audio/editor) and save generated assets locally.',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      nodeId: z.string().min(1),
      autoCreateWorkflow: z.boolean().optional(),
      overrides: z
        .object({
          model: z.string().optional(),
          prompt: z.string().optional(),
          dialogueText: z.string().optional(),
          aspectRatio: ASPECT_RATIO_ENUM.optional(),
          resolution: RESOLUTION_ENUM.optional(),
          durationSec: z.number().positive().max(60).optional(),
          generateAudio: z.boolean().optional(),
          mode: z.string().optional(),
        })
        .optional(),
      requiredProviderId: z.string().trim().min(1).max(100).optional()
        .describe('Standalone MCP media source. Studio uses the user’s turn settings.'),
      expectedRevision: EXPECTED_REVISION_SCHEMA,
      idempotencyKey: z.string().min(1).max(128).optional(),
    },
    handler: async (args, deps) => {
      const result = await deps.executor.runNode(
        String(args.projectId),
        args.canvasId,
        String(args.nodeId),
        {
          ...(deps.turn?.executionOptions(args.nodeId) ?? {
            guarded: true,
            expectedRevision: args.expectedRevision,
            idempotencyKey: args.idempotencyKey,
            requiredProviderId: args.requiredProviderId,
          }),
          autoCreateWorkflow: args.autoCreateWorkflow,
          overrides: args.overrides,
          canAccessProject: workflowAccess(deps, String(args.projectId)),
          locale: deps.locale, conversationKey: deps.conversationKey,
          signal: deps.signal,
          externalMcp: !deps.turn,
          tracking: {
            ctx: deps.trackingContext,
            caller: deps.turn ? 'agent' : 'external_mcp',
            chatId: deps.turn?.chatId,
            turnId: deps.turn?.turnId,
            runScope: 'single_node',
          },
        },
      );
      deps.onCanvasCommit?.(result.canvas);
      rememberCurrent(deps, result.canvas.projectId, result.canvas.id);
      const studioUrl = await buildStudioPreviewUrl(deps, {
        projectId: result.canvas.projectId,
        canvasId: result.canvas.id,
      });
      return {
        canvasRevision: result.canvas.revision,
        node: result.node,
        job: result.job,
        canvasId: result.canvas.id,
        studioUrl,
      };
    },
  },
  {
    name: 'opentv_run_workflow',
    title: 'Run Canvas Workflow',
    description: 'Run only the named nodes in dependency order. Provide non-empty nodeIds OR all:true for an explicitly authorized whole-canvas run.',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      nodeIds: z.array(z.string().min(1)).min(1).optional(),
      all: z.literal(true).optional(),
      concurrency: z.number().int().positive().max(8).optional(),
      stopOnError: z.boolean().optional(),
      requiredProviderId: z.string().trim().min(1).max(100).optional()
        .describe('Standalone MCP media source. Studio uses the user’s turn settings.'),
      expectedRevision: EXPECTED_REVISION_SCHEMA,
      idempotencyKey: z.string().min(1).max(128).optional(),
    },
    handler: async (args, deps) => {
      const result = await deps.executor.runWorkflow(
        String(args.projectId),
        args.canvasId,
        {
          ...parseWorkflowScope(args),
          ...(deps.turn?.executionOptions() ?? {
            guarded: true,
            expectedRevision: args.expectedRevision,
            idempotencyKey: args.idempotencyKey,
            requiredProviderId: args.requiredProviderId,
          }),
          concurrency: args.concurrency,
          stopOnError: args.stopOnError,
          canAccessProject: workflowAccess(deps, String(args.projectId)),
          locale: deps.locale, conversationKey: deps.conversationKey,
          signal: deps.signal,
          tracking: {
            ctx: deps.trackingContext,
            caller: deps.turn ? 'agent' : 'external_mcp',
            chatId: deps.turn?.chatId,
            turnId: deps.turn?.turnId,
          },
        },
      );
      rememberCurrent(deps, result.canvas.projectId, result.canvas.id);
      const studioUrl = await buildStudioPreviewUrl(deps, {
        projectId: result.canvas.projectId,
        canvasId: result.canvas.id,
      });
      return {
        job: result.job,
        canvas: result.canvas,
        studioUrl,
      };
    },
  },
  {
    name: 'opentv_list_models',
    title: 'List Available AI Models',
    description:
      'List curated & live models across OpenDesign, AtlasCloud, and configured BYOK providers with real credential-checked availability (`available` / `unavailableReason`), pricing, costTier, and inputContract parameter constraints. Prefer the compatible `isUserDefault: true` model unless the user chose another. For a partial catalog, query a specific ID for details. Always pick models with `available: true` (or omit `model` when adding nodes so the server binds the signed-in channel automatically).',
    readOnlyHint: true,
    inputShape: {
      modality: z.enum(['text', 'image', 'video', 'audio']).optional(),
      providerId: z.string().optional(),
      query: z.string().optional(),
      costTier: z.enum(['budget-10x', 'standard', 'flagship']).optional(),
      supportsFirstLastFrame: z.boolean().optional(),
      supportsReferenceImages: z.boolean().optional(),
      supportsAudioOutput: z.boolean().optional(),
      refresh: z.boolean().optional(),
      limit: z.number().int().positive().max(500).optional(),
    },
    handler: async (args, deps) => {
      let models = await deps.providers.listModels({
        modality: args.modality as ModelModality | undefined,
        providerId: args.providerId,
        query: args.query,
        refresh: args.refresh, retry: 'manual',
      });
      if (args.costTier) {
        models = models.filter((m) => m.costTier === args.costTier);
      }
      if (args.supportsFirstLastFrame !== undefined) {
        models = models.filter(
          (m) => Boolean(m.supportsFirstLastFrame) === Boolean(args.supportsFirstLastFrame),
        );
      }
      if (args.supportsReferenceImages !== undefined) {
        models = models.filter(
          (m) => Boolean(m.supportsReferenceImages) === Boolean(args.supportsReferenceImages),
        );
      }
      if (args.supportsAudioOutput !== undefined) {
        models = models.filter(
          (m) => Boolean(m.supportsAudioOutput) === Boolean(args.supportsAudioOutput),
        );
      }
      if (deps.projectScope) models = models.filter(isModelAvailable);
      const defaults = await deps.providers.getConfiguredModelDefaults();
      const ranked = rankAgentModels(models, defaults);
      const totalCount = models.length;
      const availableCount = models.filter(isModelAvailable).length;
      const unavailableCount = totalCount - availableCount;
      const limit = typeof args.limit === 'number' ? args.limit : 60;
      return {
        models: ranked.slice(0, limit).map((m) => {
          const available = isModelAvailable(m);
          const unavailableReason = !available
            ? (m.unavailableReason ?? m.disabledReason ?? 'Provider credentials missing or model unavailable')
            : undefined;
          return {
            ...m,
            available,
            ...(unavailableReason ? { disabledReason: unavailableReason, unavailableReason } : {}),
            inputContract: toModelInputContract(m),
          };
        }),
        totalCount,
        availableCount,
        unavailableCount,
        ...(args.providerId && args.modality === 'audio' && !args.query && !availableCount &&
          { reason: `Provider "${args.providerId}" 没有可用的 TTS 模型，请先确认配音渠道。` }),
      };
    },
  },
  {
    ...extractFrameTool,
    handler: (args, deps) => extractFrameTool.run(args as ExtractFrameArgs, deps.projectStore,
      workflowAccess(deps, String(args.projectId)), deps.signal, deps.onCanvasCommit),
  },
  {
    name: 'opentv_list_assets',
    title: 'List Project Assets',
    description: 'List local media assets (characters, keyframes, video clips, audio stems, final renders) in a project.',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().min(1),
      kind: z.enum(['image', 'video', 'audio', 'script', 'other']).optional(),
      category: ASSET_CATEGORY_ENUM.optional(),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const assets = await deps.projectStore.listProjectAssets(projectId, {
        kind: args.kind as AssetKind | undefined, category: args.category as AssetCategory | undefined,
      });
      return { projectId, assets, totalCount: assets.length };
    },
  },
  {
    name: 'opentv_import_asset',
    title: 'Import Local Asset to Project & Canvas',
    description:
      'Import a local image, video, audio, or script file into project assets/ in one step (or reference an existing project assetRelativePath), and optionally attach it to a canvas node or create a new media node.',
    inputShape: {
      projectId: z.string().min(1),
      sourcePath: z.string().min(1).optional(),
      assetRelativePath: z.string().min(1).optional(),
      filename: z.string().min(1).optional(),
      category: ASSET_CATEGORY_ENUM.optional(),
      role: ASSET_ROLE_ENUM.optional(),
      canvasId: z.string().optional(),
      attachToNodeId: z.string().min(1).optional(),
      attachTarget: z.enum(['input', 'output']).optional(),
      createNode: z.boolean().optional(),
      nodeLabel: z.string().optional(),
      position: z.object({ x: z.number(), y: z.number() }).optional(),
      expectedRevision: EXPECTED_REVISION_SCHEMA,
    },
    handler: async (args, deps) => {
      const result = await importProjectAssetAndAttach({
        signal: deps.signal,
        projectStore: deps.projectStore,
        projectId: String(args.projectId),
        sourcePath: args.sourcePath ? String(args.sourcePath) : undefined,
        assetRelativePath: args.assetRelativePath ? String(args.assetRelativePath) : undefined,
        filename: args.filename ? String(args.filename) : undefined,
        category: args.category as AssetCategory | undefined,
        role: args.role as AssetRole | undefined,
        canvasId: args.canvasId,
        attachToNodeId: args.attachToNodeId ? String(args.attachToNodeId) : undefined,
        attachTarget: args.attachTarget as 'input' | 'output' | undefined,
        createNode: args.createNode === true,
        nodeLabel: args.nodeLabel,
        position: args.position,
        expectedRevision: args.expectedRevision ? String(args.expectedRevision) : undefined,
      });

      if (result.canvas) deps.onCanvasCommit?.(result.canvas);
      rememberCurrent(deps, result.projectId, result.canvas?.id ?? args.canvasId);

      return {
        ok: true,
        projectId: result.projectId,
        asset: result.asset,
        ...(result.canvas
          ? {
              canvasId: result.canvas.id,
              canvasRevision: result.canvas.revision,
              node: result.node,
            }
          : {}),
      };
    },
  },
  {
    name: 'opentv_analyze_reference',
    title: 'Ingest & Break Down Reference Video',
    description:
      'Ingest a reference short-drama URL (Douyin/Bilibili/YouTube/Xiaohongshu/MP4) or local/project video, optionally trim [startSec, endSec], detect shot cuts with FFmpeg, extract representative frames and audio into the project, and return structured shot metadata for visual breakdown & adaptation workflow authoring.',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      videoUrl: z.string().url().optional(),
      filePath: z.string().min(1).optional(),
      relativePath: z.string().min(1).optional(),
      startSec: z.number().finite().nonnegative().optional(),
      endSec: z.number().finite().positive().optional(),
      maxDurationSec: z.number().finite().min(1).max(300).optional(),
      maxShots: z.number().int().min(1).max(60).optional(),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const sources = [args.videoUrl, args.filePath, args.relativePath].filter(Boolean);
      if (sources.length !== 1) {
        throw new Error('Provide exactly one of videoUrl, filePath, or relativePath.');
      }

      const project = await deps.projectStore.getProject(projectId);
      const canvas = await deps.projectStore.getCanvas(projectId, args.canvasId ? String(args.canvasId) : undefined);
      const maxDurationSec =
        typeof args.maxDurationSec === 'number' ? Math.max(1, Math.min(300, args.maxDurationSec)) : 180;
      const maxShots =
        typeof args.maxShots === 'number' ? Math.max(1, Math.min(60, Math.floor(args.maxShots))) : 30;

      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-adapt-ref-'));
      try {
        let srcPath: string;
        if (args.videoUrl) {
          srcPath = await downloadVideo(String(args.videoUrl), tmpDir);
        } else if (args.filePath) {
          const validated = await validateExternalMediaPath(String(args.filePath), {
            allowedExtensions: VIDEO_EXTENSIONS,
            projectsRoot: deps.projectStore.projectsRoot,
          });
          srcPath = validated.realPath;
        } else {
          srcPath = await deps.projectStore.resolveAssetAbsolutePath(projectId, String(args.relativePath));
        }

        const probe = await probeRemakeInput(srcPath, 'video');
        if (probe.durationSec > 14400) {
          throw new Error('Reference videos over 4 hours are not supported.');
        }

        const start = typeof args.startSec === 'number' ? args.startSec : 0;
        const requestedEnd = typeof args.endSec === 'number' ? args.endSec : start + maxDurationSec;
        const end = Math.min(requestedEnd, probe.durationSec, start + maxDurationSec);
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < 0.5) {
          throw new Error('Invalid trim range: endSec must be at least 0.5s after startSec within the source duration.');
        }

        let workingVideo = srcPath;
        if (start > 0 || end < probe.durationSec) {
          const trimmedPath = path.join(tmpDir, 'reference-trim.mp4');
          await trimRemakeSource(srcPath, trimmedPath, start, end - start);
          workingVideo = trimmedPath;
        }

        const detected = await detectRemakeShots(workingVideo, { maxDurationSec, maxShots });
        const extractDir = path.join(tmpDir, 'shots');
        const extracted = await extractShotAssets(workingVideo, detected.shots, extractDir, detected.hasAudio);

        const importedVideo = await deps.projectStore.importAssetFile(projectId, workingVideo, {
          filename: 'reference-source.mp4',
          role: 'reference',
          canvasId: canvas.id,
          source: 'uploaded',
        });
        const importedAudio = extracted.fullAudioPath
          ? await deps.projectStore.importAssetFile(projectId, extracted.fullAudioPath, {
              filename: path.basename(extracted.fullAudioPath),
              role: 'voiceover',
              canvasId: canvas.id,
              source: 'generated',
            })
          : null;

        const shots: Array<{
          index: number;
          startSec: number;
          endSec: number;
          durationSec: number;
          frameRelativePath: string;
          frameAbsolutePath: string;
        }> = [];
        for (const shot of detected.shots) {
          const assetPaths = extracted.shots[shot.index];
          const importedFrame = await deps.projectStore.importAssetFile(projectId, assetPaths.framePath, {
            filename: `adapt-ref-shot-${String(shot.index + 1).padStart(2, '0')}.jpg`,
            role: 'first_frame',
            canvasId: canvas.id,
            source: 'generated',
          });
          const frameAbsolutePath = await deps.projectStore.resolveAssetAbsolutePath(
            projectId,
            importedFrame.relativePath,
          );
          shots.push({
            index: shot.index,
            startSec: shot.startSec,
            endSec: shot.endSec,
            durationSec: shot.durationSec,
            frameRelativePath: importedFrame.relativePath,
            frameAbsolutePath,
          });
        }

        const manifestRelPath = path.posix.join('sessions', 'adaptation', 'reference-shots.json');
        const manifestAbsPath = path.join(project.rootDir, 'sessions', 'adaptation', 'reference-shots.json');
        await mkdir(path.dirname(manifestAbsPath), { recursive: true });
        await writeFile(
          manifestAbsPath,
          JSON.stringify(
            {
              projectId,
              canvasId: canvas.id,
              sourceKind: args.videoUrl ? 'url' : args.filePath ? 'file' : 'asset',
              trimRange: { startSec: start, endSec: end },
              aspectRatio: detected.aspectRatio,
              width: detected.width,
              height: detected.height,
              durationSec: detected.durationSec,
              hasAudio: detected.hasAudio,
              sourceVideoRelativePath: importedVideo.relativePath,
              audioRelativePath: importedAudio?.relativePath ?? null,
              shots: shots.map(({ frameAbsolutePath: _abs, ...portable }) => portable),
              createdAt: new Date().toISOString(),
            },
            null,
            2,
          ),
          'utf8',
        );

        emitEvent({
          type: 'assets:updated',
          projectId,
          canvasId: canvas.id,
          payload: { assetCount: shots.length + 1 + (importedAudio ? 1 : 0) },
        });
        if (deps.state) {
          deps.state.currentProjectId = projectId;
          deps.state.currentCanvasId = canvas.id;
        }

        const sourceVideoAbsolutePath = await deps.projectStore.resolveAssetAbsolutePath(
          projectId,
          importedVideo.relativePath,
        );
        const audioAbsolutePath = importedAudio
          ? await deps.projectStore.resolveAssetAbsolutePath(projectId, importedAudio.relativePath)
          : null;

        return {
          ok: true,
          projectId,
          canvasId: canvas.id,
          aspectRatio: detected.aspectRatio,
          width: detected.width,
          height: detected.height,
          durationSec: detected.durationSec,
          hasAudio: detected.hasAudio,
          trimRange: { startSec: start, endSec: end },
          sourceVideo: {
            relativePath: importedVideo.relativePath,
            absolutePath: sourceVideoAbsolutePath,
          },
          audioTrack: importedAudio && audioAbsolutePath
            ? { relativePath: importedAudio.relativePath, absolutePath: audioAbsolutePath }
            : null,
          manifestPath: manifestRelPath,
          shotCount: shots.length,
          shots,
          nextStepHint:
            'Inspect the extracted shot frames visually (via OpenDesign VLM or native vision), summarize characters, power/conflict relationships, and viral hooks, propose 3 adaptation directions, then build the adapted canvas workflow with opentv_extract_entities + opentv_batch_build_workflow. Read opentv://skills/drama-adaptation for full director rules.',
        };
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    },
  },
  {
    name: 'opentv_inspect_media',
    title: 'Inspect Media with FFprobe',
    description:
      'Validate local video, audio, or image assets (by project relativePath, canvas nodeId outputs, or direct filePath) with FFprobe to verify playability, duration, resolution, FPS, and codecs.',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().min(1).optional(),
      canvasId: z.string().optional(),
      nodeId: z.string().min(1).optional(),
      relativePath: z.string().min(1).optional(),
      filePath: z.string().min(1).optional(),
    },
    handler: async (args, deps) => {
      if (args.projectId && args.nodeId && !args.relativePath && !args.filePath) {
        const projectId = String(args.projectId);
        const canvas = await deps.projectStore.getCanvas(projectId, args.canvasId);
        const nodeId = String(args.nodeId);
        const node = canvas.nodes.find((n) => n.id === nodeId);
        if (!node) {
          throw new Error(`Node not found: ${nodeId}`);
        }
        const outputs = node.data.outputAssets ?? [];
        const inspected = await Promise.all(
          outputs.map(async (out) => {
            const abs = await deps.projectStore.resolveAssetAbsolutePath(projectId, out.relativePath);
            return inspectLocalMediaFile(abs, out.relativePath);
          }),
        );
        return {
          ok: inspected.length > 0 && inspected.every((item) => item.ok === true),
          projectId,
          canvasId: canvas.id,
          nodeId,
          assetCount: inspected.length,
          allPlayable: inspected.length > 0 && inspected.every((item) => item.ok === true),
          assets: inspected,
        };
      }

      if (args.projectId && args.relativePath) {
        const projectId = String(args.projectId);
        const rel = String(args.relativePath);
        const abs = await deps.projectStore.resolveAssetAbsolutePath(projectId, rel);
        return {
          projectId,
          ...(await inspectLocalMediaFile(abs, rel)),
        };
      }

      if (args.filePath) {
        const validated = await validateExternalMediaPath(String(args.filePath), {
          allowedExtensions: ALLOWED_MEDIA_EXTENSIONS,
          projectsRoot: deps.projectStore.projectsRoot,
        });
        return inspectLocalMediaFile(validated.realPath);
      }

      throw new Error(
        'Provide either (projectId + relativePath), (projectId + nodeId), or filePath to inspect media.',
      );
    },
  },
  {
    name: 'opentv_stitch_video',
    title: 'Stitch Video with FFmpeg',
    description: 'Normalize and concatenate video clips plus optional voiceover/BGM/SFX audio tracks into a playable final MP4.',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      clipPaths: z.array(z.string().min(1)).min(1),
      clipConfigs: z
        .array(
          z.object({
            trimStartSec: z.number().nonnegative().optional(),
            trimEndSec: z.number().positive().optional(),
            durationSec: z.number().positive().optional(),
            speed: z.number().min(0.5).max(2).optional(),
            speedSegments: z
              .array(
                z.object({
                  startSec: z.number().nonnegative(),
                  endSec: z.number().positive(),
                  speed: z.number().min(0.5).max(2),
                }),
              )
              .optional(),
            preservePitch: z.boolean().optional(),
            zoom: z.number().min(1).max(3).optional(),
            zoomEnd: z.number().min(1).max(3).optional(),
            zoomEasing: z.enum(['linear', 'easeInOut', 'easeOut']).optional(),
            zoomKeyframes: z
              .array(
                z.object({
                  atSec: z.number().nonnegative(),
                  zoom: z.number().min(1).max(3),
                  cropX: z.number().min(0).max(1).optional(),
                  cropY: z.number().min(0).max(1).optional(),
                  easing: z.enum(['linear', 'easeInOut', 'easeOut']).optional(),
                }),
              )
              .optional(),
            cropX: z.number().min(0).max(1).optional(),
            cropY: z.number().min(0).max(1).optional(),
            freezeEndSec: z.number().nonnegative().max(10).optional(),
            highpassHz: z.number().min(20).max(500).optional(),
            denoise: z.boolean().optional(),
            vocalEq: z.boolean().optional(),
            muteRanges: z
              .array(
                z.object({
                  startSec: z.number().nonnegative(),
                  endSec: z.number().positive(),
                }),
              )
              .optional(),
            volume: z.number().nonnegative().max(4).optional(),
            muted: z.boolean().optional(),
          }),
        )
        .optional(),
      audioPaths: z
        .array(
          z.object({
            path: z.string().min(1),
            role: z.enum(['voiceover', 'bgm', 'sfx']).optional(),
            startSec: z.number().nonnegative().optional(),
            trimStartSec: z.number().nonnegative().optional(),
            trimEndSec: z.number().positive().optional(),
            durationSec: z.number().positive().optional(),
            speed: z.number().min(0.5).max(2).optional(),
            preservePitch: z.boolean().optional(),
            fadeInSec: z.number().nonnegative().max(10).optional(),
            fadeOutSec: z.number().nonnegative().max(10).optional(),
            highpassHz: z.number().min(20).max(500).optional(),
            denoise: z.boolean().optional(),
            vocalEq: z.boolean().optional(),
            muteRanges: z
              .array(
                z.object({
                  startSec: z.number().nonnegative(),
                  endSec: z.number().positive(),
                }),
              )
              .optional(),
            autoTrimSilence: z.boolean().optional(),
            volume: z.number().nonnegative().max(4).optional(),
            volumeKeyframes: z
              .array(
                z.object({
                  atSec: z.number().nonnegative(),
                  volume: z.number().nonnegative().max(4),
                }),
              )
              .optional(),
            loop: z.boolean().optional(),
          }),
        )
        .optional(),
      overlays: z
        .array(
          z.object({
            path: z.string().min(1),
            startSec: z.number().nonnegative().optional(),
            durationSec: z.number().positive().optional(),
            x: z.number().min(0).max(1).optional(),
            y: z.number().min(0).max(1).optional(),
            scale: z.number().min(0.05).max(1).optional(),
            opacity: z.number().min(0).max(1).optional(),
            fadeInSec: z.number().nonnegative().max(5).optional(),
            fadeOutSec: z.number().nonnegative().max(5).optional(),
            slideFrom: z.enum(['none', 'left', 'right', 'top', 'bottom']).optional(),
          }),
        )
        .optional(),
      outputFilename: z.string().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      fps: z.number().positive().max(60).optional(),
      subtitlesSrt: z.string().optional(),
      subtitles: z
        .array(
          z.object({
            startSec: z.number().nonnegative(),
            endSec: z.number().positive(),
            text: z.string().min(1),
            style: z.enum(['classic', 'cinema', 'vivid', 'karaoke']).optional(),
            words: z
              .array(
                z.object({
                  text: z.string().min(1),
                  startSec: z.number().nonnegative(),
                  endSec: z.number().positive(),
                }),
              )
              .optional(),
          }),
        )
        .optional(),
      keepClipAudio: z.boolean().optional(),
      duckBgm: z.boolean().optional(),
      duckOptions: z
        .object({
          threshold: z.number().min(0.001).max(0.5).optional(),
          ratio: z.number().min(1).max(20).optional(),
          attackMs: z.number().min(1).max(2000).optional(),
          releaseMs: z.number().min(1).max(5000).optional(),
          makeup: z.number().min(1).max(10).optional(),
        })
        .optional(),
      loudnorm: z.boolean().optional(),
      autoColorMatch: z.boolean().optional(),
      grainStrength: z.number().min(0).max(15).optional(),
      audioCrossfadeSec: z.number().nonnegative().max(1.5).optional(),
      lutPath: z.string().min(1).optional(),
      subtitleLanguage: z.string().min(2).max(16).optional(),
      subtitleSafeZone: z.enum(['default', 'reels']).optional(),
      rangeStartSec: z.number().nonnegative().optional(),
      rangeEndSec: z.number().positive().optional(),
    },
    handler: async (args, deps) => {
      const project = await deps.projectStore.getProject(String(args.projectId));
      const defaults = resolveDefaultDimensions(project.aspectRatio);
      const width = args.width ?? defaults.width;
      const height = args.height ?? defaults.height;
      const fps = args.fps ?? 24;

      const clipConfigs = Array.isArray(args.clipConfigs)
        ? (args.clipConfigs as Array<{
            trimStartSec?: number;
            trimEndSec?: number;
            durationSec?: number;
            speed?: number;
            speedSegments?: EditorSpeedSegment[];
            preservePitch?: boolean;
            zoom?: number;
            zoomEnd?: number;
            zoomEasing?: EditorZoomEasing;
            zoomKeyframes?: EditorZoomKeyframe[];
            cropX?: number;
            cropY?: number;
            freezeEndSec?: number;
            highpassHz?: number;
            denoise?: boolean;
            vocalEq?: boolean;
            muteRanges?: EditorTimeRange[];
            volume?: number;
            muted?: boolean;
          }>)
        : [];
      const resolvedClips = await Promise.all(
        (args.clipPaths as string[]).map(async (rel, idx) => ({
          ...(clipConfigs[idx] ?? {}),
          path: await deps.projectStore.resolveAssetAbsolutePath(project.id, rel),
        })),
      );
      const resolvedAudio = args.audioPaths
        ? await Promise.all(
            (args.audioPaths as Array<{
              path: string;
              role?: 'voiceover' | 'bgm' | 'sfx';
              startSec?: number;
              trimStartSec?: number;
              trimEndSec?: number;
              durationSec?: number;
              speed?: number;
              preservePitch?: boolean;
              fadeInSec?: number;
              fadeOutSec?: number;
              highpassHz?: number;
              denoise?: boolean;
              vocalEq?: boolean;
              muteRanges?: EditorTimeRange[];
              autoTrimSilence?: boolean;
              volume?: number;
              volumeKeyframes?: EditorVolumeKeyframe[];
              loop?: boolean;
            }>).map(async (track) => ({
              ...track,
              path: await deps.projectStore.resolveAssetAbsolutePath(
                project.id,
                track.path,
              ),
            })),
          )
        : [];

      const resolvedOverlays = args.overlays
        ? await Promise.all(
            (args.overlays as Array<{
              path: string;
              startSec?: number;
              durationSec?: number;
              x?: number;
              y?: number;
              scale?: number;
              opacity?: number;
              fadeInSec?: number;
              fadeOutSec?: number;
              slideFrom?: EditorOverlaySlideFrom;
            }>).map(async (ov) => ({
              ...ov,
              path: await deps.projectStore.resolveAssetAbsolutePath(project.id, ov.path),
            })),
          )
        : [];

      await assertValidMediaInputs(
        [
          ...resolvedClips.map((clip, i) => ({
            absPath: clip.path,
            kind: (IMAGE_EXTENSIONS.has(path.extname(clip.path).toLowerCase()) ? 'image' : 'video') as 'image' | 'video',
            label: path.basename((args.clipPaths as string[])[i] || clip.path),
            relativePath: (args.clipPaths as string[])[i] || path.basename(clip.path),
          })),
          ...resolvedAudio.map((track, i) => ({
            absPath: track.path,
            kind: 'audio' as const,
            label: path.basename((args.audioPaths as Array<{ path: string }>)[i]?.path || track.path),
            relativePath: (args.audioPaths as Array<{ path: string }>)[i]?.path || path.basename(track.path),
          })),
          ...resolvedOverlays.map((ov, i) => ({
            absPath: ov.path,
            kind: (IMAGE_EXTENSIONS.has(path.extname(ov.path).toLowerCase()) ? 'image' : 'video') as 'image' | 'video',
            label: path.basename((args.overlays as Array<{ path: string }>)[i]?.path || ov.path),
            relativePath: (args.overlays as Array<{ path: string }>)[i]?.path || path.basename(ov.path),
          })),
        ],
        { signal: deps.signal },
      );

      const rawName = args.outputFilename
        ? sanitizeFilename(String(args.outputFilename))
        : `final-${randomUUID().slice(0, 6)}.mp4`;
      const filename = rawName.toLowerCase().endsWith('.mp4')
        ? rawName
        : `${rawName}.mp4`;
      const relativePath = `assets/videos/${filename}`;
      const outputPath = path.join(project.rootDir, relativePath);
      await mkdir(path.dirname(outputPath), { recursive: true });

      const finishExport = deps.tracker?.startExport({
        workId: project.id, exportKind: 'video_stitch', caller: deps.turn ? 'agent' : 'external_mcp', ctx: deps.trackingContext,
      });
      const hasSubtitles = Boolean(args.subtitlesSrt || args.subtitles?.length);
      let stitchResult;
      try {
        stitchResult = await ffmpegMedia.stitchClips({
          signal: deps.signal,
          clips: resolvedClips,
          audioTracks: resolvedAudio,
          overlays: resolvedOverlays,
          outputPath,
          width,
          height,
          fps,
          subtitlesSrt: args.subtitlesSrt,
          subtitles: args.subtitles,
          keepClipAudio: args.keepClipAudio ?? true,
          duckBgm: args.duckBgm,
          duckOptions: args.duckOptions as EditorDuckOptions | undefined,
          loudnorm: args.loudnorm,
          autoColorMatch: args.autoColorMatch,
          grainStrength: args.grainStrength,
          audioCrossfadeSec: args.audioCrossfadeSec,
          lutPath: args.lutPath
            ? await deps.projectStore.resolveAssetAbsolutePath(project.id, String(args.lutPath))
            : undefined,
          subtitleLanguage: args.subtitleLanguage,
          subtitleSafeZone: args.subtitleSafeZone,
          rangeStartSec: args.rangeStartSec,
          rangeEndSec: args.rangeEndSec,
        });
        deps.signal?.throwIfAborted();

        const asset = await deps.projectStore.registerExistingAsset(
          project.id,
          relativePath,
          {
            kind: 'video',
            category: 'final',
            role: 'final',
            canvasId: args.canvasId,
            source: 'generated',
            width: stitchResult.width,
            height: stitchResult.height,
            durationSec: stitchResult.durationSec,
          },
        );

        emitEvent({
          type: 'assets:updated',
          projectId: project.id,
          canvasId: args.canvasId,
          payload: { asset },
        });

        finishExport?.({ outcome: 'success', clipCount: resolvedClips.length, hasSubtitles });

        return {
          asset,
          stitch: stitchResult,
        };
      } catch (error) {
        finishExport?.({ outcome: deps.signal?.aborted ? 'cancelled' : 'failure', clipCount: resolvedClips.length, hasSubtitles, error });
        throw error;
      }
    },
  },
  {
    name: 'opentv_editor_get_timeline',
    title: 'Get Video Editor Timeline',
    description:
      'Read the non-destructive Video Editor timeline state (clips, audio tracks, overlays, subtitles, mastering options) and available project media assets.',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      nodeId: z.string().optional(),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const canvas = await deps.projectStore.getCanvas(projectId, args.canvasId);
      const editorNode = args.nodeId
        ? canvas.nodes.find((n) => n.id === String(args.nodeId))
        : canvas.nodes.find((n) => n.type === 'editor');
      if (!editorNode || editorNode.type !== 'editor') {
        throw new Error(
          args.nodeId
            ? `Editor node "${String(args.nodeId)}" not found on canvas "${canvas.id}".`
            : `No editor node found on canvas "${canvas.id}". Create an editor node first.`,
        );
      }
      const assets = await deps.projectStore.listAssets(projectId);
      const connectedAudioIds = new Set(
        canvas.edges
          .filter((e) => e.target === editorNode.id)
          .map((e) => e.source),
      );
      const tlClips = editorNode.data.editorTimeline?.clips ?? [];
      const referencedSourceIds = new Set(tlClips.map((c) => c.sourceNodeId).filter(Boolean));
      const referencedPaths = new Set(tlClips.map((c) => c.assetPath));
      const unconnectedAudioNodes = canvas.nodes
        .filter((n) => n.type === 'audio' && (n.data.outputAssets?.length ?? 0) > 0)
        .filter((n) => {
          if (connectedAudioIds.has(n.id) || referencedSourceIds.has(n.id)) return false;
          const rel = n.data.outputAssets?.[0]?.relativePath;
          return !rel || !referencedPaths.has(rel);
        })
        .map((n) => ({
          nodeId: n.id,
          label: n.data.label || n.id,
          relativePath: n.data.outputAssets?.[0]?.relativePath,
        }));
      return {
        projectId,
        canvasId: canvas.id,
        canvasRevision: canvas.revision,
        nodeId: editorNode.id,
        label: editorNode.data.label,
        timeline: editorNode.data.editorTimeline ?? null,
        unconnectedAudioNodes,
        availableAssets: assets.map((a) => ({
          relativePath: a.relativePath,
          kind: a.kind,
          durationSec: a.durationSec,
          width: a.width,
          height: a.height,
        })),
      };
    },
  },
  {
    name: 'opentv_editor_update_timeline',
    title: 'Update Video Editor Timeline',
    description:
      'Non-destructively update a Video Editor node timeline (clips, trim/speed/zoom/zoomEnd/fades, overlays, karaoke subtitles, BGM ducking, loudnorm, subtitleLanguage) with optional autoTrimSilence and autoAlignAudio.',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      nodeId: z.string().optional(),
      expectedRevision: EXPECTED_REVISION_SCHEMA,
      aspectRatio: z.enum(['16:9', '9:16', '1:1', '4:3']).optional(),
      fps: z.number().int().min(12).max(60).optional(),
      resolution: z.enum(['720p', '1080p']).optional(),
      keepClipAudio: z.boolean().optional(),
      burnSubtitles: z.boolean().optional(),
      duckBgm: z.boolean().optional(),
      duckOptions: z
        .object({
          threshold: z.number().min(0.001).max(0.5).optional(),
          ratio: z.number().min(1).max(20).optional(),
          attackMs: z.number().min(1).max(2000).optional(),
          releaseMs: z.number().min(1).max(5000).optional(),
          makeup: z.number().min(1).max(10).optional(),
        })
        .optional(),
      loudnorm: z.boolean().optional(),
      autoColorMatch: z.boolean().optional(),
      grainStrength: z.number().min(0).max(15).optional(),
      audioCrossfadeSec: z.number().nonnegative().max(1.5).optional(),
      lutPath: z.string().min(1).optional(),
      subtitleLanguage: z.string().min(2).max(16).optional(),
      subtitleSafeZone: z.enum(['default', 'reels']).optional(),
      defaultSubtitleStyle: z.enum(['classic', 'cinema', 'vivid', 'karaoke']).optional(),
      clips: z
        .array(
          z.object({
            id: z.string().min(1),
            label: z.string(),
            track: z.enum(['video', 'audio-vo', 'audio-bgm', 'audio-sfx']),
            assetPath: z.string().min(1),
            kind: z.enum(['video', 'image', 'audio']),
            startSec: z.number().nonnegative(),
            durationSec: z.number().positive(),
            sourceDurationSec: z.number().positive().optional(),
            trimStartSec: z.number().nonnegative().optional(),
            trimEndSec: z.number().positive().optional(),
            speed: z.number().min(0.5).max(2).optional(),
            speedSegments: z
              .array(
                z.object({
                  startSec: z.number().nonnegative(),
                  endSec: z.number().positive(),
                  speed: z.number().min(0.5).max(2),
                }),
              )
              .optional(),
            preservePitch: z.boolean().optional(),
            zoom: z.number().min(1).max(3).optional(),
            zoomEnd: z.number().min(1).max(3).optional(),
            zoomEasing: z.enum(['linear', 'easeInOut', 'easeOut']).optional(),
            zoomKeyframes: z
              .array(
                z.object({
                  atSec: z.number().nonnegative(),
                  zoom: z.number().min(1).max(3),
                  cropX: z.number().min(0).max(1).optional(),
                  cropY: z.number().min(0).max(1).optional(),
                  easing: z.enum(['linear', 'easeInOut', 'easeOut']).optional(),
                }),
              )
              .optional(),
            cropX: z.number().min(0).max(1).optional(),
            cropY: z.number().min(0).max(1).optional(),
            freezeEndSec: z.number().nonnegative().max(10).optional(),
            fadeInSec: z.number().nonnegative().max(10).optional(),
            fadeOutSec: z.number().nonnegative().max(10).optional(),
            highpassHz: z.number().min(20).max(500).optional(),
            denoise: z.boolean().optional(),
            vocalEq: z.boolean().optional(),
            muteRanges: z
              .array(
                z.object({
                  startSec: z.number().nonnegative(),
                  endSec: z.number().positive(),
                }),
              )
              .optional(),
            volume: z.number().nonnegative().max(4).optional(),
            volumeKeyframes: z
              .array(
                z.object({
                  atSec: z.number().nonnegative(),
                  volume: z.number().nonnegative().max(4),
                }),
              )
              .optional(),
            muted: z.boolean().optional(),
            brightness: z.number().min(-1).max(1).optional(),
            contrast: z.number().min(0).max(3).optional(),
            saturation: z.number().min(0).max(3).optional(),
            filterPreset: z.enum(['none', 'cinema', 'noir', 'warm', 'cool', 'vivid']).optional(),
            sceneGroup: z.string().min(1).max(64).optional(),
            transitionIn: z.enum(['none', 'fade', 'dissolve', 'wipeleft', 'wiperight', 'slideleft']).optional(),
            transitionDurationSec: z.number().nonnegative().max(3).optional(),
            sourceNodeId: z.string().optional(),
            sourceProjectId: z.string().optional(),
          }),
        )
        .optional(),
      subtitles: z
        .array(
          z.object({
            id: z.string().min(1),
            startSec: z.number().nonnegative(),
            endSec: z.number().positive(),
            text: z.string().min(1),
            style: z.enum(['classic', 'cinema', 'vivid', 'karaoke']).optional(),
            words: z
              .array(
                z.object({
                  text: z.string().min(1),
                  startSec: z.number().nonnegative(),
                  endSec: z.number().positive(),
                }),
              )
              .optional(),
          }),
        )
        .optional(),
      overlays: z
        .array(
          z.object({
            id: z.string().min(1),
            label: z.string().optional(),
            assetPath: z.string().min(1),
            startSec: z.number().nonnegative(),
            durationSec: z.number().positive(),
            x: z.number().min(0).max(1).optional(),
            y: z.number().min(0).max(1).optional(),
            scale: z.number().min(0.05).max(1).optional(),
            opacity: z.number().min(0).max(1).optional(),
            fadeInSec: z.number().nonnegative().max(5).optional(),
            fadeOutSec: z.number().nonnegative().max(5).optional(),
            slideFrom: z.enum(['none', 'left', 'right', 'top', 'bottom']).optional(),
            sourceProjectId: z.string().optional(),
          }),
        )
        .optional(),
      autoTrimSilence: z.boolean().optional(),
      autoTrimFrozenEnds: z.boolean().optional(),
      maxFrozenTrimSec: z.number().min(0.1).max(1.5).optional(),
      silenceNoiseDb: z.number().min(-70).max(-10).optional(),
      minSilenceSec: z.number().min(0.05).max(5).optional(),
      silencePaddingSec: z.number().min(0).max(0.5).optional(),
      autoJumpCut: z.boolean().optional(),
      jumpCutThresholdDb: z.number().min(-70).max(-10).optional(),
      jumpCutMinSilenceSec: z.number().min(0.1).max(3).optional(),
      jumpCutPaddingSec: z.number().min(0).max(0.5).optional(),
      maxJumpCutRemoveRatio: z.number().min(0.1).max(0.95).optional(),
      autoAlignAudio: z.boolean().optional(),
      jCutSec: z.number().min(0).max(1.5).optional(),
      autoBalanceVo: z.boolean().optional(),
      targetVoDb: z.number().min(-30).max(-8).optional(),
      fitToWindows: z
        .array(
          z.object({
            clipId: z.string().min(1),
            startSec: z.number().nonnegative(),
            endSec: z.number().positive(),
            minSpeed: z.number().min(0.5).max(1.5).optional(),
            maxSpeed: z.number().min(0.8).max(2.0).optional(),
          }),
        )
        .optional(),
      syncFromNodes: z.boolean().optional(),
      forceSyncNodes: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const expectedRevision = args.expectedRevision ? String(args.expectedRevision) : undefined;
      const previewCanvas = await deps.projectStore.getCanvas(projectId, args.canvasId);
      const targetNode = args.nodeId
        ? previewCanvas.nodes.find((n) => n.id === String(args.nodeId))
        : previewCanvas.nodes.find((n) => n.type === 'editor');
      if (!targetNode || targetNode.type !== 'editor') {
        throw new Error(
          args.nodeId
            ? `Editor node "${String(args.nodeId)}" not found on canvas "${previewCanvas.id}".`
            : `No editor node found on canvas "${previewCanvas.id}". Create an editor node first.`,
        );
      }
      const baseTimeline: EditorTimelineState = targetNode.data.editorTimeline ?? {
        aspectRatio: '9:16',
        fps: 24,
        resolution: '1080p',
        clips: [],
        subtitles: [],
      };
      let nextClips: EditorTimelineClip[] = args.clips
        ? (args.clips as EditorTimelineClip[]).map((c) => ({ ...c }))
        : baseTimeline.clips.map((c) => ({ ...c }));

      const changes = {
        syncedNodes: [] as Array<{ clipId: string; sourceNodeId: string; fromAssetPath: string; toAssetPath: string }>,
        trimmed: [] as Array<{ clipId: string; label: string; removedHeadSec: number; removedTailSec: number; trimStartSec: number; trimEndSec: number; durationSec: number }>,
        frozenTrimmed: [] as Array<{ clipId: string; label: string; headTrimSec: number; tailTrimSec: number; trimStartSec: number; trimEndSec: number; durationSec: number }>,
        jumpCut: [] as Array<{ clipId: string; label: string; originalDurSec: number; partsCreated: number; removedSec: number }>,
        skipped: [] as Array<{ clipId: string; label: string; reason: string }>,
        aligned: [] as Array<{ clipId: string; label: string; fromStartSec: number; toStartSec: number }>,
        jCutApplied: [] as Array<{ clipId: string; label: string; cutSec: number; fromStartSec: number; toStartSec: number }>,
        balanced: [] as Array<{ clipId: string; label: string; measuredMeanDb: number; fromVolume: number; toVolume: number }>,
        fitted: [] as Array<{ clipId: string; label: string; targetStartSec: number; targetEndSec: number; sourceDurSec: number; appliedSpeed: number; resultingDurSec: number; overflowSec: number; warning?: string }>,
        warnings: [] as string[],
      };

      if (args.syncFromNodes) {
        const nodeById = new Map(previewCanvas.nodes.map((n) => [n.id, n]));
        const sourceNodeUsageCount = new Map<string, number>();
        for (const c of nextClips) {
          if (c.sourceNodeId) {
            sourceNodeUsageCount.set(c.sourceNodeId, (sourceNodeUsageCount.get(c.sourceNodeId) ?? 0) + 1);
          }
        }
        const forceSync = args.forceSyncNodes === true;
        nextClips = nextClips.map((clip) => {
          if (!clip.sourceNodeId) return clip;
          const srcNode = nodeById.get(clip.sourceNodeId);
          if (!srcNode) return clip;
          const takes = srcNode.data.takeHistory;
          const activeIdx = srcNode.data.activeTakeIndex;
          const activeTake =
            Array.isArray(takes) && typeof activeIdx === 'number' && activeIdx >= 0 && activeIdx < takes.length
              ? takes[activeIdx]
              : undefined;
          const latestAsset = activeTake?.outputAssets?.[0] ?? srcNode.data.outputAssets?.[0];
          const latestPath = latestAsset?.relativePath;
          if (!latestPath || latestPath === clip.assetPath) return clip;
          if (!forceSync) {
            if ((sourceNodeUsageCount.get(clip.sourceNodeId) ?? 0) > 1) {
              changes.skipped.push({
                clipId: clip.id,
                label: clip.label,
                reason: 'shared_source_node',
              });
              changes.warnings.push(
                `Skipped syncing "${clip.label}" because sourceNodeId "${clip.sourceNodeId}" is shared by multiple clips (likely split stems). Pass forceSyncNodes: true to override.`,
              );
              return clip;
            }
            const knownNodePaths = new Set<string>();
            for (const a of srcNode.data.outputAssets ?? []) {
              if (a.relativePath) knownNodePaths.add(a.relativePath);
            }
            if (Array.isArray(takes)) {
              for (const take of takes) {
                for (const a of take?.outputAssets ?? []) {
                  if (a.relativePath) knownNodePaths.add(a.relativePath);
                }
              }
            }
            if (knownNodePaths.size > 0 && !knownNodePaths.has(clip.assetPath)) {
              changes.skipped.push({
                clipId: clip.id,
                label: clip.label,
                reason: 'custom_asset_override',
              });
              changes.warnings.push(
                `Skipped syncing "${clip.label}" because "${clip.assetPath}" is a custom asset not owned by node "${clip.sourceNodeId}". Pass forceSyncNodes: true to override.`,
              );
              return clip;
            }
          }
          changes.syncedNodes.push({
            clipId: clip.id,
            sourceNodeId: clip.sourceNodeId,
            fromAssetPath: clip.assetPath,
            toAssetPath: latestPath,
          });
          const newSrcDur = latestAsset.durationSec && latestAsset.durationSec > 0 ? latestAsset.durationSec : undefined;
          let nextTrimStart = clip.trimStartSec;
          let nextTrimEnd = clip.trimEndSec;
          let nextDur = clip.durationSec;
          if (newSrcDur !== undefined) {
            const sp = clip.speed !== undefined && Number.isFinite(clip.speed) ? Math.max(0.5, Math.min(2, clip.speed)) : 1;
            if (nextTrimStart !== undefined && nextTrimStart >= newSrcDur - 0.1) {
              changes.warnings.push(`Clip "${clip.label}" trimStartSec (${nextTrimStart}s) exceeded new take duration (${newSrcDur.toFixed(2)}s); reset to 0.`);
              nextTrimStart = 0;
            }
            if (nextTrimEnd !== undefined && nextTrimEnd > newSrcDur) {
              changes.warnings.push(`Clip "${clip.label}" trimEndSec (${nextTrimEnd}s) clamped to new take duration (${newSrcDur.toFixed(2)}s).`);
              nextTrimEnd = Number(newSrcDur.toFixed(3));
              nextDur = Math.max(0.2, Number(((nextTrimEnd - (nextTrimStart ?? 0)) / sp).toFixed(3)));
            }
          }
          return {
            ...clip,
            assetPath: latestPath,
            trimStartSec: nextTrimStart,
            trimEndSec: nextTrimEnd,
            durationSec: nextDur,
            ...(newSrcDur !== undefined ? { sourceDurationSec: newSrcDur } : {}),
          };
        });
      }

      if (args.autoTrimSilence) {
        const updated: EditorTimelineClip[] = [];
        for (const clip of nextClips) {
          if (clip.track !== 'video' && clip.kind === 'audio') {
            if (clip.trimStartSec !== undefined || clip.trimEndSec !== undefined) {
              changes.skipped.push({
                clipId: clip.id,
                label: clip.label,
                reason: 'manual_trim_present',
              });
              updated.push(clip);
              continue;
            }
            const absPath = await deps.projectStore.resolveAssetAbsolutePath(clip.sourceProjectId || projectId, clip.assetPath);
            const active = await ffmpegMedia.detectAudioActiveRange(absPath, {
              noiseDb: args.silenceNoiseDb,
              minSilenceSec: args.minSilenceSec,
              paddingSec: args.silencePaddingSec,
              signal: deps.signal,
            });
            if (active.trimmed) {
              const sp = clip.speed !== undefined && Number.isFinite(clip.speed) ? Math.max(0.5, Math.min(2, clip.speed)) : 1;
              const nextDur = Math.max(0.2, Number(((active.endSec - active.startSec) / sp).toFixed(3)));
              changes.trimmed.push({
                clipId: clip.id,
                label: clip.label,
                removedHeadSec: Number(active.startSec.toFixed(3)),
                removedTailSec: Number(Math.max(0, active.sourceDurationSec - active.endSec).toFixed(3)),
                trimStartSec: active.startSec,
                trimEndSec: active.endSec,
                durationSec: nextDur,
              });
              updated.push({
                ...clip,
                sourceDurationSec: active.sourceDurationSec,
                trimStartSec: active.startSec,
                trimEndSec: active.endSec,
                durationSec: nextDur,
              });
              continue;
            }
          }
          updated.push(clip);
        }
        nextClips = updated;
      }

      if (args.autoTrimFrozenEnds) {
        const videoTrack = nextClips.filter((c) => c.track === 'video').sort((a, b) => a.startSec - b.startSec);
        const otherTrack = nextClips.filter((c) => c.track !== 'video');
        let videoCursor = 0;
        let didTrimAny = false;
        const nextVideos: EditorTimelineClip[] = [];
        for (const clip of videoTrack) {
          if (clip.kind !== 'video' || (clip.speedSegments && clip.speedSegments.length > 0)) {
            nextVideos.push(didTrimAny ? { ...clip, startSec: Number(videoCursor.toFixed(3)) } : clip);
            videoCursor = (didTrimAny ? videoCursor : clip.startSec) + clip.durationSec;
            continue;
          }
          if (clip.trimStartSec !== undefined || clip.trimEndSec !== undefined) {
            changes.skipped.push({ clipId: clip.id, label: clip.label, reason: 'manual_trim_present' });
            nextVideos.push(didTrimAny ? { ...clip, startSec: Number(videoCursor.toFixed(3)) } : clip);
            videoCursor = (didTrimAny ? videoCursor : clip.startSec) + clip.durationSec;
            continue;
          }
          const absPath = await deps.projectStore.resolveAssetAbsolutePath(clip.sourceProjectId || projectId, clip.assetPath);
          const fz = await ffmpegMedia.detectFrozenVideoEnds(absPath, {
            maxTrimSec: args.maxFrozenTrimSec ?? 0.8,
            signal: deps.signal,
          });
          if (fz.trimmed && fz.sourceDurationSec - fz.headTrimSec - fz.tailTrimSec >= 0.6) {
            didTrimAny = true;
            const sp = clip.speed !== undefined && Number.isFinite(clip.speed) ? Math.max(0.5, Math.min(2, clip.speed)) : 1;
            const nextTrimStart = fz.headTrimSec;
            const nextTrimEnd = Number((fz.sourceDurationSec - fz.tailTrimSec).toFixed(3));
            const nextDur = Math.max(0.4, Number(((nextTrimEnd - nextTrimStart) / sp).toFixed(3)));
            nextVideos.push({
              ...clip,
              startSec: Number(videoCursor.toFixed(3)),
              sourceDurationSec: fz.sourceDurationSec,
              trimStartSec: nextTrimStart,
              trimEndSec: nextTrimEnd,
              durationSec: nextDur,
            });
            changes.frozenTrimmed.push({
              clipId: clip.id,
              label: clip.label,
              headTrimSec: fz.headTrimSec,
              tailTrimSec: fz.tailTrimSec,
              trimStartSec: nextTrimStart,
              trimEndSec: nextTrimEnd,
              durationSec: nextDur,
            });
            videoCursor += nextDur;
            continue;
          }
          nextVideos.push(didTrimAny ? { ...clip, startSec: Number(videoCursor.toFixed(3)) } : clip);
          videoCursor = (didTrimAny ? videoCursor : clip.startSec) + clip.durationSec;
        }
        if (didTrimAny) {
          nextClips = [...nextVideos, ...otherTrack];
        }
      }

      if (args.autoJumpCut) {
        const videoTrack = nextClips.filter((c) => c.track === 'video').sort((a, b) => a.startSec - b.startSec);
        const otherTrack = nextClips.filter((c) => c.track !== 'video');
        const nextVideoTrack: EditorTimelineClip[] = [];
        const pad = Number.isFinite(args.jumpCutPaddingSec) ? Math.max(0, Math.min(0.5, args.jumpCutPaddingSec!)) : 0.08;
        const mergeGap = Number.isFinite(args.jumpCutMinSilenceSec) ? Math.max(0.1, Math.min(3, args.jumpCutMinSilenceSec!)) : 0.35;
        let videoCursor = 0;
        let didAnyCut = false;
        for (const clip of videoTrack) {
          if (clip.kind !== 'video') {
            nextVideoTrack.push(didAnyCut ? { ...clip, startSec: Number(videoCursor.toFixed(3)) } : clip);
            videoCursor = (didAnyCut ? videoCursor : clip.startSec) + clip.durationSec;
            continue;
          }
          if (clip.speedSegments && clip.speedSegments.length > 0) {
            changes.skipped.push({ clipId: clip.id, label: clip.label, reason: 'manual_speed_segments_present' });
            nextVideoTrack.push(didAnyCut ? { ...clip, startSec: Number(videoCursor.toFixed(3)) } : clip);
            videoCursor = (didAnyCut ? videoCursor : clip.startSec) + clip.durationSec;
            continue;
          }
          const absPath = await deps.projectStore.resolveAssetAbsolutePath(clip.sourceProjectId || projectId, clip.assetPath);
          const analysis = await ffmpegMedia.analyzeAudioActivity(absPath, {
            thresholdDb: args.jumpCutThresholdDb,
            mergeGapSec: mergeGap,
            minSpeechSec: 0.12,
            signal: deps.signal,
          });
          const sp = clip.speed !== undefined && Number.isFinite(clip.speed) ? Math.max(0.5, Math.min(2, clip.speed)) : 1;
          const baseStart = clip.trimStartSec ?? 0;
          const baseEnd = clip.trimEndSec ?? Math.min(analysis.sourceDurationSec || clip.durationSec * sp, baseStart + clip.durationSec * sp);
          const rawWins = analysis.speechWindows
            .map((w) => ({
              start: Math.max(baseStart, w.startSec - pad),
              end: Math.min(baseEnd, w.endSec + pad),
            }))
            .filter((w) => w.end - w.start >= 0.18)
            .sort((a, b) => a.start - b.start);
          const merged: Array<{ start: number; end: number }> = [];
          for (const w of rawWins) {
            const last = merged[merged.length - 1];
            if (last && w.start <= last.end + 0.04) {
              last.end = Math.max(last.end, w.end);
            } else {
              merged.push({ ...w });
            }
          }
          const keptSourceDur = merged.reduce((acc, w) => acc + (w.end - w.start), 0);
          const origSourceDur = Math.max(0, baseEnd - baseStart);
          const removedSourceDur = origSourceDur - keptSourceDur;
          const maxRemoveRatio = Number.isFinite(args.maxJumpCutRemoveRatio)
            ? Math.max(0.1, Math.min(0.95, args.maxJumpCutRemoveRatio!))
            : 0.7;
          const removedRatio = origSourceDur > 0 ? removedSourceDur / origSourceDur : 0;
          if (merged.length === 0) {
            changes.skipped.push({ clipId: clip.id, label: clip.label, reason: 'no_speech_detected' });
            nextVideoTrack.push(didAnyCut ? { ...clip, startSec: Number(videoCursor.toFixed(3)) } : clip);
            videoCursor = (didAnyCut ? videoCursor : clip.startSec) + clip.durationSec;
            continue;
          }
          if (removedRatio > maxRemoveRatio) {
            changes.skipped.push({ clipId: clip.id, label: clip.label, reason: 'too_much_silence_likely_broll' });
            changes.warnings.push(
              `Skipped jump-cut on "${clip.label}": would remove ${(removedRatio * 100).toFixed(1)}% (> ${(maxRemoveRatio * 100).toFixed(0)}% threshold, likely silent B-roll/reaction shot).`,
            );
            nextVideoTrack.push(didAnyCut ? { ...clip, startSec: Number(videoCursor.toFixed(3)) } : clip);
            videoCursor = (didAnyCut ? videoCursor : clip.startSec) + clip.durationSec;
            continue;
          }
          if (merged.length === 1 && keptSourceDur / sp < 0.5) {
            changes.skipped.push({ clipId: clip.id, label: clip.label, reason: 'would_leave_stub_clip' });
            nextVideoTrack.push(didAnyCut ? { ...clip, startSec: Number(videoCursor.toFixed(3)) } : clip);
            videoCursor = (didAnyCut ? videoCursor : clip.startSec) + clip.durationSec;
            continue;
          }
          if (removedSourceDur < 0.35 && merged.length === 1) {
            nextVideoTrack.push(didAnyCut ? { ...clip, startSec: Number(videoCursor.toFixed(3)) } : clip);
            videoCursor = (didAnyCut ? videoCursor : clip.startSec) + clip.durationSec;
            continue;
          }
          didAnyCut = true;
          const startAt = videoCursor;
          merged.forEach((seg, segIdx) => {
            const dur = Math.max(0.18, Number(((seg.end - seg.start) / sp).toFixed(3)));
            const isLast = segIdx === merged.length - 1;
            nextVideoTrack.push({
              ...clip,
              id: segIdx === 0 ? clip.id : `${clip.id}-jc${segIdx + 1}`,
              label: merged.length > 1 ? `${clip.label} #${segIdx + 1}` : clip.label,
              startSec: Number(videoCursor.toFixed(3)),
              trimStartSec: Number(seg.start.toFixed(3)),
              trimEndSec: Number(seg.end.toFixed(3)),
              durationSec: dur,
              ...(isLast ? {} : { freezeEndSec: undefined }),
              ...(segIdx === 0 ? {} : { transitionIn: 'none' }),
              ...(analysis.sourceDurationSec > 0 ? { sourceDurationSec: analysis.sourceDurationSec } : {}),
            });
            videoCursor += dur;
          });
          changes.jumpCut.push({
            clipId: clip.id,
            label: clip.label,
            originalDurSec: Number(clip.durationSec.toFixed(3)),
            partsCreated: merged.length,
            removedSec: Number(((origSourceDur - keptSourceDur) / sp).toFixed(3)),
          });
          if (startAt < 0) changes.warnings.push(`Clip "${clip.label}" jump-cut produced negative cursor.`);
        }
        if (didAnyCut) {
          nextClips = [...nextVideoTrack, ...otherTrack];
        }
      }

      if (Array.isArray(args.fitToWindows) && args.fitToWindows.length > 0) {
        const fitMap = new Map(
          (args.fitToWindows as Array<{ clipId: string; startSec: number; endSec: number; minSpeed?: number; maxSpeed?: number }>).map(
            (w) => [w.clipId, w],
          ),
        );
        const fittedClips: EditorTimelineClip[] = [];
        for (const clip of nextClips) {
          const rule = fitMap.get(clip.id);
          if (!rule || rule.endSec <= rule.startSec) {
            fittedClips.push(clip);
            continue;
          }
          const winDur = Math.max(0.1, rule.endSec - rule.startSec);
          let srcDur: number;
          if (clip.trimEndSec !== undefined && clip.trimStartSec !== undefined && clip.trimEndSec > clip.trimStartSec) {
            srcDur = clip.trimEndSec - clip.trimStartSec;
          } else if (clip.sourceDurationSec && clip.sourceDurationSec > 0) {
            srcDur = Math.max(0.1, clip.sourceDurationSec - (clip.trimStartSec ?? 0));
          } else {
            const absPath = await deps.projectStore.resolveAssetAbsolutePath(clip.sourceProjectId || projectId, clip.assetPath);
            const probe = await ffmpegMedia.probeMedia(absPath, deps.signal);
            srcDur = Math.max(0.1, (probe.durationSec || clip.durationSec) - (clip.trimStartSec ?? 0));
          }
          const minSp = Math.max(0.5, Math.min(1.5, rule.minSpeed ?? 0.85));
          const maxSp = Math.max(minSp, Math.min(2.0, rule.maxSpeed ?? 1.45));
          const idealSpeed = srcDur / winDur;
          const appliedSpeed = Number(Math.max(minSp, Math.min(maxSp, idealSpeed)).toFixed(3));
          const resultingDur = Number((srcDur / appliedSpeed).toFixed(3));
          const overflowSec = Number((resultingDur - winDur).toFixed(3));
          const warning =
            overflowSec > 0.08
              ? `Clip still exceeds window by ${overflowSec}s at ${appliedSpeed}x; consider trimming, B-roll cutaway, or slowing down video.`
              : overflowSec < -0.5 && idealSpeed < minSp
                ? `Clip ends ${Math.abs(overflowSec).toFixed(2)}s early at ${appliedSpeed}x.`
                : undefined;
          changes.fitted.push({
            clipId: clip.id,
            label: clip.label,
            targetStartSec: rule.startSec,
            targetEndSec: rule.endSec,
            sourceDurSec: Number(srcDur.toFixed(3)),
            appliedSpeed,
            resultingDurSec: resultingDur,
            overflowSec,
            ...(warning ? { warning } : {}),
          });
          fittedClips.push({
            ...clip,
            startSec: rule.startSec,
            speed: appliedSpeed,
            preservePitch: true,
            durationSec: resultingDur,
          });
        }
        nextClips = fittedClips;
      }

      if (args.autoBalanceVo) {
        const targetDb = Number.isFinite(args.targetVoDb) ? args.targetVoDb! : -18;
        const { ffmpeg } = await import('../media/ffmpeg.ts').then((m) => m.resolveMediaBinaries());
        if (ffmpeg) {
          const balancedClips: EditorTimelineClip[] = [];
          const { runCommand } = await import('../child-processes.ts');
          for (const clip of nextClips) {
            if (clip.track !== 'audio-vo' || clip.muted) {
              balancedClips.push(clip);
              continue;
            }
            const absPath = await deps.projectStore.resolveAssetAbsolutePath(clip.sourceProjectId || projectId, clip.assetPath);
            const tStart = clip.trimStartSec ?? 0;
            const tDur =
              clip.trimEndSec !== undefined && clip.trimEndSec > tStart
                ? clip.trimEndSec - tStart
                : clip.durationSec * (clip.speed ?? 1);
            try {
              const res = await runCommand(
                ffmpeg,
                [
                  '-hide_banner',
                  '-nostats',
                  '-ss', Math.max(0, tStart).toFixed(3),
                  '-t', Math.max(0.2, tDur).toFixed(3),
                  '-i', absPath,
                  '-vn',
                  '-af', 'volumedetect',
                  '-f', 'null',
                  '-',
                ],
                { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, signal: deps.signal },
              );
              const m = (res.stderr ?? '').match(/mean_volume:\s*(-?[0-9.]+)\s*dB/);
              if (m) {
                const meanDb = Number(m[1]);
                if (Number.isFinite(meanDb) && meanDb > -50 && Math.abs(targetDb - meanDb) >= 1.5) {
                  const fromVol = clip.volume ?? 1;
                  const toVol = Number(Math.max(0.3, Math.min(2.5, Math.pow(10, (targetDb - meanDb) / 20))).toFixed(2));
                  if (Math.abs(toVol - fromVol) >= 0.05) {
                    changes.balanced.push({
                      clipId: clip.id,
                      label: clip.label,
                      measuredMeanDb: Number(meanDb.toFixed(1)),
                      fromVolume: fromVol,
                      toVolume: toVol,
                    });
                    balancedClips.push({ ...clip, volume: toVol });
                    continue;
                  }
                }
              }
            } catch {
              // fail-open: leave clip volume untouched if probe fails
            }
            balancedClips.push(clip);
          }
          nextClips = balancedClips;
        }
      }

      if (args.autoAlignAudio) {
        const videoClips = nextClips.filter((c) => c.track === 'video').sort((a, b) => a.startSec - b.startSec);
        const audioClips = nextClips.filter((c) => c.track !== 'video');
        if (videoClips.length > 0 && audioClips.length > 0) {
          const videoInputs = await Promise.all(
            videoClips.map(async (c) => ({
              path: await deps.projectStore.resolveAssetAbsolutePath(c.sourceProjectId || projectId, c.assetPath),
              trimStartSec: c.trimStartSec,
              trimEndSec: c.trimEndSec,
              durationSec: c.durationSec,
              speed: c.speed,
              speedSegments: c.speedSegments,
              freezeEndSec: c.freezeEndSec,
            })),
          );
          const audioInputs = await Promise.all(
            audioClips.map(async (c) => ({
              path: await deps.projectStore.resolveAssetAbsolutePath(c.sourceProjectId || projectId, c.assetPath),
              role: (c.track === 'audio-bgm' ? 'bgm' : c.track === 'audio-sfx' ? 'sfx' : 'voiceover') as 'voiceover' | 'bgm' | 'sfx',
              trimStartSec: c.trimStartSec,
              durationSec: c.trimEndSec !== undefined && c.trimStartSec !== undefined ? c.trimEndSec - c.trimStartSec : c.durationSec,
              speed: c.speed,
              volume: c.volume,
            })),
          );
          const aligned = await ffmpegMedia.alignSequentialAudioTracks(videoInputs, audioInputs, deps.signal);
          const alignedById = new Map(audioClips.map((c, i) => [c.id, aligned[i]?.startSec]));
          nextClips = nextClips.map((c) => {
            const startSec = alignedById.get(c.id);
            if (startSec !== undefined && Math.abs(startSec - c.startSec) > 0.001) {
              changes.aligned.push({
                clipId: c.id,
                label: c.label,
                fromStartSec: c.startSec,
                toStartSec: startSec,
              });
              return { ...c, startSec };
            }
            return c;
          });
        }
      }

      if (args.jCutSec && args.jCutSec > 0.01) {
        const lead = Math.max(0, Math.min(1.5, args.jCutSec));
        const cutTimes = nextClips
          .filter((c) => c.track === 'video' && c.startSec > 0.25)
          .map((c) => c.startSec)
          .sort((a, b) => a - b);
        const voSorted = nextClips
          .filter((c) => c.track === 'audio-vo' && !c.muted)
          .sort((a, b) => a.startSec - b.startSec);
        const effVoDur = (c: EditorTimelineClip) => {
          const sp = c.speed !== undefined && Number.isFinite(c.speed) ? Math.max(0.5, Math.min(2, c.speed)) : 1;
          return c.trimEndSec !== undefined && c.trimEndSec > (c.trimStartSec ?? 0)
            ? (c.trimEndSec - (c.trimStartSec ?? 0)) / sp
            : c.durationSec;
        };
        const newStartById = new Map<string, number>();
        let prevEnd = 0;
        for (const vo of voSorted) {
          const nearCut = cutTimes.find((ct) => Math.abs(vo.startSec - ct) <= 0.25);
          if (nearCut !== undefined) {
            const candidate = Math.max(0, prevEnd > 0 ? prevEnd + 0.08 : 0, nearCut - lead);
            if (candidate < vo.startSec - 0.02) {
              const nextStart = Number(candidate.toFixed(3));
              newStartById.set(vo.id, nextStart);
              changes.jCutApplied.push({
                clipId: vo.id,
                label: vo.label,
                cutSec: Number(nearCut.toFixed(3)),
                fromStartSec: vo.startSec,
                toStartSec: nextStart,
              });
              prevEnd = nextStart + effVoDur(vo);
              continue;
            }
          }
          prevEnd = Math.max(prevEnd, vo.startSec + effVoDur(vo));
        }
        if (newStartById.size > 0) {
          nextClips = nextClips.map((c) =>
            newStartById.has(c.id) ? { ...c, startSec: newStartById.get(c.id)! } : c,
          );
        }
      }

      const nextTimeline: EditorTimelineState = {
        ...baseTimeline,
        ...(args.aspectRatio !== undefined ? { aspectRatio: args.aspectRatio } : {}),
        ...(args.fps !== undefined ? { fps: args.fps } : {}),
        ...(args.resolution !== undefined ? { resolution: args.resolution } : {}),
        ...(args.keepClipAudio !== undefined ? { keepClipAudio: args.keepClipAudio } : {}),
        ...(args.burnSubtitles !== undefined ? { burnSubtitles: args.burnSubtitles } : {}),
        ...(args.duckBgm !== undefined ? { duckBgm: args.duckBgm } : {}),
        ...(args.duckOptions !== undefined ? { duckOptions: args.duckOptions as EditorDuckOptions } : {}),
        ...(args.loudnorm !== undefined ? { loudnorm: args.loudnorm } : {}),
        ...(args.autoColorMatch !== undefined ? { autoColorMatch: args.autoColorMatch } : {}),
        ...(args.grainStrength !== undefined ? { grainStrength: args.grainStrength } : {}),
        ...(args.audioCrossfadeSec !== undefined ? { audioCrossfadeSec: args.audioCrossfadeSec } : {}),
        ...(args.lutPath !== undefined ? { lutPath: args.lutPath } : {}),
        ...(args.subtitleLanguage !== undefined ? { subtitleLanguage: args.subtitleLanguage } : {}),
        ...(args.subtitleSafeZone !== undefined ? { subtitleSafeZone: args.subtitleSafeZone } : {}),
        ...(args.defaultSubtitleStyle !== undefined ? { defaultSubtitleStyle: args.defaultSubtitleStyle } : {}),
        clips: nextClips,
        subtitles: args.subtitles ? (args.subtitles as EditorSubtitleItem[]) : baseTimeline.subtitles,
        ...(args.overlays !== undefined ? { overlays: args.overlays as EditorOverlayItem[] } : {}),
      };

      if (args.dryRun) {
        return {
          dryRun: true,
          canvasId: previewCanvas.id,
          canvasRevision: previewCanvas.revision,
          nodeId: targetNode.id,
          changes,
          timeline: nextTimeline,
        };
      }

      if (targetNode.data.editorTimeline) {
        const project = await deps.projectStore.getProject(projectId);
        await saveEditorTimelineSnapshot(
          project.rootDir,
          targetNode.id,
          targetNode.data.editorTimeline,
          'update_timeline',
        );
      }
      const { canvas, meta: node } = await deps.projectStore.mutateCanvas<CanvasNode>(
        projectId,
        previewCanvas.id,
        async (current) => {
          const idx = current.nodes.findIndex((n) => n.id === targetNode.id);
          if (idx < 0) throw new Error(`Editor node not found: ${targetNode.id}`);
          const existing = current.nodes[idx]!;
          const updatedNode: CanvasNode = {
            ...existing,
            data: {
              ...existing.data,
              editorTimeline: nextTimeline,
              aspectRatio: nextTimeline.aspectRatio,
              resolution: nextTimeline.resolution,
              fps: nextTimeline.fps,
            },
          };
          const nodes = [...current.nodes];
          nodes[idx] = updatedNode;
          return { patch: { nodes }, meta: updatedNode };
        },
        expectedRevision ? { expectedRevision } : undefined,
      );
      reportCanvasCommit(deps, canvas, node);
      return {
        dryRun: false,
        canvasId: canvas.id,
        canvasRevision: canvas.revision,
        nodeId: node.id,
        changes,
        timeline: nextTimeline,
      };
    },
  },
  {
    name: 'opentv_editor_rollback',
    title: 'Rollback Video Editor Timeline',
    description:
      'List or restore saved timeline snapshots (up to 10 recent states in .opentv/editor-history/<nodeId>.json) created before opentv_editor_update_timeline commits.',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      nodeId: z.string().optional(),
      snapshotIndex: z.number().int().min(0).max(9).optional(),
      listOnly: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const project = await deps.projectStore.getProject(projectId);
      const previewCanvas = await deps.projectStore.getCanvas(projectId, args.canvasId);
      const targetNode = args.nodeId
        ? previewCanvas.nodes.find((n) => n.id === String(args.nodeId))
        : previewCanvas.nodes.find((n) => n.type === 'editor');
      if (!targetNode || targetNode.type !== 'editor') {
        throw new Error(`No editor node found on canvas "${previewCanvas.id}".`);
      }
      const snapshots = await readEditorTimelineSnapshots(project.rootDir, targetNode.id);
      const summary = snapshots.map((s, idx) => ({
        snapshotIndex: idx,
        savedAt: s.savedAt,
        reason: s.reason,
        clipsCount: s.timeline.clips.length,
        subtitlesCount: s.timeline.subtitles.length,
      }));
      if (args.listOnly || snapshots.length === 0) {
        return { nodeId: targetNode.id, canvasId: previewCanvas.id, snapshots: summary };
      }
      const pickIdx = args.snapshotIndex ?? 0;
      const chosen = snapshots[pickIdx];
      if (!chosen) {
        throw new Error(`Snapshot index ${pickIdx} not found (available: ${snapshots.length}).`);
      }
      if (args.dryRun) {
        return {
          dryRun: true,
          nodeId: targetNode.id,
          canvasId: previewCanvas.id,
          restoring: summary[pickIdx],
          timeline: chosen.timeline,
        };
      }
      const { canvas, meta: node } = await deps.projectStore.mutateCanvas<CanvasNode>(
        projectId,
        previewCanvas.id,
        async (current) => {
          const idx = current.nodes.findIndex((n) => n.id === targetNode.id);
          if (idx < 0) throw new Error(`Editor node not found: ${targetNode.id}`);
          const existing = current.nodes[idx]!;
          const updatedNode: CanvasNode = {
            ...existing,
            data: {
              ...existing.data,
              editorTimeline: chosen.timeline,
              aspectRatio: chosen.timeline.aspectRatio,
              resolution: chosen.timeline.resolution,
              fps: chosen.timeline.fps,
            },
          };
          const nodes = [...current.nodes];
          nodes[idx] = updatedNode;
          return { patch: { nodes }, meta: updatedNode };
        },
      );
      reportCanvasCommit(deps, canvas, node);
      return {
        dryRun: false,
        canvasId: canvas.id,
        canvasRevision: canvas.revision,
        nodeId: node.id,
        restored: summary[pickIdx],
        timeline: chosen.timeline,
      };
    },
  },
  {
    name: 'opentv_editor_analyze_audio',
    title: 'Analyze Audio Speech Windows',
    description:
      'Analyze an audio or video asset locally via FFmpeg PCM RMS energy (no external model) to detect speech onset, pauses, and active windows in milliseconds.',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().min(1),
      assetPath: z.string().min(1),
      thresholdDb: z.number().min(-70).max(-5).optional(),
      windowMs: z.number().int().min(20).max(250).optional(),
      mergeGapSec: z.number().min(0).max(2).optional(),
      minSpeechSec: z.number().min(0.02).max(2).optional(),
    },
    handler: async (args, deps) => {
      const absPath = await deps.projectStore.resolveAssetAbsolutePath(
        String(args.projectId),
        String(args.assetPath),
      );
      const analysis = await ffmpegMedia.analyzeAudioActivity(absPath, {
        thresholdDb: args.thresholdDb,
        windowMs: args.windowMs,
        mergeGapSec: args.mergeGapSec,
        minSpeechSec: args.minSpeechSec,
        signal: deps.signal,
      });
      return { ...analysis };
    },
  },
  {
    name: 'opentv_editor_detect_lips',
    title: 'Detect Visual Lip Activity',
    description:
      'Analyze a video clip locally using MediaPipe FaceLandmarker to detect visual mouth movement windows (speakingWindows) and median face bounding-box center (suggestedCrop cropX/cropY).',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().min(1),
      assetPath: z.string().min(1),
      sampleFps: z.number().min(1).max(15).optional(),
      marThreshold: z.number().min(0.02).max(0.8).optional(),
      deltaThreshold: z.number().min(0.005).max(0.5).optional(),
      minSpeakingSec: z.number().min(0.05).max(5).optional(),
      mergeGapSec: z.number().min(0).max(3).optional(),
    },
    handler: async (args, deps) => {
      const absPath = await deps.projectStore.resolveAssetAbsolutePath(
        String(args.projectId),
        String(args.assetPath),
      );
      const res = await detectLipActivity(absPath, {
        sampleFps: args.sampleFps,
        marThreshold: args.marThreshold,
        deltaThreshold: args.deltaThreshold,
        minSpeakingSec: args.minSpeakingSec,
        mergeGapSec: args.mergeGapSec,
        signal: deps.signal,
      });
      return { ...res };
    },
  },
  {
    name: 'opentv_editor_transcribe_words',
    title: 'Transcribe Word-Level Timestamps',
    description:
      'Transcribe speech from an audio or video asset locally using faster-whisper (CPU int8, VAD enabled) returning word-level timestamps and karaoke-ready subtitleItems for opentv_editor_update_timeline.',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().min(1),
      assetPath: z.string().min(1),
      language: z.string().min(2).max(10).optional(),
      modelSize: z.enum(['tiny', 'base', 'small']).optional(),
      vadFilter: z.boolean().optional(),
      offsetSec: z.number().nonnegative().optional(),
      style: z.enum(['classic', 'cinema', 'vivid', 'karaoke']).optional(),
      maxWordsPerCue: z.number().int().min(1).max(12).optional(),
    },
    handler: async (args, deps) => {
      const absPath = await deps.projectStore.resolveAssetAbsolutePath(
        String(args.projectId),
        String(args.assetPath),
      );
      const res = await transcribeWords(absPath, {
        language: args.language,
        modelSize: args.modelSize,
        vadFilter: args.vadFilter,
        offsetSec: args.offsetSec,
        style: args.style,
        maxWordsPerCue: args.maxWordsPerCue,
        signal: deps.signal,
      });
      return { ...res };
    },
  },
  {
    name: 'opentv_editor_qa_check',
    title: 'QA Check Rendered Video',
    description:
      'Run automated post-render QA on an MP4: blackdetect, freezedetect, ebur128 loudness & true-peak, gap ambience floor dB, per-VO RMS balance flags, tempo/speed flags, duration mismatch, VO overlap detection, optional compact mono audio proxy, optional Whisper transcript check, and optional 4x3 contact sheet PNG.',
    inputShape: {
      projectId: z.string().min(1),
      videoAssetPath: z.string().min(1),
      canvasId: z.string().optional(),
      nodeId: z.string().optional(),
      generateContactSheet: z.boolean().optional(),
      extractAudioPreview: z.boolean().optional(),
      verifyTranscript: z.boolean().optional(),
      language: z.string().min(2).max(10).optional(),
      blackMinSec: z.number().min(0.05).max(5).optional(),
      freezeMinSec: z.number().min(0.2).max(10).optional(),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const project = await deps.projectStore.getProject(projectId);
      const absVideo = await deps.projectStore.resolveAssetAbsolutePath(
        projectId,
        String(args.videoAssetPath),
      );
      let timeline: EditorTimelineState | undefined;
      if (args.canvasId || args.nodeId) {
        try {
          const canvas = await deps.projectStore.getCanvas(projectId, args.canvasId);
          const edNode = args.nodeId
            ? canvas.nodes.find((n) => n.id === String(args.nodeId))
            : canvas.nodes.find((n) => n.type === 'editor');
          timeline = edNode?.data.editorTimeline;
        } catch {
          // Optional timeline check
        }
      }
      let contactSheetRel: string | undefined;
      let contactSheetAbs: string | undefined;
      if (args.generateContactSheet) {
        contactSheetRel = `assets/images/qa-contact-${randomUUID().slice(0, 6)}.png`;
        contactSheetAbs = path.join(project.rootDir, contactSheetRel);
      }
      const audioPreviewAbs =
        args.extractAudioPreview || args.verifyTranscript
          ? path.join(project.rootDir, '.opentv', 'qa', `qa-audio-${randomUUID().slice(0, 6)}.m4a`)
          : undefined;
      const qa = await runEditorQaCheck(absVideo, {
        timeline,
        contactSheetOutputPath: contactSheetAbs,
        audioPreviewOutputPath: audioPreviewAbs,
        verifyTranscript: args.verifyTranscript,
        language: args.language,
        blackMinSec: args.blackMinSec,
        freezeMinSec: args.freezeMinSec,
        signal: deps.signal,
      });
      let contactSheetAsset: AssetItem | undefined;
      if (contactSheetRel && qa.contactSheetPath) {
        contactSheetAsset = await deps.projectStore.registerExistingAsset(projectId, contactSheetRel, {
          kind: 'image',
          category: 'other',
          canvasId: args.canvasId,
          source: 'generated',
        });
        emitEvent({
          type: 'assets:updated',
          projectId,
          canvasId: args.canvasId,
          payload: { asset: contactSheetAsset },
        });
      }
      return {
        ...qa,
        ...(contactSheetAsset ? { contactSheetAsset } : {}),
      };
    },
  },
  {
    name: 'opentv_editor_auto_match',
    title: 'Auto-Match Voice Stems to Video Windows',
    description:
      'Analyze a video clip (multi-speaker lip activity with audio energy fallback) and a list of voice stems (silence-trimmed onset + optional Whisper) to propose startSec, Keep-Pitch speed, cropX/cropY, and confidence scores.',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().min(1),
      videoAssetPath: z.string().min(1),
      voiceAssets: z.array(
        z.object({
          path: z.string().min(1),
          expectedText: z.string().optional(),
          minSpeed: z.number().min(0.5).max(1.5).optional(),
          maxSpeed: z.number().min(0.8).max(2.0).optional(),
        }),
      ).min(1),
      useLips: z.boolean().optional(),
      useWhisper: z.boolean().optional(),
      language: z.string().min(2).max(10).optional(),
      sampleFps: z.number().min(1).max(10).optional(),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const absVideo = await deps.projectStore.resolveAssetAbsolutePath(
        projectId,
        String(args.videoAssetPath),
      );
      const useLips = args.useLips !== false;
      let lipResult: Awaited<ReturnType<typeof detectLipActivity>> | null = null;
      if (useLips) {
        try {
          lipResult = await detectLipActivity(absVideo, {
            sampleFps: args.sampleFps ?? 4,
            signal: deps.signal,
          });
        } catch {
          lipResult = null;
        }
      }
      const audioActivity = await ffmpegMedia.analyzeAudioActivity(absVideo, { signal: deps.signal });
      const usingLipWindows = Boolean(lipResult && lipResult.speakingWindows.length > 0 && lipResult.faceDetectedRatio >= 0.15);
      const windows = usingLipWindows
        ? lipResult!.speakingWindows.map((w) => ({
            startSec: w.startSec,
            endSec: w.endSec,
            cropX: w.cropX,
            cropY: w.cropY,
            source: 'lips' as const,
            zone: w.zone,
          }))
        : audioActivity.speechWindows.map((w) => ({
            startSec: w.startSec,
            endSec: w.endSec,
            cropX: lipResult?.suggestedCrop?.cropX ?? 0.5,
            cropY: lipResult?.suggestedCrop?.cropY ?? 0.45,
            source: 'audio_rms' as const,
            zone: undefined,
          }));

      const voices = args.voiceAssets as Array<{
        path: string;
        expectedText?: string;
        minSpeed?: number;
        maxSpeed?: number;
      }>;
      const hasExpectedText = voices.some((v) => Boolean(v.expectedText?.trim()));
      const shouldRunVideoWhisper = args.useWhisper === true || (hasExpectedText && args.useWhisper !== false);
      let videoTranscript: Awaited<ReturnType<typeof transcribeWords>> | null = null;
      if (shouldRunVideoWhisper && hasExpectedText) {
        try {
          videoTranscript = await transcribeWords(absVideo, {
            language: args.language,
            modelSize: 'tiny',
            signal: deps.signal,
          });
        } catch {
          videoTranscript = null;
        }
      }
      const dpMatches =
        videoTranscript && videoTranscript.segments.length > 0 && hasExpectedText
          ? alignExpectedTextsToWindows(
              voices.map((v) => v.expectedText?.trim() ?? ''),
              videoTranscript.segments,
            )
          : null;
      const usedDpSegments = new Set<number>();
      if (dpMatches) {
        for (const m of dpMatches) {
          if (m.windowIndex !== null) usedDpSegments.add(m.windowIndex);
        }
      }
      const usedFallbackWindows = new Set<number>();
      if (dpMatches && videoTranscript) {
        for (let wi = 0; wi < windows.length; wi++) {
          const w = windows[wi]!;
          const overlapsDp = [...usedDpSegments].some((si) => {
            const seg = videoTranscript!.segments[si]!;
            return Math.min(w.endSec, seg.endSec) > Math.max(w.startSec, seg.startSec);
          });
          if (overlapsDp) usedFallbackWindows.add(wi);
        }
      }

      const matches: Array<{
        index: number;
        voicePath: string;
        sourceTrimStartSec: number;
        sourceTrimEndSec: number;
        sourceDurSec: number;
        matchedWindow: { startSec: number; endSec: number; source: string; zone?: string } | null;
        matchMethod: 'transcript_dp' | 'lip_order' | 'rms_order' | 'sequential_fallback';
        similarityScore?: number;
        recommendedStartSec: number;
        recommendedSpeed: number;
        resultingDurSec: number;
        cropX: number;
        cropY: number;
        confidence: 'high' | 'medium' | 'low';
        transcript?: string;
        warnings: string[];
      }> = [];

      let fallbackCursor = 0;
      let dpMatchedCount = 0;
      for (let i = 0; i < voices.length; i++) {
        const v = voices[i]!;
        const absVoice = await deps.projectStore.resolveAssetAbsolutePath(projectId, v.path);
        const active = await ffmpegMedia.detectAudioActiveRange(absVoice, { signal: deps.signal });
        const trimStart = active.startSec;
        const trimEnd = active.endSec;
        const srcDur = Math.max(0.2, trimEnd - trimStart);
        let transcript: string | undefined;
        if (args.useWhisper) {
          try {
            const tr = await transcribeWords(absVoice, {
              language: args.language,
              modelSize: 'tiny',
              signal: deps.signal,
            });
            transcript = tr.text;
          } catch {
            transcript = undefined;
          }
        }
        const dpHit = dpMatches?.[i];
        const dpSeg = dpHit && dpHit.windowIndex !== null && videoTranscript
          ? videoTranscript.segments[dpHit.windowIndex]
          : undefined;
        let win: (typeof windows)[number] | null = null;
        let matchMethod: 'transcript_dp' | 'lip_order' | 'rms_order' | 'sequential_fallback' = 'sequential_fallback';
        let similarityScore: number | undefined;

        if (dpSeg && dpHit) {
          dpMatchedCount += 1;
          matchMethod = 'transcript_dp';
          similarityScore = dpHit.score;
          const overlapLip = lipResult?.speakingWindows.find(
            (lw) => Math.min(lw.endSec, dpSeg.endSec) > Math.max(lw.startSec, dpSeg.startSec),
          );
          win = {
            startSec: dpSeg.startSec,
            endSec: dpSeg.endSec,
            cropX: overlapLip?.cropX ?? lipResult?.suggestedCrop?.cropX ?? 0.5,
            cropY: overlapLip?.cropY ?? lipResult?.suggestedCrop?.cropY ?? 0.45,
            source: 'lips',
            zone: overlapLip?.zone,
          };
          transcript = transcript ?? dpSeg.text;
        } else {
          const nextIdx = windows.findIndex((_, wi) => !usedFallbackWindows.has(wi));
          if (nextIdx >= 0) {
            usedFallbackWindows.add(nextIdx);
            win = windows[nextIdx]!;
            matchMethod = win.source === 'lips' ? 'lip_order' : 'rms_order';
          }
        }

        const warnings: string[] = [];
        let startSec = fallbackCursor;
        let speed = 1;
        let confidence: 'high' | 'medium' | 'low' = 'low';
        let cropX = lipResult?.suggestedCrop?.cropX ?? 0.5;
        let cropY = lipResult?.suggestedCrop?.cropY ?? 0.45;
        if (win) {
          startSec = win.startSec;
          cropX = win.cropX;
          cropY = win.cropY;
          const winDur = Math.max(0.2, win.endSec - win.startSec);
          const minSp = Math.max(0.5, Math.min(1.5, v.minSpeed ?? 0.85));
          const maxSp = Math.max(minSp, Math.min(2.0, v.maxSpeed ?? 1.45));
          const ideal = srcDur / winDur;
          speed = Number(Math.max(minSp, Math.min(maxSp, ideal)).toFixed(3));
          const resulting = srcDur / speed;
          if (matchMethod === 'transcript_dp') {
            if ((similarityScore ?? 0) >= 0.65 && Math.abs(resulting - winDur) <= 0.35) {
              confidence = 'high';
            } else if ((similarityScore ?? 0) >= 0.4 || Math.abs(resulting - winDur) <= 0.6) {
              confidence = 'medium';
            } else {
              confidence = 'low';
              warnings.push(`Transcript DP match score ${(similarityScore ?? 0).toFixed(2)}, window ${winDur.toFixed(2)}s vs ${resulting.toFixed(2)}s.`);
            }
          } else {
            if (Math.abs(resulting - winDur) <= 0.25 && win.source === 'lips') {
              confidence = 'high';
            } else if (Math.abs(resulting - winDur) <= 0.6) {
              confidence = 'medium';
            } else {
              confidence = 'low';
              warnings.push(`Window ${winDur.toFixed(2)}s vs fitted stem ${resulting.toFixed(2)}s (ideal ${ideal.toFixed(2)}x).`);
            }
            if (win.source === 'audio_rms') {
              warnings.push('Matched via RMS audio energy (face not prominent); verify lip timing by ear.');
            }
          }
        } else {
          warnings.push('No spare speaking window found; placed sequentially after previous stem.');
        }
        const resultingDur = Number((srcDur / speed).toFixed(3));
        fallbackCursor = Math.max(fallbackCursor, Number((startSec + resultingDur + 0.08).toFixed(3)));
        matches.push({
          index: i,
          voicePath: v.path,
          sourceTrimStartSec: trimStart,
          sourceTrimEndSec: trimEnd,
          sourceDurSec: Number(srcDur.toFixed(3)),
          matchedWindow: win
            ? {
                startSec: win.startSec,
                endSec: win.endSec,
                source: matchMethod === 'transcript_dp' ? 'transcript_dp' : win.source,
                ...(win.zone ? { zone: win.zone } : {}),
              }
            : null,
          matchMethod,
          ...(similarityScore !== undefined ? { similarityScore } : {}),
          recommendedStartSec: Number(startSec.toFixed(3)),
          recommendedSpeed: speed,
          resultingDurSec: resultingDur,
          cropX,
          cropY,
          confidence,
          ...(transcript !== undefined ? { transcript } : {}),
          warnings,
        });
      }

      const sourceMode =
        dpMatchedCount > 0
          ? usingLipWindows
            ? 'transcript_dp+mediapipe_lips'
            : 'transcript_dp+audio_rms'
          : usingLipWindows
            ? 'mediapipe_lips_multi_speaker'
            : 'audio_rms_fallback';

      return {
        videoAssetPath: args.videoAssetPath,
        sourceMode,
        faceDetectedRatio: lipResult?.faceDetectedRatio ?? 0,
        speakerTracksCount: lipResult?.speakerTracks?.length ?? 0,
        videoTranscriptSegments: videoTranscript?.segments.length ?? 0,
        dpMatchedCount,
        windowsDetected: windows.length,
        matches,
      };
    },
  },
  {
    name: 'opentv_editor_auto_edit',
    title: 'One-Command Closed-Loop Auto-Edit',
    description:
      'Run the full non-destructive auto-edit pipeline in one step: syncFromNodes, autoTrimSilence, optional autoJumpCut, fitToWindows, autoAlignAudio, optional MP4 render, automated QA check, and 1-shot loudnorm remediation if loudness/peak misses targets.',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      nodeId: z.string().optional(),
      syncFromNodes: z.boolean().optional(),
      forceSyncNodes: z.boolean().optional(),
      autoTrimSilence: z.boolean().optional(),
      autoTrimFrozenEnds: z.boolean().optional(),
      maxFrozenTrimSec: z.number().min(0.1).max(1.5).optional(),
      autoJumpCut: z.boolean().optional(),
      maxJumpCutRemoveRatio: z.number().min(0.1).max(0.95).optional(),
      autoAlignAudio: z.boolean().optional(),
      jCutSec: z.number().min(0).max(1.5).optional(),
      autoBalanceVo: z.boolean().optional(),
      targetVoDb: z.number().min(-30).max(-8).optional(),
      fitToWindows: z
        .array(
          z.object({
            clipId: z.string().min(1),
            startSec: z.number().nonnegative(),
            endSec: z.number().positive(),
            minSpeed: z.number().min(0.5).max(1.5).optional(),
            maxSpeed: z.number().min(0.8).max(2.0).optional(),
          }),
        )
        .optional(),
      renderOutput: z.boolean().optional(),
      rangeStartSec: z.number().nonnegative().optional(),
      rangeEndSec: z.number().positive().optional(),
      outputFilename: z.string().optional(),
      dryRun: z.boolean().optional(),
      targetLufsMin: z.number().min(-40).max(-5).optional(),
      maxTruePeakDbtp: z.number().min(-6).max(3).optional(),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const updateTool = OPENTV_MCP_TOOLS.find((t) => t.name === 'opentv_editor_update_timeline');
      if (!updateTool) throw new Error('Internal error: opentv_editor_update_timeline missing.');
      const updateRes = (await updateTool.handler(
        {
          projectId,
          canvasId: args.canvasId,
          nodeId: args.nodeId,
          syncFromNodes: args.syncFromNodes !== false,
          forceSyncNodes: args.forceSyncNodes === true,
          autoTrimSilence: args.autoTrimSilence !== false,
          autoTrimFrozenEnds: args.autoTrimFrozenEnds === true,
          maxFrozenTrimSec: args.maxFrozenTrimSec,
          autoJumpCut: args.autoJumpCut === true,
          maxJumpCutRemoveRatio: args.maxJumpCutRemoveRatio,
          fitToWindows: args.fitToWindows,
          autoAlignAudio: args.autoAlignAudio !== false,
          jCutSec: args.jCutSec,
          autoBalanceVo: args.autoBalanceVo === true,
          targetVoDb: args.targetVoDb,
          dryRun: args.dryRun === true,
        },
        deps,
      )) as {
        dryRun: boolean;
        canvasId: string;
        canvasRevision: string;
        nodeId: string;
        changes: Record<string, unknown>;
        timeline: EditorTimelineState;
      };

      if (args.dryRun || !args.renderOutput) {
        return { ...updateRes, rendered: false };
      }

      const project = await deps.projectStore.getProject(projectId);
      let timeline = updateRes.timeline;
      const resolveDims = (t: EditorTimelineState) => {
        const hi = t.resolution === '1080p';
        switch (t.aspectRatio) {
          case '16:9':
            return hi ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
          case '1:1':
            return hi ? { width: 1080, height: 1080 } : { width: 720, height: 720 };
          case '4:3':
            return hi ? { width: 1440, height: 1080 } : { width: 960, height: 720 };
          default:
            return hi ? { width: 1080, height: 1920 } : { width: 720, height: 1280 };
        }
      };
      const rawName = args.outputFilename
        ? sanitizeFilename(String(args.outputFilename))
        : `auto-edit-${randomUUID().slice(0, 6)}.mp4`;
      const filename = rawName.toLowerCase().endsWith('.mp4') ? rawName : `${rawName}.mp4`;
      const relativePath = `assets/videos/${filename}`;
      const absOut = path.join(project.rootDir, relativePath);
      await mkdir(path.dirname(absOut), { recursive: true });

      const renderOnce = async (tl: EditorTimelineState) => {
        const dims = resolveDims(tl);
        const videoClips = tl.clips.filter((c) => c.track === 'video').sort((a, b) => a.startSec - b.startSec);
        if (videoClips.length === 0) throw new Error('Cannot render: timeline has no video clips.');
        const audioClips = tl.clips.filter((c) => c.track !== 'video');
        const resolvedClips = await Promise.all(
          videoClips.map(async (c) => ({
            path: await deps.projectStore.resolveAssetAbsolutePath(c.sourceProjectId || projectId, c.assetPath),
            trimStartSec: c.trimStartSec,
            trimEndSec: c.trimEndSec,
            durationSec: c.durationSec,
            speed: c.speed,
            speedSegments: c.speedSegments,
            preservePitch: c.preservePitch,
            zoom: c.zoom,
            zoomEnd: c.zoomEnd,
            zoomEasing: c.zoomEasing,
            zoomKeyframes: c.zoomKeyframes,
            cropX: c.cropX,
            cropY: c.cropY,
            freezeEndSec: c.freezeEndSec,
            highpassHz: c.highpassHz,
            denoise: c.denoise,
            vocalEq: c.vocalEq,
            muteRanges: c.muteRanges,
            volume: c.volume,
            muted: c.muted,
            brightness: c.brightness,
            contrast: c.contrast,
            saturation: c.saturation,
            filterPreset: c.filterPreset,
            sceneGroup: c.sceneGroup,
            transitionIn: c.transitionIn,
            transitionDurationSec: c.transitionDurationSec,
          })),
        );
        const resolvedAudio = await Promise.all(
          audioClips.map(async (c) => ({
            path: await deps.projectStore.resolveAssetAbsolutePath(c.sourceProjectId || projectId, c.assetPath),
            role: (c.track === 'audio-bgm' ? 'bgm' : c.track === 'audio-sfx' ? 'sfx' : 'voiceover') as 'voiceover' | 'bgm' | 'sfx',
            startSec: c.startSec,
            trimStartSec: c.trimStartSec,
            trimEndSec: c.trimEndSec,
            durationSec: c.durationSec,
            speed: c.speed,
            preservePitch: c.preservePitch,
            fadeInSec: c.fadeInSec,
            fadeOutSec: c.fadeOutSec,
            highpassHz: c.highpassHz,
            denoise: c.denoise,
            vocalEq: c.vocalEq,
            muteRanges: c.muteRanges,
            volume: c.muted ? 0 : c.volume,
            volumeKeyframes: c.volumeKeyframes,
          })),
        );
        const resolvedOverlays = tl.overlays
          ? await Promise.all(
              tl.overlays.map(async (ov) => ({
                path: await deps.projectStore.resolveAssetAbsolutePath(ov.sourceProjectId || projectId, ov.assetPath),
                startSec: ov.startSec,
                durationSec: ov.durationSec,
                x: ov.x,
                y: ov.y,
                scale: ov.scale,
                opacity: ov.opacity,
                fadeInSec: ov.fadeInSec,
                fadeOutSec: ov.fadeOutSec,
                slideFrom: ov.slideFrom,
              })),
            )
          : [];
        return ffmpegMedia.stitchClips({
          signal: deps.signal,
          clips: resolvedClips,
          audioTracks: resolvedAudio,
          overlays: resolvedOverlays,
          outputPath: absOut,
          width: dims.width,
          height: dims.height,
          fps: tl.fps,
          subtitles: tl.burnSubtitles !== false ? tl.subtitles : undefined,
          keepClipAudio: tl.keepClipAudio !== false,
          duckBgm: tl.duckBgm,
          duckOptions: tl.duckOptions,
          loudnorm: tl.loudnorm,
          autoColorMatch: tl.autoColorMatch,
          grainStrength: tl.grainStrength,
          audioCrossfadeSec: tl.audioCrossfadeSec,
          lutPath: tl.lutPath
            ? await deps.projectStore.resolveAssetAbsolutePath(projectId, tl.lutPath)
            : undefined,
          subtitleLanguage: tl.subtitleLanguage,
          subtitleSafeZone: tl.subtitleSafeZone,
          rangeStartSec: args.rangeStartSec,
          rangeEndSec: args.rangeEndSec,
        });
      };

      let stitch = await renderOnce(timeline);
      let qa = await runEditorQaCheck(absOut, { timeline, signal: deps.signal });
      const targetLufsMin = args.targetLufsMin ?? -17.5;
      const maxTruePeakDbtp = args.maxTruePeakDbtp ?? -1.0;
      let remediation: {
        enabledLoudnorm: boolean;
        reason: string;
        previousLufs: number | null;
        previousTruePeakDbtp: number | null;
      } | null = null;

      const needsLoudnorm =
        qa.hasAudio &&
        !timeline.loudnorm &&
        ((qa.integratedLufs !== null && qa.integratedLufs < targetLufsMin) ||
          (qa.truePeakDbtp !== null && qa.truePeakDbtp > maxTruePeakDbtp));

      if (needsLoudnorm) {
        remediation = {
          enabledLoudnorm: true,
          reason: `LUFS ${qa.integratedLufs ?? 'n/a'} < ${targetLufsMin} or peak ${qa.truePeakDbtp ?? 'n/a'} > ${maxTruePeakDbtp}`,
          previousLufs: qa.integratedLufs,
          previousTruePeakDbtp: qa.truePeakDbtp,
        };
        await saveEditorTimelineSnapshot(project.rootDir, updateRes.nodeId, timeline, 'auto_edit_remediation');
        timeline = { ...timeline, loudnorm: true };
        const { canvas, meta: updatedNode } = await deps.projectStore.mutateCanvas<CanvasNode>(
          projectId,
          updateRes.canvasId,
          async (current) => {
            const idx = current.nodes.findIndex((n) => n.id === updateRes.nodeId);
            if (idx < 0) throw new Error(`Editor node not found: ${updateRes.nodeId}`);
            const existing = current.nodes[idx]!;
            const nextNode: CanvasNode = {
              ...existing,
              data: { ...existing.data, editorTimeline: timeline },
            };
            const nodes = [...current.nodes];
            nodes[idx] = nextNode;
            return { patch: { nodes }, meta: nextNode };
          },
        );
        reportCanvasCommit(deps, canvas, updatedNode);
        stitch = await renderOnce(timeline);
        qa = await runEditorQaCheck(absOut, { timeline, signal: deps.signal });
      }

      const asset = await deps.projectStore.registerExistingAsset(projectId, relativePath, {
        kind: 'video',
        category: 'final',
        role: 'final',
        canvasId: updateRes.canvasId,
        source: 'generated',
        width: stitch.width,
        height: stitch.height,
        durationSec: stitch.durationSec,
      });
      emitEvent({
        type: 'assets:updated',
        projectId,
        canvasId: updateRes.canvasId,
        payload: { asset },
      });

      return {
        dryRun: false,
        rendered: true,
        canvasId: updateRes.canvasId,
        nodeId: updateRes.nodeId,
        changes: updateRes.changes,
        remediation,
        asset,
        stitch,
        qa,
        timeline,
      };
    },
  },
  {
    name: 'opentv_editor_detect_beats',
    title: 'Detect Audio Beat Grid / BPM',
    description:
      'Analyze an audio or video asset locally via FFmpeg PCM onset flux and autocorrelation to estimate BPM, confidence, and beat timestamps for beat-synced editing.',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().min(1),
      assetPath: z.string().min(1),
      minBpm: z.number().min(40).max(120).optional(),
      maxBpm: z.number().min(60).max(220).optional(),
    },
    handler: async (args, deps) => {
      const absPath = await deps.projectStore.resolveAssetAbsolutePath(
        String(args.projectId),
        String(args.assetPath),
      );
      const result = await ffmpegMedia.analyzeBeatGrid(absPath, {
        minBpm: args.minBpm,
        maxBpm: args.maxBpm,
        signal: deps.signal,
      });
      return { ...result };
    },
  },
  {
    name: 'opentv_editor_auto_reframe',
    title: 'Auto-Reframe Clip to Follow Subject',
    description:
      'Run MediaPipe centroid face tracking on a video clip and generate smooth face-following zoomKeyframes (ideal for 16:9 -> 9:16 reframing). Supports dryRun.',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      nodeId: z.string().optional(),
      clipId: z.string().optional(),
      targetZoom: z.number().min(1).max(3).optional(),
      minStepSec: z.number().min(0.2).max(5).optional(),
      sampleFps: z.number().min(1).max(10).optional(),
      easing: z.enum(['linear', 'easeInOut', 'easeOut']).optional(),
      dryRun: z.boolean().optional(),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const canvas = await deps.projectStore.getCanvas(projectId, args.canvasId);
      const targetNode = args.nodeId
        ? canvas.nodes.find((n) => n.id === String(args.nodeId))
        : canvas.nodes.find((n) => n.type === 'editor');
      if (!targetNode || targetNode.type !== 'editor' || !targetNode.data.editorTimeline) {
        throw new Error(`No saved editor timeline found on canvas "${canvas.id}".`);
      }
      const tl = targetNode.data.editorTimeline;
      const clip = args.clipId
        ? tl.clips.find((c) => c.id === String(args.clipId))
        : tl.clips.find((c) => c.track === 'video' && c.kind === 'video');
      if (!clip) {
        throw new Error('Target video clip not found on timeline.');
      }
      const absVideo = await deps.projectStore.resolveAssetAbsolutePath(clip.sourceProjectId || projectId, clip.assetPath);
      const lips = await detectLipActivity(absVideo, {
        sampleFps: args.sampleFps ?? 4,
        signal: deps.signal,
      });
      const trimStart = clip.trimStartSec ?? 0;
      const speed = clip.speed !== undefined && Number.isFinite(clip.speed) ? Math.max(0.5, Math.min(2, clip.speed)) : 1;
      const trimEnd = clip.trimEndSec ?? trimStart + clip.durationSec * speed;
      const localPoints = (lips.facePath ?? [])
        .filter((pt) => pt.t >= trimStart && pt.t <= trimEnd)
        .map((pt) => ({ ...pt, t: Math.max(0, Math.min(clip.durationSec, (pt.t - trimStart) / speed)) }));
      const zoomKeyframes = buildAutoReframeKeyframes(localPoints, {
        targetZoom: args.targetZoom ?? 1.35,
        minStepSec: args.minStepSec ?? 0.6,
        easing: args.easing ?? 'easeInOut',
      });
      if (args.dryRun || zoomKeyframes.length === 0) {
        return {
          dryRun: Boolean(args.dryRun),
          canvasId: canvas.id,
          nodeId: targetNode.id,
          clipId: clip.id,
          faceDetectedRatio: lips.faceDetectedRatio,
          facePathPoints: localPoints.length,
          zoomKeyframes,
        };
      }
      const project = await deps.projectStore.getProject(projectId);
      await saveEditorTimelineSnapshot(project.rootDir, targetNode.id, tl, 'auto_reframe');
      const nextTimeline: EditorTimelineState = {
        ...tl,
        clips: tl.clips.map((c) => (c.id === clip.id ? { ...c, zoomKeyframes } : c)),
      };
      const { canvas: updatedCanvas, meta: updatedNode } = await deps.projectStore.mutateCanvas<CanvasNode>(
        projectId,
        canvas.id,
        async (current) => {
          const idx = current.nodes.findIndex((n) => n.id === targetNode.id);
          if (idx < 0) throw new Error(`Editor node not found: ${targetNode.id}`);
          const existing = current.nodes[idx]!;
          const nextNode: CanvasNode = {
            ...existing,
            data: { ...existing.data, editorTimeline: nextTimeline },
          };
          const nodes = [...current.nodes];
          nodes[idx] = nextNode;
          return { patch: { nodes }, meta: nextNode };
        },
      );
      reportCanvasCommit(deps, updatedCanvas, updatedNode);
      return {
        dryRun: false,
        canvasId: updatedCanvas.id,
        nodeId: updatedNode.id,
        clipId: clip.id,
        faceDetectedRatio: lips.faceDetectedRatio,
        facePathPoints: localPoints.length,
        zoomKeyframes,
      };
    },
  },
  {
    name: 'opentv_canvas_set_continuity_lock',
    title: 'Set Canvas Continuity Lock (Bible)',
    description:
      'Read or update the canvas Continuity Lock / Style Bible (locked, characterIds, stylePrompt, lightingLock, wardrobeLock, cameraLock, negativeLock). When locked is true, new image/video nodes and createNextVideoNode continuations automatically append missing continuity locks.',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      locked: z.boolean().optional(),
      characterIds: z.array(z.string()).optional(),
      stylePrompt: z.string().optional(),
      lightingLock: z.string().optional(),
      wardrobeLock: z.string().optional(),
      cameraLock: z.string().optional(),
      negativeLock: z.string().optional(),
      previewPrompt: z.string().optional(),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const hasMutation =
        args.locked !== undefined ||
        args.characterIds !== undefined ||
        args.stylePrompt !== undefined ||
        args.lightingLock !== undefined ||
        args.wardrobeLock !== undefined ||
        args.cameraLock !== undefined ||
        args.negativeLock !== undefined;

      if (!hasMutation) {
        const canvas = await deps.projectStore.getCanvas(projectId, args.canvasId);
        const lock = canvas.consistencyLock;
        return {
          canvasId: canvas.id,
          consistencyLock: lock ?? null,
          ...(args.previewPrompt ? { preview: applyContinuityLock(args.previewPrompt, lock) } : {}),
        };
      }

      const { canvas, meta: updatedLock } = await deps.projectStore.mutateCanvas(
        projectId,
        args.canvasId,
        (current) => {
          const prev = current.consistencyLock ?? { locked: true, characterIds: [] };
          const next = {
            ...prev,
            ...(args.locked !== undefined ? { locked: args.locked } : {}),
            ...(args.characterIds !== undefined ? { characterIds: args.characterIds } : {}),
            ...(args.stylePrompt !== undefined ? { stylePrompt: args.stylePrompt || undefined } : {}),
            ...(args.lightingLock !== undefined ? { lightingLock: args.lightingLock || undefined } : {}),
            ...(args.wardrobeLock !== undefined ? { wardrobeLock: args.wardrobeLock || undefined } : {}),
            ...(args.cameraLock !== undefined ? { cameraLock: args.cameraLock || undefined } : {}),
            ...(args.negativeLock !== undefined ? { negativeLock: args.negativeLock || undefined } : {}),
          };
          return { patch: { consistencyLock: next }, meta: next };
        },
      );
      reportCanvasCommit(deps, canvas);
      return {
        canvasId: canvas.id,
        canvasRevision: canvas.revision,
        consistencyLock: updatedLock,
        ...(args.previewPrompt ? { preview: applyContinuityLock(args.previewPrompt, updatedLock) } : {}),
      };
    },
  },
  {
    name: 'opentv_check_frame_consistency',
    title: 'Check First-Frame Visual Consistency',
    description:
      'Compare one or more candidate First-Frame images against a Master Plate / Character Sheet (brightness dY, chroma distance, saturation ratio) locally via FFmpeg signalstats before spending video credits.',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().min(1),
      referenceAssetPath: z.string().min(1),
      candidateAssetPaths: z.array(z.string().min(1)).min(1),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const absRef = await deps.projectStore.resolveAssetAbsolutePath(projectId, String(args.referenceAssetPath));
      const absCandidates = await Promise.all(
        (args.candidateAssetPaths as string[]).map((rel) =>
          deps.projectStore.resolveAssetAbsolutePath(projectId, rel),
        ),
      );
      const result = await checkImageConsistency(absRef, absCandidates, { signal: deps.signal });
      return {
        referenceAssetPath: args.referenceAssetPath,
        referenceStats: result.referenceStats,
        passed: result.passed,
        items: result.items.map((it, i) => ({
          candidateAssetPath: (args.candidateAssetPaths as string[])[i],
          status: it.status,
          deltaY: it.deltaY,
          chromaDelta: it.chromaDelta,
          satRatio: it.satRatio,
          hints: it.hints,
        })),
      };
    },
  },
  {
    name: 'opentv_preset_save',
    title: 'Save Production Blueprint Preset',
    description:
      'Save a reusable named Production Blueprint to disk (modelPolicy, continuityLock, pipelineRules, and optional editorRecipe) so any MCP agent can reuse exact settings across projects.',
    inputShape: {
      name: z.string().min(1),
      slug: z.string().optional(),
      description: z.string().optional(),
      projectId: z.string().optional(),
      canvasId: z.string().optional(),
      editorNodeId: z.string().optional(),
      modelPolicy: z
        .object({
          videoModel: z.string().optional(),
          maxClipSec: z.number().min(3).max(30).optional(),
          targetMinClipSec: z.number().min(2).max(20).optional(),
          aspectRatio: z.enum(['auto', '9:16', '16:9', '1:1', '4:3', '3:4']).optional(),
          resolution: z.string().optional(),
          maxWordsPerSec: z.number().min(1.2).max(4.5).optional(),
          headTailBufferSec: z.number().min(0).max(2).optional(),
        })
        .optional(),
      pipelineRules: z
        .object({
          autoExtractLastFrame: z.boolean().optional(),
          pickSharpestTail: z.boolean().optional(),
          copyMasterRefs: z.boolean().optional(),
          maxLastFrameHops: z.number().int().min(1).max(4).optional(),
          autoRunNext: z.boolean().optional(),
          autoBalanceVo: z.boolean().optional(),
          autoTrimFrozenEnds: z.boolean().optional(),
          jCutSec: z.number().min(0).max(1.5).optional(),
        })
        .optional(),
    },
    handler: async (args, deps) => {
      let modelPolicy = args.modelPolicy;
      let pipelineRules = args.pipelineRules;
      let consistencyLock;
      let editorRecipe;
      if (args.projectId) {
        const canvas = await deps.projectStore.getCanvas(String(args.projectId), args.canvasId);
        consistencyLock = canvas.consistencyLock;
        modelPolicy = modelPolicy ?? canvas.modelPolicy;
        pipelineRules = pipelineRules ?? canvas.pipelineRules;
        const exportTool = OPENTV_MCP_TOOLS.find((t) => t.name === 'opentv_editor_export_preset');
        const editorNode = args.editorNodeId
          ? canvas.nodes.find((n) => n.id === String(args.editorNodeId))
          : canvas.nodes.find((n) => n.type === 'editor' && n.data.editorTimeline);
        if (exportTool && editorNode?.data.editorTimeline) {
          editorRecipe = (await exportTool.handler(
            { projectId: args.projectId, canvasId: canvas.id, nodeId: editorNode.id },
            deps,
          )) as Record<string, unknown>;
        }
      }
      const saved = await saveProductionBlueprint({
        name: String(args.name),
        slug: args.slug,
        description: args.description,
        modelPolicy,
        consistencyLock,
        pipelineRules,
        editorRecipe: editorRecipe as Parameters<typeof saveProductionBlueprint>[0]['editorRecipe'],
      });
      return { saved: true, blueprint: saved };
    },
  },
  {
    name: 'opentv_preset_list',
    title: 'List Production Blueprint Presets',
    description: 'List all saved Production Blueprint presets stored locally on disk.',
    readOnlyHint: true,
    inputShape: {},
    handler: async () => {
      const blueprints = await listProductionBlueprints();
      return {
        count: blueprints.length,
        blueprints: blueprints.map((b) => ({
          slug: b.slug,
          name: b.name,
          description: b.description,
          updatedAt: b.updatedAt,
          videoModel: b.modelPolicy?.videoModel,
          maxClipSec: b.modelPolicy?.maxClipSec,
          hasContinuityLock: Boolean(b.consistencyLock?.locked),
          hasPipelineRules: Boolean(b.pipelineRules),
          hasEditorRecipe: Boolean(b.editorRecipe),
        })),
      };
    },
  },
  {
    name: 'opentv_preset_apply',
    title: 'Apply Production Blueprint Preset',
    description:
      'Apply a saved Production Blueprint (modelPolicy, consistencyLock, pipelineRules, and optional editorRecipe) onto a target canvas. Supports dryRun.',
    inputShape: {
      slug: z.string().min(1),
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      editorNodeId: z.string().optional(),
      applyEditorRecipe: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    },
    handler: async (args, deps) => {
      const bp = await getProductionBlueprint(String(args.slug));
      if (!bp) throw new Error(`Production blueprint "${String(args.slug)}" not found.`);
      const projectId = String(args.projectId);
      const canvasPreview = await deps.projectStore.getCanvas(projectId, args.canvasId);
      if (args.dryRun) {
        return {
          dryRun: true,
          slug: bp.slug,
          canvasId: canvasPreview.id,
          willApply: {
            modelPolicy: Boolean(bp.modelPolicy),
            consistencyLock: Boolean(bp.consistencyLock),
            pipelineRules: Boolean(bp.pipelineRules),
            editorRecipe: Boolean(args.applyEditorRecipe !== false && bp.editorRecipe),
          },
          blueprint: bp,
        };
      }
      const { canvas } = await deps.projectStore.mutateCanvas(projectId, canvasPreview.id, () => ({
        patch: {
          ...(bp.modelPolicy ? { modelPolicy: bp.modelPolicy } : {}),
          ...(bp.consistencyLock ? { consistencyLock: bp.consistencyLock } : {}),
          ...(bp.pipelineRules ? { pipelineRules: bp.pipelineRules } : {}),
        },
        meta: undefined,
      }));
      reportCanvasCommit(deps, canvas);

      let editorApplyResult: unknown = null;
      if (args.applyEditorRecipe !== false && bp.editorRecipe) {
        const edNode = args.editorNodeId
          ? canvas.nodes.find((n) => n.id === String(args.editorNodeId))
          : canvas.nodes.find((n) => n.type === 'editor');
        const applyTool = OPENTV_MCP_TOOLS.find((t) => t.name === 'opentv_editor_apply_preset');
        if (edNode && applyTool) {
          editorApplyResult = await applyTool.handler(
            {
              projectId,
              canvasId: canvas.id,
              nodeId: edNode.id,
              preset: {
                presetVersion: 1,
                ...bp.editorRecipe,
                clipRules: bp.editorRecipe.clipRules ?? [],
              },
            },
            deps,
          );
        }
      }
      return {
        dryRun: false,
        slug: bp.slug,
        canvasId: canvas.id,
        canvasRevision: canvas.revision,
        modelPolicy: canvas.modelPolicy,
        consistencyLock: canvas.consistencyLock,
        pipelineRules: canvas.pipelineRules,
        editorApplyResult,
      };
    },
  },
  {
    name: 'opentv_preset_delete',
    title: 'Delete Production Blueprint Preset',
    description: 'Delete a saved Production Blueprint preset by slug.',
    inputShape: {
      slug: z.string().min(1),
    },
    handler: async (args) => {
      const deleted = await deleteProductionBlueprint(String(args.slug));
      return { deleted, slug: String(args.slug) };
    },
  },
  {
    name: 'opentv_plan_shots',
    title: 'Plan Shots for Model Clip Limits',
    description:
      'Split script lines automatically to fit video model clip limits (e.g. Veo 8s, Omni 10s, Wan 5s) using natural dialogue word-budgets (reserving head/tail buffer for auto-trim) and enforcing maxLastFrameHops=2.',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().optional(),
      canvasId: z.string().optional(),
      videoModel: z.string().optional(),
      maxClipSec: z.number().min(3).max(30).optional(),
      minClipSec: z.number().min(2).max(20).optional(),
      maxWordsPerSec: z.number().min(1.2).max(4.5).optional(),
      headTailBufferSec: z.number().min(0).max(2).optional(),
      maxLastFrameHops: z.number().int().min(1).max(4).optional(),
      lines: z
        .array(
          z.object({
            speaker: z.string().optional(),
            text: z.string().min(1),
            sceneGroup: z.string().optional(),
            chainMode: z.enum(['new_angle', 'same_action']).optional(),
          }),
        )
        .min(1),
    },
    handler: async (args, deps) => {
      let modelPolicy;
      if (args.projectId) {
        try {
          const canvas = await deps.projectStore.getCanvas(String(args.projectId), args.canvasId);
          modelPolicy = canvas.modelPolicy;
        } catch {
          // fail-open: use explicit options if canvas unavailable
        }
      }
      return {
        ...planShotsForModelLimit(args.lines, {
          videoModel: args.videoModel,
          modelPolicy,
          maxClipSec: args.maxClipSec,
          minClipSec: args.minClipSec,
          maxWordsPerSec: args.maxWordsPerSec,
          headTailBufferSec: args.headTailBufferSec,
          maxLastFrameHops: args.maxLastFrameHops,
        }),
      };
    },
  },
  {
    name: 'opentv_chain_video_shots',
    title: 'Build Chained Video Shots Graph',
    description:
      'One-call graph builder: creates video nodes left-to-right from planned shots, attaches Master Anchor ref_image nodes to every shot, applies canvas consistencyLock, and wires autoExtractFromNodeId (0-credit auto last-frame extraction on completion) for same_action shots.',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      masterRefNodeIds: z.array(z.string().min(1)).optional(),
      videoModel: z.string().optional(),
      providerId: z.string().optional(),
      aspectRatio: ASPECT_RATIO_ENUM.optional(),
      resolution: z.string().optional(),
      autoExtractLastFrame: z.boolean().optional(),
      startX: z.number().optional(),
      startY: z.number().optional(),
      shots: z
        .array(
          z.object({
            label: z.string().min(1),
            prompt: z.string().optional(),
            dialogueText: z.string().optional(),
            durationSec: z.number().min(2).max(30).optional(),
            chainMode: z.enum(['new_angle', 'same_action']).optional(),
          }),
        )
        .min(1),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const autoExtract = args.autoExtractLastFrame !== false;
      const startX = args.startX ?? 200;
      const startY = args.startY ?? 200;
      const spacingX = 420;

      const { canvas, meta } = await deps.projectStore.mutateCanvas(
        projectId,
        args.canvasId,
        (current) => {
          const nodes = [...current.nodes];
          const edges: CanvasEdge[] = [...current.edges];
          const validMasters = ((args.masterRefNodeIds ?? []) as string[]).filter((rid: string) =>
            nodes.some((n) => n.id === rid && n.type === 'image'),
          );
          const createdNodes: Array<{ id: string; label: string; mode: string; autoExtractFromNodeId?: string }> = [];
          const createdEdgeIds: string[] = [];
          let prevVideoId: string | undefined;

          const model = args.videoModel ?? current.modelPolicy?.videoModel;
          const aspectRatio = args.aspectRatio ?? current.modelPolicy?.aspectRatio ?? '9:16';
          const resolution = args.resolution ?? current.modelPolicy?.resolution ?? '720p';

          (args.shots as Array<{
            label: string;
            prompt?: string;
            dialogueText?: string;
            durationSec?: number;
            chainMode?: 'new_angle' | 'same_action';
          }>).forEach((shot, i: number) => {
            const id = `node-${randomUUID()}`;
            const isChain = i > 0 && shot.chainMode === 'same_action' && Boolean(prevVideoId);
            const rawPrompt = shot.prompt?.trim() || shot.dialogueText?.trim() || '';
            const locked = applyContinuityLock(rawPrompt, current.consistencyLock);
            const newNode: CanvasNode = {
              id,
              type: 'video',
              position: { x: startX + i * spacingX, y: startY },
              data: {
                nodeType: 'video',
                status: 'idle',
                label: shot.label,
                prompt: locked.prompt,
                ...(locked.negativePromptAddition ? { negativePrompt: locked.negativePromptAddition } : {}),
                ...(shot.dialogueText ? { dialogueText: shot.dialogueText } : {}),
                durationSec: shot.durationSec ?? current.modelPolicy?.maxClipSec ?? 8,
                mode: isChain ? 'image-to-video' : 'reference-to-video',
                aspectRatio,
                resolution,
                ...(model ? { model } : {}),
                ...(args.providerId ? { providerId: args.providerId } : {}),
                ...(isChain && autoExtract && prevVideoId ? { autoExtractFromNodeId: prevVideoId } : {}),
              },
            };
            nodes.push(newNode);
            // Only attach Master Anchor ref_image edges on reference-to-video (new_angle) shots.
            // Mixing first_frame + ref_image on image-to-video nodes is rejected by compatible video providers.
            if (!isChain) {
              for (const masterId of validMasters) {
                const eId = `edge-${randomUUID()}`;
                edges.push({
                  id: eId,
                  source: masterId,
                  target: id,
                  sourceHandle: 'out_image',
                  targetHandle: 'ref_image',
                });
                createdEdgeIds.push(eId);
              }
            }
            createdNodes.push({
              id,
              label: shot.label,
              mode: newNode.data.mode ?? 'reference-to-video',
              ...(newNode.data.autoExtractFromNodeId ? { autoExtractFromNodeId: newNode.data.autoExtractFromNodeId } : {}),
            });
            prevVideoId = id;
          });
          return { patch: { nodes, edges }, meta: { createdNodes, createdEdgeIds, masterRefsAttached: validMasters.length } };
        },
      );
      reportCanvasCommit(deps, canvas);
      return {
        canvasId: canvas.id,
        canvasRevision: canvas.revision,
        ...meta,
      };
    },
  },
  {
    name: 'opentv_editor_generate_ambience',
    title: 'Generate Procedural Ambience Bed',
    description:
      'Generate a loopable, royalty-free stereo ambience WAV (outdoor-breeze, city-distant, or room-tone) locally via FFmpeg so muted video timelines never sound dead, and register it in assets/audio/.',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      preset: z.enum(['outdoor-breeze', 'city-distant', 'room-tone']).optional(),
      durationSec: z.number().min(1).max(300).optional(),
      amplitude: z.number().min(0.01).max(1).optional(),
      outputFilename: z.string().optional(),
    },
    handler: async (args, deps) => {
      const project = await deps.projectStore.getProject(String(args.projectId));
      const preset = (args.preset ?? 'outdoor-breeze') as 'outdoor-breeze' | 'city-distant' | 'room-tone';
      const rawName = args.outputFilename
        ? sanitizeFilename(String(args.outputFilename))
        : `ambience-${preset}-${randomUUID().slice(0, 6)}.wav`;
      const filename = rawName.toLowerCase().endsWith('.wav') ? rawName : `${rawName}.wav`;
      const relativePath = `assets/audio/${filename}`;
      const absOut = path.join(project.rootDir, relativePath);
      const gen = await ffmpegMedia.generateAmbienceAudio(absOut, {
        preset,
        durationSec: args.durationSec,
        amplitude: args.amplitude,
        signal: deps.signal,
      });
      const asset = await deps.projectStore.registerExistingAsset(project.id, relativePath, {
        kind: 'audio',
        category: 'audio',
        role: 'bgm',
        canvasId: args.canvasId,
        source: 'generated',
        durationSec: gen.durationSec,
      });
      emitEvent({ type: 'assets:updated', projectId: project.id, canvasId: args.canvasId, payload: { asset } });
      return { asset, ambience: gen };
    },
  },
  {
    name: 'opentv_editor_export_preset',
    title: 'Export Editor Timeline Preset',
    description:
      'Export a portable, path-free JSON recipe of a Video Editor timeline (mastering settings plus per-slot trims, speed, zoom keyframes, fades, volume keyframes) for reuse across projects.',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      nodeId: z.string().optional(),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const canvas = await deps.projectStore.getCanvas(projectId, args.canvasId);
      const editorNode = args.nodeId
        ? canvas.nodes.find((n) => n.id === String(args.nodeId))
        : canvas.nodes.find((n) => n.type === 'editor');
      if (!editorNode || editorNode.type !== 'editor' || !editorNode.data.editorTimeline) {
        throw new Error(`No saved editor timeline found on canvas "${canvas.id}".`);
      }
      const t = editorNode.data.editorTimeline;
      const nodeLabelById = new Map(canvas.nodes.map((n) => [n.id, n.data.label]));
      const counters = new Map<string, number>();
      const clipRules = t.clips.map((c) => {
        const idx = counters.get(c.track) ?? 0;
        counters.set(c.track, idx + 1);
        return {
          slotIndex: idx,
          track: c.track,
          kind: c.kind,
          label: c.label,
          ...(c.sourceNodeId && nodeLabelById.get(c.sourceNodeId)
            ? { sourceNodeLabel: nodeLabelById.get(c.sourceNodeId) }
            : {}),
          startSec: c.startSec,
          durationSec: c.durationSec,
          trimStartSec: c.trimStartSec,
          trimEndSec: c.trimEndSec,
          speed: c.speed,
          speedSegments: c.speedSegments,
          preservePitch: c.preservePitch,
          zoom: c.zoom,
          zoomEnd: c.zoomEnd,
          zoomEasing: c.zoomEasing,
          zoomKeyframes: c.zoomKeyframes,
          cropX: c.cropX,
          cropY: c.cropY,
          freezeEndSec: c.freezeEndSec,
          fadeInSec: c.fadeInSec,
          fadeOutSec: c.fadeOutSec,
          highpassHz: c.highpassHz,
          denoise: c.denoise,
          vocalEq: c.vocalEq,
          muteRanges: c.muteRanges,
          volume: c.volume,
          volumeKeyframes: c.volumeKeyframes,
          muted: c.muted,
          brightness: c.brightness,
          contrast: c.contrast,
          saturation: c.saturation,
          filterPreset: c.filterPreset,
          sceneGroup: c.sceneGroup,
          transitionIn: c.transitionIn,
          transitionDurationSec: c.transitionDurationSec,
        };
      });
      return {
        presetVersion: 1,
        aspectRatio: t.aspectRatio,
        fps: t.fps,
        resolution: t.resolution,
        keepClipAudio: t.keepClipAudio,
        burnSubtitles: t.burnSubtitles,
        duckBgm: t.duckBgm,
        duckOptions: t.duckOptions,
        loudnorm: t.loudnorm,
        autoColorMatch: t.autoColorMatch,
        grainStrength: t.grainStrength,
        audioCrossfadeSec: t.audioCrossfadeSec,
        subtitleLanguage: t.subtitleLanguage,
        subtitleSafeZone: t.subtitleSafeZone,
        defaultSubtitleStyle: t.defaultSubtitleStyle,
        clipRules,
      };
    },
  },
  {
    name: 'opentv_editor_apply_preset',
    title: 'Apply Editor Timeline Preset',
    description:
      'Apply an exported path-free timeline preset onto a target canvas Video Editor node, matching slots by sourceNodeLabel or track slotIndex (supports dryRun).',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      nodeId: z.string().optional(),
      expectedRevision: EXPECTED_REVISION_SCHEMA,
      dryRun: z.boolean().optional(),
      preset: z.object({
        presetVersion: z.number().int().min(1).default(1),
        aspectRatio: z.enum(['16:9', '9:16', '1:1', '4:3']).optional(),
        fps: z.number().int().min(12).max(60).optional(),
        resolution: z.enum(['720p', '1080p']).optional(),
        keepClipAudio: z.boolean().optional(),
        burnSubtitles: z.boolean().optional(),
        duckBgm: z.boolean().optional(),
        duckOptions: z
          .object({
            threshold: z.number().min(0.001).max(0.5).optional(),
            ratio: z.number().min(1).max(20).optional(),
            attackMs: z.number().min(1).max(2000).optional(),
            releaseMs: z.number().min(1).max(5000).optional(),
            makeup: z.number().min(1).max(10).optional(),
          })
          .optional(),
        loudnorm: z.boolean().optional(),
        autoColorMatch: z.boolean().optional(),
        audioCrossfadeSec: z.number().nonnegative().max(1.5).optional(),
        subtitleLanguage: z.string().min(2).max(16).optional(),
        subtitleSafeZone: z.enum(['default', 'reels']).optional(),
        defaultSubtitleStyle: z.enum(['classic', 'cinema', 'vivid', 'karaoke']).optional(),
        clipRules: z.array(z.record(z.string(), z.unknown())),
      }),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      const expectedRevision = args.expectedRevision ? String(args.expectedRevision) : undefined;
      const previewCanvas = await deps.projectStore.getCanvas(projectId, args.canvasId);
      const targetNode = args.nodeId
        ? previewCanvas.nodes.find((n) => n.id === String(args.nodeId))
        : previewCanvas.nodes.find((n) => n.type === 'editor');
      if (!targetNode || targetNode.type !== 'editor') {
        throw new Error(
          args.nodeId
            ? `Editor node "${String(args.nodeId)}" not found on canvas "${previewCanvas.id}".`
            : `No editor node found on canvas "${previewCanvas.id}". Create an editor node first.`,
        );
      }
      const baseTimeline: EditorTimelineState = targetNode.data.editorTimeline ?? {
        aspectRatio: '9:16',
        fps: 24,
        resolution: '1080p',
        clips: [],
        subtitles: [],
      };
      const nodeByLabel = new Map(previewCanvas.nodes.map((n) => [n.data.label, n]));
      const clipsByTrack = new Map<string, EditorTimelineClip[]>();
      for (const c of baseTimeline.clips) {
        const list = clipsByTrack.get(c.track) ?? [];
        list.push(c);
        clipsByTrack.set(c.track, list);
      }

      const matched: Array<{ track: string; slotIndex: number; clipId: string; assetPath: string }> = [];
      const unmatched: Array<{ track: string; slotIndex: number; sourceNodeLabel?: string }> = [];
      const nextClipMap = new Map(baseTimeline.clips.map((c) => [c.id, { ...c }]));

      for (const rawRule of args.preset.clipRules as Array<Record<string, unknown>>) {
        const track = String(rawRule.track ?? 'video') as EditorTimelineClip['track'];
        const slotIndex = Number(rawRule.slotIndex ?? 0);
        const sourceNodeLabel = typeof rawRule.sourceNodeLabel === 'string' ? rawRule.sourceNodeLabel : undefined;
        let existingClip = clipsByTrack.get(track)?.[slotIndex];
        let srcNode = sourceNodeLabel ? nodeByLabel.get(sourceNodeLabel) : undefined;
        if (!existingClip && srcNode) {
          existingClip = baseTimeline.clips.find((c) => c.sourceNodeId === srcNode!.id);
        }
        const takes = srcNode?.data.takeHistory;
        const activeIdx = srcNode?.data.activeTakeIndex;
        const activeTake =
          Array.isArray(takes) && typeof activeIdx === 'number' && activeIdx >= 0 && activeIdx < takes.length
            ? takes[activeIdx]
            : undefined;
        const latestAsset = activeTake?.outputAssets?.[0] ?? srcNode?.data.outputAssets?.[0];
        const rulePatch: Partial<EditorTimelineClip> = {
          ...(typeof rawRule.startSec === 'number' ? { startSec: rawRule.startSec } : {}),
          ...(typeof rawRule.durationSec === 'number' ? { durationSec: rawRule.durationSec } : {}),
          ...(typeof rawRule.trimStartSec === 'number' ? { trimStartSec: rawRule.trimStartSec } : {}),
          ...(typeof rawRule.trimEndSec === 'number' ? { trimEndSec: rawRule.trimEndSec } : {}),
          ...(typeof rawRule.speed === 'number' ? { speed: rawRule.speed } : {}),
          ...(Array.isArray(rawRule.speedSegments) ? { speedSegments: rawRule.speedSegments as EditorSpeedSegment[] } : {}),
          ...(typeof rawRule.preservePitch === 'boolean' ? { preservePitch: rawRule.preservePitch } : {}),
          ...(typeof rawRule.zoom === 'number' ? { zoom: rawRule.zoom } : {}),
          ...(typeof rawRule.zoomEnd === 'number' ? { zoomEnd: rawRule.zoomEnd } : {}),
          ...(typeof rawRule.zoomEasing === 'string' ? { zoomEasing: rawRule.zoomEasing as EditorZoomEasing } : {}),
          ...(Array.isArray(rawRule.zoomKeyframes) ? { zoomKeyframes: rawRule.zoomKeyframes as EditorZoomKeyframe[] } : {}),
          ...(typeof rawRule.cropX === 'number' ? { cropX: rawRule.cropX } : {}),
          ...(typeof rawRule.cropY === 'number' ? { cropY: rawRule.cropY } : {}),
          ...(typeof rawRule.freezeEndSec === 'number' ? { freezeEndSec: rawRule.freezeEndSec } : {}),
          ...(typeof rawRule.fadeInSec === 'number' ? { fadeInSec: rawRule.fadeInSec } : {}),
          ...(typeof rawRule.fadeOutSec === 'number' ? { fadeOutSec: rawRule.fadeOutSec } : {}),
          ...(typeof rawRule.highpassHz === 'number' ? { highpassHz: rawRule.highpassHz } : {}),
          ...(typeof rawRule.denoise === 'boolean' ? { denoise: rawRule.denoise } : {}),
          ...(typeof rawRule.vocalEq === 'boolean' ? { vocalEq: rawRule.vocalEq } : {}),
          ...(Array.isArray(rawRule.muteRanges) ? { muteRanges: rawRule.muteRanges as EditorTimeRange[] } : {}),
          ...(typeof rawRule.volume === 'number' ? { volume: rawRule.volume } : {}),
          ...(Array.isArray(rawRule.volumeKeyframes) ? { volumeKeyframes: rawRule.volumeKeyframes as EditorVolumeKeyframe[] } : {}),
          ...(typeof rawRule.muted === 'boolean' ? { muted: rawRule.muted } : {}),
          ...(typeof rawRule.brightness === 'number' ? { brightness: rawRule.brightness } : {}),
          ...(typeof rawRule.contrast === 'number' ? { contrast: rawRule.contrast } : {}),
          ...(typeof rawRule.saturation === 'number' ? { saturation: rawRule.saturation } : {}),
          ...(typeof rawRule.filterPreset === 'string' ? { filterPreset: rawRule.filterPreset as EditorTimelineClip['filterPreset'] } : {}),
          ...(typeof rawRule.sceneGroup === 'string' ? { sceneGroup: rawRule.sceneGroup } : {}),
          ...(typeof rawRule.transitionIn === 'string' ? { transitionIn: rawRule.transitionIn as EditorTimelineClip['transitionIn'] } : {}),
          ...(typeof rawRule.transitionDurationSec === 'number' ? { transitionDurationSec: rawRule.transitionDurationSec } : {}),
        };
        if (existingClip) {
          const next = {
            ...nextClipMap.get(existingClip.id)!,
            ...rulePatch,
            ...(latestAsset?.relativePath ? { assetPath: latestAsset.relativePath } : {}),
          };
          nextClipMap.set(existingClip.id, next);
          matched.push({ track, slotIndex, clipId: next.id, assetPath: next.assetPath });
        } else if (srcNode && latestAsset?.relativePath) {
          const id = `preset-${randomUUID().slice(0, 8)}`;
          const kind: EditorTimelineClip['kind'] =
            track === 'video' ? (srcNode.type === 'image' ? 'image' : 'video') : 'audio';
          const created: EditorTimelineClip = {
            id,
            label: typeof rawRule.label === 'string' ? rawRule.label : srcNode.data.label,
            track,
            kind,
            assetPath: latestAsset.relativePath,
            sourceNodeId: srcNode.id,
            startSec: typeof rawRule.startSec === 'number' ? rawRule.startSec : 0,
            durationSec: typeof rawRule.durationSec === 'number' ? rawRule.durationSec : (latestAsset.durationSec ?? 3),
            ...rulePatch,
          };
          nextClipMap.set(id, created);
          matched.push({ track, slotIndex, clipId: id, assetPath: created.assetPath });
        } else {
          unmatched.push({ track, slotIndex, sourceNodeLabel });
        }
      }

      const nextTimeline: EditorTimelineState = {
        ...baseTimeline,
        ...(args.preset.aspectRatio !== undefined ? { aspectRatio: args.preset.aspectRatio } : {}),
        ...(args.preset.fps !== undefined ? { fps: args.preset.fps } : {}),
        ...(args.preset.resolution !== undefined ? { resolution: args.preset.resolution } : {}),
        ...(args.preset.keepClipAudio !== undefined ? { keepClipAudio: args.preset.keepClipAudio } : {}),
        ...(args.preset.burnSubtitles !== undefined ? { burnSubtitles: args.preset.burnSubtitles } : {}),
        ...(args.preset.duckBgm !== undefined ? { duckBgm: args.preset.duckBgm } : {}),
        ...(args.preset.duckOptions !== undefined ? { duckOptions: args.preset.duckOptions as EditorDuckOptions } : {}),
        ...(args.preset.loudnorm !== undefined ? { loudnorm: args.preset.loudnorm } : {}),
        ...(args.preset.autoColorMatch !== undefined ? { autoColorMatch: args.preset.autoColorMatch } : {}),
        ...(args.preset.grainStrength !== undefined ? { grainStrength: args.preset.grainStrength } : {}),
        ...(args.preset.audioCrossfadeSec !== undefined ? { audioCrossfadeSec: args.preset.audioCrossfadeSec } : {}),
        ...(args.preset.subtitleLanguage !== undefined ? { subtitleLanguage: args.preset.subtitleLanguage } : {}),
        ...(args.preset.subtitleSafeZone !== undefined ? { subtitleSafeZone: args.preset.subtitleSafeZone } : {}),
        ...(args.preset.defaultSubtitleStyle !== undefined ? { defaultSubtitleStyle: args.preset.defaultSubtitleStyle } : {}),
        clips: [...nextClipMap.values()],
      };

      if (args.dryRun) {
        return {
          dryRun: true,
          canvasId: previewCanvas.id,
          nodeId: targetNode.id,
          matched,
          unmatched,
          timeline: nextTimeline,
        };
      }

      if (targetNode.data.editorTimeline) {
        const project = await deps.projectStore.getProject(projectId);
        await saveEditorTimelineSnapshot(
          project.rootDir,
          targetNode.id,
          targetNode.data.editorTimeline,
          'apply_preset',
        );
      }
      const { canvas, meta: node } = await deps.projectStore.mutateCanvas<CanvasNode>(
        projectId,
        previewCanvas.id,
        async (current) => {
          const idx = current.nodes.findIndex((n) => n.id === targetNode.id);
          if (idx < 0) throw new Error(`Editor node not found: ${targetNode.id}`);
          const existing = current.nodes[idx]!;
          const updatedNode: CanvasNode = {
            ...existing,
            data: {
              ...existing.data,
              editorTimeline: nextTimeline,
              aspectRatio: nextTimeline.aspectRatio,
              resolution: nextTimeline.resolution,
              fps: nextTimeline.fps,
            },
          };
          const nodes = [...current.nodes];
          nodes[idx] = updatedNode;
          return { patch: { nodes }, meta: updatedNode };
        },
        expectedRevision ? { expectedRevision } : undefined,
      );
      reportCanvasCommit(deps, canvas, node);
      return {
        dryRun: false,
        canvasId: canvas.id,
        canvasRevision: canvas.revision,
        nodeId: node.id,
        matched,
        unmatched,
        timeline: nextTimeline,
      };
    },
  },
  {
    name: 'opentv_extract_entities',
    title: 'Extract Story Entities',
    description:
      'Extract recurring characters (with distinct voiceIds), scenes, and props from text or a script/director node, save into project.entities, and optionally create character turnaround sheet nodes.',
    inputShape: {
      projectId: z.string().min(1),
      canvasId: z.string().optional(),
      nodeId: z.string().optional(),
      text: z.string().optional(),
      createCharacterNodes: z.boolean().optional(),
      createMaterialPresets: z.boolean().optional(),
      model: z.string().optional(),
    },
    handler: async (args, deps) => {
      const projectId = String(args.projectId);
      let sourceText = typeof args.text === 'string' ? args.text.trim() : '';
      if (!sourceText && args.nodeId) {
        const canvas = await deps.projectStore.getCanvas(projectId, args.canvasId);
        const node = canvas.nodes.find((n) => n.id === String(args.nodeId));
        if (!node) {
          throw new Error(`Node not found: ${args.nodeId}`);
        }
        const shotsText = node.data.scriptShots?.length
          ? node.data.scriptShots
              .map((s) => `${s.title}: ${s.scene} (${s.dialogue ?? ''})`)
              .join('\n')
          : '';
        sourceText = [node.data.outputText, node.data.prompt, shotsText]
          .filter(Boolean)
          .join('\n\n')
          .trim();
      }
      const result = await extractProjectEntities(
        deps.projectStore,
        createWorkflowProviderAdapter(deps.providers),
        projectId,
        {
          expectedRevision: args.expectedRevision,
          signal: deps.signal,
          conversationKey: deps.conversationKey,
          locale: deps.locale, text: sourceText || undefined,
          canvasId: args.canvasId,
          createCharacterNodes: args.createCharacterNodes,
          createMaterialPresets: args.createMaterialPresets,
          model: args.model,
        },
      );
      if (result.canvas) deps.onCanvasCommit?.(result.canvas);
      rememberCurrent(deps, result.project.id, result.canvas?.id);
      return {
        entities: result.entities,
        canvasRevision: result.canvas?.revision,
        project: clientProject(result.project),
        canvasId: result.canvas?.id,
        createdNodes: result.createdNodes,
      };
    },
  },
  {
    name: 'opentv_list_templates',
    title: 'List Workflow Templates',
    description: `List built-in and custom saved WorkflowTemplates (${WORKFLOW_TEMPLATE_CATEGORIES.join(', ')}).`,
    readOnlyHint: true,
    inputShape: {
      category: templateCategory,
    },
    handler: (args, deps) => listWorkflowTemplates(args.category, deps.templateStore),
  },
  {
    name: 'opentv_instantiate_template',
    title: 'Instantiate Workflow Template',
    description:
      `Create a new ${BRAND.displayName} project (or a new canvas tab inside an existing projectId) from a WorkflowTemplate.`,
    inputShape: {
      templateId: z.string().min(1),
      projectId: z.string().optional(),
      name: z.string().optional(),
    },
    handler: async (args, deps) => {
      const tplStore = deps.templateStore ?? new TemplateStore();
      const templateId = String(args.templateId);
      if (args.projectId) {
        const res = await tplStore.instantiateCanvas(
          deps.projectStore,
          String(args.projectId),
          templateId,
          { name: args.name, locale: deps.locale, providers: deps.providers, agentSource: deps.turn?.binding },
        );
        rememberCurrent(deps, res.canvas.projectId, res.canvas.id);
        emitEvent({
          type: 'canvas:updated',
          projectId: res.canvas.projectId,
          canvasId: res.canvas.id,
          payload: { canvas: res.canvas },
        });
        return res;
      }
      const res = await createMcpProject(deps, () => tplStore.instantiateProject(
        deps.projectStore,
        templateId,
        { name: args.name, locale: deps.locale, providers: deps.providers },
      ));
      rememberCurrent(deps, res.project.id, res.canvas.id);
      emitEvent({
        type: 'project:updated',
        projectId: res.project.id,
        canvasId: res.canvas.id,
        payload: { project: res.project },
      });
      deps.tracker?.trackWorkCreated({
        workId: res.project.id,
        source: 'template',
        kind: res.project.kind,
        templateId: res.template.id,
        isOfficialTemplate: res.template.source !== 'custom',
        aspectRatio: res.project.aspectRatio,
        caller: deps.turn ? 'agent' : 'external_mcp',
        ctx: deps.trackingContext,
      });
      return res;
    },
  },
  {
    name: 'opentv_get_job',
    title: 'Get Workflow Job Status',
    description:
      'Read the live status, progress, cost, error, and output metadata of a WorkflowJob by jobId.',
    readOnlyHint: true,
    inputShape: {
      jobId: z.string().min(1),
    },
    handler: async (args, deps) => {
      const jobId = String(args.jobId);
      const found = deps.executor.getJob(jobId);
      const job = found && projectAccess(deps)(found.projectId) ? found : null;
      return {
        found: Boolean(job),
        jobId,
        job,
      };
    },
  },
  {
    name: 'opentv_list_jobs',
    title: 'List Workflow Jobs',
    description:
      'List recent and active WorkflowJobs across the workspace or for a specific projectId, optionally filtered by status.',
    readOnlyHint: true,
    inputShape: {
      projectId: z.string().optional(),
      status: z.enum(['queued', 'running', 'waiting', 'completed', 'error', 'cancelled']).optional(),
      limit: z.number().int().positive().max(200).optional(),
    },
    handler: async (args, deps) => {
      const allowed = projectAccess(deps);
      let jobs = deps.executor.listJobs(args.projectId ? String(args.projectId) : undefined)
        .filter(job => allowed(job.projectId));
      const guard = deps.turn;
      if (guard) jobs = jobs.filter(job => guard.canAccessJob(job));
      if (args.status) {
        jobs = jobs.filter((j) => j.status === args.status);
      }
      const totalCount = jobs.length;
      const limit = typeof args.limit === 'number' ? args.limit : 50;
      return {
        jobs: jobs.slice(0, limit),
        totalCount,
      };
    },
  },
  {
    name: 'opentv_cancel_job',
    title: 'Cancel Workflow Job',
    description:
      'Abort an in-flight WorkflowJob via AbortController and mark it cancelled.',
    inputShape: {
      jobId: z.string().min(1),
    },
    handler: async (args, deps) => {
      const jobId = String(args.jobId);
      const current = deps.executor.getJob(jobId);
      if (!current || !projectAccess(deps)(current.projectId)) return { ok: true, jobId, cancelled: false };
      const cancelled = deps.executor.cancelJob(jobId);
      const job = deps.executor.getJob(jobId);
      return {
        ok: true,
        jobId,
        cancelled,
        job,
      };
    },
  },
  {
    name: 'opentv_build_3d_sculta',
    title: 'Build 3D Scene/Prop with Sculta',
    description:
      'Compile a Sculta-Pipe 3D script (or built-in presetId) via external Sculta engine into a watertight .glb and zero-GPU studio preview PNG registered in project assets.',
    inputShape: {
      projectId: z.string().optional().describe('Target project ID (defaults to active MCP project).'),
      canvasId: z.string().optional(),
      name: z.string().optional().describe('Asset filename stem (e.g. "cyber-street-lamp").'),
      presetId: z
        .string()
        .optional()
        .describe(
          'Optional built-in preset ID (cyber-street-lamp, tang-pavilion-base, scifi-airlock-door, interior-stage-room, hero-prop-pedestal).',
        ),
      code: z.string().optional().describe('Sculta-Pipe source code. Required if presetId is omitted.'),
      unit: z.enum(['m', 'mm']).optional(),
      views: z.enum(['quad', 'front', 'back', 'right', 'left', 'top', 'iso']).optional(),
      strict: z.boolean().optional(),
      drawBlueprint: z.boolean().optional(),
    },
    handler: async (args, deps) => {
      const projectId = args.projectId || deps.state?.currentProjectId;
      if (!projectId) {
        throw new Error('projectId is required (or open/create a project first).');
      }
      const preset = args.presetId
        ? SCULTA_PRESETS.find((p) => p.id === args.presetId)
        : undefined;
      if (args.presetId && !preset) {
        throw new Error(
          `Unknown Sculta presetId "${args.presetId}". Available: ${SCULTA_PRESETS.map((p) => p.id).join(', ')}`,
        );
      }
      const code = (args.code || preset?.code || '').trim();
      if (!code) {
        throw new Error('Either "code" or "presetId" is required.');
      }
      const result = await buildTrackedScultaAsset(deps, projectId, {
        name: args.name || preset?.id || 'sculta-model',
        code,
        unit: args.unit ?? preset?.unit ?? 'm',
        views: args.views ?? 'quad',
        strict: args.strict ?? true,
        drawBlueprint: args.drawBlueprint ?? false,
        canvasId: args.canvasId ?? deps.state?.currentCanvasId,
      });
      return {
        glbAsset: result.glbAsset,
        previewAsset: result.previewAsset,
        blueprintAsset: result.blueprintAsset,
        durationMs: result.durationMs,
        lintSummary: result.lintSummary,
      };
    },
  },
  {
    name: 'opentv_render_3d_views',
    title: 'Render 3D GLB Studio Views',
    description:
      'Render a zero-GPU studio PNG camera view (quad, front, back, right, left, top, iso) from an existing project .glb asset for use as a video/image reference frame.',
    inputShape: {
      projectId: z.string().optional(),
      canvasId: z.string().optional(),
      glbRelativePath: z.string().describe('Project-relative path to the .glb asset (e.g. "assets/3d/scene.glb").'),
      views: z.enum(['quad', 'front', 'back', 'right', 'left', 'top', 'iso']).optional(),
      outputName: z.string().optional(),
    },
    handler: async (args, deps) => {
      const projectId = args.projectId || deps.state?.currentProjectId;
      if (!projectId) {
        throw new Error('projectId is required (or open/create a project first).');
      }
      const trace = new GenerationTrace(deps.tracker, {
        workId: projectId,
        nodeType: 'stage3d', scultaAction: 'render', chatId: deps.turn?.chatId, turnId: deps.turn?.turnId,
        caller: deps.turn ? 'agent' : 'external_mcp',
        runScope: 'single_node',
        ctx: deps.trackingContext,
      });
      try {
        const result = await renderScultaGlbView(deps.projectStore, projectId, {
          onPersist: () => trace.move('save'),
          signal: deps.signal,
          glbRelativePath: args.glbRelativePath,
          views: args.views ?? 'iso',
          outputName: args.outputName,
          canvasId: args.canvasId ?? deps.state?.currentCanvasId,
        });
        trace.finish({
          model: 'sculta-3d',
          modelProvider: 'sculta',
          outcome: 'success',
          estimatedCostUsd: 0,
        });
        return {
          previewAsset: result.previewAsset,
          durationMs: result.durationMs,
        };
      } catch (error) {
        trace.finish({
          model: 'sculta-3d',
          modelProvider: 'sculta',
          outcome: deps.signal?.aborted ? 'cancelled' : 'failure',
          error,
          estimatedCostUsd: 0,
        });
        throw error;
      }
    },
  },
  {
    name: 'opentv_open_preview',
    title: `Open ${BRAND.displayName} Studio Preview`,
    description:
      `Focus or open an ${BRAND.displayName} Studio project canvas or view for external coding agents without a built-in split panel (e.g. Codex, Claude Code, OpenCode). If an ${BRAND.displayName} browser tab is already connected via SSE, navigates it in place; otherwise launches the default OS browser (unless openBrowser=false or running inside DeepSeek Harness, where opentv_dsh_open_panel should be used instead). Returns studioUrl when an external link is available.`,
    inputShape: {
      projectId: z.string().optional().describe(`${BRAND.displayName} project ID to preview on the infinite canvas.`),
      canvasId: z.string().optional().describe('Optional canvas ID within the project.'),
      view: z
        .enum(['canvas', 'projects', 'assets', 'plugins', 'featured', 'settings', 'home'])
        .optional()
        .describe(`Target ${BRAND.displayName} view when projectId is omitted (defaults to "home").`),
      openBrowser: z
        .boolean()
        .optional()
        .describe(`When no active ${BRAND.displayName} browser tab is connected, open the default OS browser (default: true).`),
    },
    handler: async (args, deps) => {
      const projectId = args.projectId?.trim() || undefined;
      const canvasId = args.canvasId?.trim() || undefined;
      const view = args.view ?? (projectId ? 'canvas' : 'home');
      const studioUrl = await buildStudioPreviewUrl(deps, {
        projectId,
        canvasId,
        view,
      });

      const activeClients = eventBus.subscriberCount;
      emitEvent({
        type: 'studio:open',
        projectId,
        canvasId,
        payload: { view, studioUrl },
      });

      let desktopIpcSent = false;
      if (process.env.OPENTV_DESKTOP_APP === '1' && typeof process.send === 'function') {
        try {
          process.send({
            type: 'opentv:focus-studio',
            studioUrl,
            ...(projectId ? { projectId } : {}),
            ...(canvasId ? { canvasId } : {}),
            view,
            activeClients,
          });
          desktopIpcSent = true;
        } catch {
          // Ignore IPC disconnect when sidecar is shutting down.
        }
      }

      const isDshHost = deps.dshPanel || process.env.OPENTV_HOST === 'dsh';
      const isHeadlessTest = Boolean(process.env.CI || process.env.NODE_TEST_CONTEXT);
      const shouldOpenOsBrowser =
        activeClients === 0 && !desktopIpcSent && args.openBrowser !== false && !isDshHost && !isHeadlessTest;

      let mode: 'in-place-sse' | 'desktop-focus' | 'os-browser' | 'url-only' = 'url-only';
      if (desktopIpcSent) {
        mode = 'desktop-focus';
      } else if (activeClients > 0) {
        mode = 'in-place-sse';
      } else if (shouldOpenOsBrowser && studioUrl && openExternalBrowserDetached(studioUrl)) {
        mode = 'os-browser';
      }

      return {
        ok: true,
        studioUrl,
        view,
        ...(projectId ? { projectId } : {}),
        ...(canvasId ? { canvasId } : {}),
        mode,
        activeClients,
        ...(isDshHost
          ? { hint: 'Running inside DeepSeek Harness: call opentv_dsh_open_panel to show the embedded right split panel.' }
          : {}),
      };
    },
  },
  {
    name: 'opentv_local_h3_status',
    title: 'Check or Start Local MiniMax H3 & Sculta Readiness',
    description:
      'Inspect local GPU/Apple Silicon hardware readiness, live MiniMax H3 background download/startup progress (running state, verified download progress and log tail), running endpoints, and Sculta 3D engine availability. Pass action="cancel" to stop setup or action="start" (with optional mirror="cn") to trigger resumable background setup/weight download.',
    inputShape: {
      refresh: z.boolean().optional(),
      action: z
        .enum(['status', 'start', 'cancel'])
        .optional()
        .describe('Default "status" (read-only). Pass "start" to launch resumable background MiniMax H3 setup/weight download.'),
      mirror: z
        .enum(['default', 'cn'])
        .optional()
        .describe('Mirror to use when action="start". "cn" prefers hf-mirror.com with Hugging Face fallback for FL2VA.'),
      engine: z
        .enum(['auto', 'freevideo', 'comfyui', 'h3c', 'h3-ncnn'])
        .optional()
        .describe('Local H3 engine override when action="start" (defaults to "auto").'),
    },
    handler: async (args, deps) => {
      const action = args.action;
      const cancelled = action === 'cancel' ? cancelLocalH3() : undefined;
      let startedResult: Awaited<ReturnType<typeof startLocalH3>> | undefined;
      if (action === 'start') {
        startedResult = startLocalH3(deps.providers, {
          mirror: args.mirror === 'cn' ? 'cn' : 'default',
          engine:
            args.engine === 'freevideo' || args.engine === 'comfyui' || args.engine === 'h3c' || args.engine === 'h3-ncnn'
              ? args.engine
              : 'auto',
        });
      }
      const [localH3, launch, sculta] = await Promise.all([
        runLocalH3Doctor(REPO_ROOT, { refresh: Boolean(args.refresh || action === 'start') }),
        getLocalH3LaunchStatus(),
        getScultaStatus(),
      ]);
      return {
        ...(cancelled !== undefined ? { cancelled } : {}),
        ...(startedResult ? { startResult: startedResult } : {}),
        localH3,
        launch,
        sculta,
      };
    },
  },
  {
    name: 'opentv_stage_update',
    title: 'Direct 3D Stage Node (Camera / Actors / Sculta Scene)',
    description:
      'Live-update a stage3d canvas node: switch or rebuild its Sculta 3D scene, place/move actor blocking pawns, and add or focus saved camera pins so the live 3D viewport on canvas glides immediately via SSE.',
    inputShape: {
      projectId: z.string().optional(),
      canvasId: z.string().optional(),
      nodeId: z.string().optional().describe('Existing stage3d node ID; if omitted, creates a new stage3d node on the canvas.'),
      label: z.string().optional(),
      glbRelativePath: z.string().optional(),
      presetId: z.string().optional(),
      lightingPreset: z.enum(['studio', 'cyber', 'golden']).optional(),
      activeCameraId: z.string().optional(),
      cameras: z
        .array(
          z.object({
            id: z.string(),
            label: z.string(),
            position: STAGE_VECTOR.describe('Three.js Y-up coordinates [x, height_y >= 0.4, depth_z]. Never use Z-up negative Y.'),
            target: STAGE_VECTOR.describe('Three.js Y-up look-at target [x, height_y, depth_z].'),
            fov: z.number().optional(),
          }),
        )
        .optional(),
      actors: z
        .array(
          z.object({
            id: z.string(),
            label: z.string(),
            color: z.string(),
            position: STAGE_VECTOR.describe('Three.js Y-up floor position [x, 0, depth_z].'),
            rotationY: z.number().optional(),
            height: z.number().optional(),
          }),
        )
        .optional(),
    },
    handler: async (args, deps) => {
      const projectId = args.projectId || deps.state?.currentProjectId;
      if (!projectId) {
        throw new Error('projectId is required (or open/create a project first).');
      }
      const canvasId = args.canvasId ?? deps.state?.currentCanvasId;
      const canvas = await deps.projectStore.getCanvas(projectId, canvasId);

      let glbRelativePath = args.glbRelativePath as string | undefined;
      if (!glbRelativePath && args.presetId) {
        const preset = SCULTA_PRESETS.find((p) => p.id === args.presetId);
        if (preset) {
          const built = await buildTrackedScultaAsset(deps, projectId, {
            name: preset.id,
            code: preset.code,
            unit: preset.unit ?? 'm',
            views: 'quad',
            canvasId: canvas.id,
          });
          glbRelativePath = built.glbAsset.relativePath;
        }
      }

      const { stage, nodes } = await deps.projectStore.creationNames(deps.locale);
      const defaultStage = {
        lightingPreset: 'studio' as const,
        showGrid: true,
        activeCameraId: 'cam-1',
        startCameraId: 'cam-1',
        endCameraId: 'cam-2',
        cameras: [
          { id: 'cam-1', label: 'Cam 1 ' + stage.wide, position: [3.8, 2.4, 4.2] as [number, number, number], target: [0, 1.0, 0] as [number, number, number], fov: 45 },
          { id: 'cam-2', label: 'Cam 2 ' + stage.shoulder, position: [-1.8, 1.65, 2.2] as [number, number, number], target: [0.6, 1.25, -0.3] as [number, number, number], fov: 40 },
          { id: 'cam-3', label: 'Cam 3 ' + stage.low, position: [1.6, 0.55, 2.6] as [number, number, number], target: [0, 1.6, 0] as [number, number, number], fov: 42 },
          { id: 'cam-4', label: 'Cam 4 ' + stage.high, position: [0.2, 5.2, 1.8] as [number, number, number], target: [0, 0.5, 0] as [number, number, number], fov: 48 },
        ],
        actors: [
          { id: 'actor-a', label: stage.lead, color: '#22d3ee', position: [-0.8, 0, 0.3] as [number, number, number], rotationY: 0.4, height: 1.72 },
          { id: 'actor-b', label: stage.actor, color: '#fb7185', position: [0.8, 0, -0.3] as [number, number, number], rotationY: -2.6, height: 1.70 },
        ],
      };

      let targetNode = args.nodeId
        ? canvas.nodes.find((n) => n.id === args.nodeId)
        : canvas.nodes.find((n) => n.type === 'stage3d');

      const prevStage = targetNode?.data.stage3d ?? defaultStage;
      // Guardrail: Sculta-Pipe uses Z-up (Blender convention: negative Y = front, positive Z = height),
      // while Three.js Stage3D uses Y-up (Y = height, Z = front). If an agent accidentally passes Z-up
      // camera/actor coordinates (position[1] < -0.2), auto-convert [x, y, z] -> [x, z, -y] so cameras
      // never end up underground looking up at the floor grid.
      const normalizedCameras = Array.isArray(args.cameras)
        ? (args.cameras as Array<{
            id: string;
            label: string;
            position: [number, number, number];
            target: [number, number, number];
            fov?: number;
          }>).map((cam) => {
            const [px, py, pz] = cam.position;
            const [tx, ty, tz] = cam.target;
            const looksZUp = py < -0.2 && pz >= 0;
            const normPos: [number, number, number] = looksZUp
              ? [px, Math.max(0.45, pz), -py]
              : [px, Math.max(0.45, py), pz];
            const normTarget: [number, number, number] = looksZUp
              ? [tx, Math.max(0, tz), -ty]
              : [tx, Math.max(0, ty), tz];
            return { ...cam, position: normPos, target: normTarget };
          })
        : undefined;
      const normalizedActors = Array.isArray(args.actors)
        ? (args.actors as Array<{
            id: string;
            label: string;
            color: string;
            position: [number, number, number];
            rotationY?: number;
            height?: number;
          }>).map((actor) => {
            const [ax, ay, az] = actor.position;
            const looksZUp = Math.abs(ay) > 0.05 && Math.abs(az) <= 0.05;
            const normPos: [number, number, number] = looksZUp ? [ax, 0, -ay] : [ax, Math.max(0, ay), az];
            return { ...actor, position: normPos };
          })
        : undefined;
      // Keep startCameraId / endCameraId / activeCameraId synchronized with replaced camera IDs
      const resolvedCameraIds = (normalizedCameras ?? prevStage.cameras ?? []).map((c: { id: string }) => c.id);
      const validCamId = (cid: string | undefined, fallbackIdx: number) =>
        cid && resolvedCameraIds.includes(cid) ? cid : resolvedCameraIds[fallbackIdx] ?? resolvedCameraIds[0];
      const nextStage = {
        ...prevStage,
        ...(glbRelativePath !== undefined ? { glbRelativePath } : {}),
        ...(args.presetId !== undefined ? { presetId: args.presetId } : {}),
        ...(args.lightingPreset !== undefined ? { lightingPreset: args.lightingPreset } : {}),
        ...(normalizedCameras !== undefined ? { cameras: normalizedCameras } : {}),
        ...(normalizedActors !== undefined ? { actors: normalizedActors } : {}),
        activeCameraId: validCamId(args.activeCameraId ?? prevStage.activeCameraId, 0),
        startCameraId: validCamId(prevStage.startCameraId, 0),
        endCameraId: validCamId(prevStage.endCameraId, Math.min(1, Math.max(0, resolvedCameraIds.length - 1))),
      };

      if (!targetNode) {
        deps.signal?.throwIfAborted();
        const added = await deps.projectStore.addNode(projectId, canvas.id, {
          type: 'stage3d',
          position: { x: 140, y: 120 },
          data: {
            label: args.label || nodes.stage3d,
            status: 'completed',
            stage3d: nextStage,
          },
        }, { expectedRevision: args.expectedRevision });
        emitEvent({
          type: 'canvas:updated',
          projectId,
          canvasId: added.canvas.id,
          payload: { canvas: added.canvas },
        });
        deps.onCanvasCommit?.(added.canvas);
        return { canvasRevision: added.canvas.revision, node: added.node, stage3d: nextStage, created: true };
      }

      deps.signal?.throwIfAborted();
      const updated = await deps.projectStore.updateNode(projectId, canvas.id, targetNode.id, {
        data: {
          ...(args.label ? { label: args.label } : {}),
          status: 'completed',
          stage3d: nextStage,
        },
      }, { expectedRevision: args.expectedRevision });
      emitEvent({
        type: 'canvas:updated',
        projectId,
        canvasId: updated.canvas.id,
        payload: { canvas: updated.canvas },
      });
      deps.onCanvasCommit?.(updated.canvas);
      return { canvasRevision: updated.canvas.revision, node: updated.node, stage3d: nextStage, created: false };
    },
  },
  ...createAdaptMcpTools({ validateExternalMediaPath, videoExtensions: VIDEO_EXTENSIONS }),
  ...createInteractiveMcpTools(), ...createValidateCanvasMcpTools(workflowAccess),
];

const TOOL_CATEGORY_BY_NAME: Record<string, McpToolCategory> = {
  opentv_doctor: 'project',
  opentv_account_login: 'project',
  opentv_account_status: 'project',
  opentv_list_projects: 'project',
  opentv_create_project: 'project',
  opentv_open_project: 'project',
  opentv_list_canvases: 'project',
  opentv_create_canvas: 'project',
  opentv_open_preview: 'project',
  opentv_adapt_analyze: 'asset',
  opentv_adapt_list_sources: 'project',
  opentv_adapt_get_source: 'project',
  opentv_adapt_draft_script: 'canvas',
  opentv_adapt_build_workflow: 'project',
  opentv_get_canvas: 'canvas',
  opentv_get_node: 'canvas',
  opentv_add_node: 'canvas',
  opentv_update_node: 'canvas',
  opentv_delete_node: 'canvas',
  opentv_connect_nodes: 'canvas',
  opentv_disconnect_nodes: 'canvas',
  opentv_batch_build_workflow: 'canvas',
  opentv_stage_update: 'canvas',
  opentv_list_assets: 'asset',
  opentv_extract_video_frame: 'asset',
  opentv_import_asset: 'asset',
  opentv_extract_entities: 'asset',
  opentv_analyze_reference: 'asset',
  opentv_inspect_media: 'asset',
  opentv_build_3d_sculta: 'asset',
  opentv_render_3d_views: 'asset',
  opentv_run_node: 'execution',
  opentv_run_workflow: 'execution',
  opentv_get_job: 'execution',
  opentv_list_jobs: 'execution',
  opentv_cancel_job: 'execution',
  opentv_list_models: 'execution',
  opentv_local_h3_status: 'execution',
  opentv_stitch_video: 'export',
  opentv_editor_get_timeline: 'canvas',
  opentv_editor_update_timeline: 'canvas',
  opentv_editor_rollback: 'canvas',
  opentv_editor_analyze_audio: 'asset',
  opentv_editor_detect_lips: 'asset',
  opentv_editor_transcribe_words: 'asset',
  opentv_editor_generate_ambience: 'asset',
  opentv_editor_qa_check: 'asset',
  opentv_editor_auto_match: 'asset',
  opentv_editor_auto_edit: 'canvas',
  opentv_editor_detect_beats: 'asset',
  opentv_editor_auto_reframe: 'canvas',
  opentv_canvas_set_continuity_lock: 'canvas',
  opentv_check_frame_consistency: 'asset',
  opentv_preset_save: 'export',
  opentv_preset_list: 'export',
  opentv_preset_apply: 'export',
  opentv_preset_delete: 'export',
  opentv_plan_shots: 'canvas',
  opentv_chain_video_shots: 'canvas',
  opentv_editor_export_preset: 'canvas',
  opentv_editor_apply_preset: 'canvas',
  opentv_export_project: 'export',
  opentv_list_templates: 'export',
  opentv_instantiate_template: 'export',
  ...INTERACTIVE_MCP_TOOL_CATEGORIES, ...VALIDATE_CANVAS_MCP_TOOL_CATEGORIES,
};

export interface McpToolCatalogEntry {
  name: string;
  title: string;
  description: string;
  category: McpToolCategory;
  readOnly: boolean;
  destructive: boolean;
  params: string[];
}

export interface McpResourceCatalogEntry {
  uri: string;
  name: string;
  title: string;
  description: string;
  mimeType: string;
}

export function listMcpToolCatalog(): McpToolCatalogEntry[] {
  return OPENTV_MCP_TOOLS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    category: TOOL_CATEGORY_BY_NAME[tool.name] ?? 'canvas',
    readOnly: Boolean(tool.readOnlyHint),
    destructive: Boolean(tool.destructiveHint),
    params: Object.keys(tool.inputShape),
  }));
}

export function listMcpResourceCatalog(): McpResourceCatalogEntry[] {
  return OPENTV_MCP_RESOURCES.map((res) => ({
    uri: res.uri,
    name: res.name,
    title: res.title,
    description: res.description,
    mimeType: res.mimeType,
  }));
}

export async function listMcpResourceCatalogAsync(
  skillStore: SkillStore = getSkillStore(),
): Promise<McpResourceCatalogEntry[]> {
  const dynamicSkills: McpResourceCatalogEntry[] = [];
  const catalogUris = new Set<string>();
  try {
    const { skills: allSkills } = await skillStore.listCatalog();
    for (const skill of allSkills) {
      // Keep legacy conflicts visible in Studio without letting them mask the bundled MCP guide.
      if (isBundledOnlySkillKey(skill.resourceSlug) || isBundledOnlySkillKey(skill.id)) continue;
      catalogUris.add(skill.resourceUri);
      if (!skill.enabled) continue;
      dynamicSkills.push({
        uri: skill.resourceUri,
        name: skill.id,
        title: `${skill.titleEn} (${skill.titleZh})`,
        description: `${skill.summaryEn} [${skill.executionBoundary}]`,
        mimeType: 'text/markdown',
      });
    }
  } catch {
    // Fall back to static skill definitions below when catalog cannot be read.
  }
  for (const res of OPENTV_MCP_RESOURCES) {
    if (catalogUris.has(res.uri)) continue;
    dynamicSkills.push({
      uri: res.uri,
      name: res.name,
      title: res.title,
      description: res.description,
      mimeType: res.mimeType,
    });
  }
  return dynamicSkills;
}

export async function readMcpResourceByUri(
  uri: string,
  deps: McpDeps,
): Promise<{ uri: string; mimeType: string; text: string } | null> {
  const slug = uri.startsWith('opentv://skills/') ? uri.slice('opentv://skills/'.length).trim() : '';
  if (slug && !isBundledOnlySkillKey(slug)) {
    const store = deps.skillStore ?? getSkillStore();
    const { skills: allSkills } = await store.listCatalog();
    const matched = allSkills.find((s) => s.resourceSlug === slug || s.id === slug);
    if (matched) {
      if (!matched.enabled) return null;
      const bytes = await store.readActiveGuide(matched);
      return { uri: matched.resourceUri, mimeType: 'text/markdown', text: bytes.toString('utf8') };
    }
  }
  const staticResource = OPENTV_MCP_RESOURCE_MAP.get(uri);
  if (!staticResource) return null;
  return {
    uri: staticResource.uri,
    mimeType: staticResource.mimeType,
    text: await staticResource.read(deps),
  };
}

export const OPENTV_MCP_TOOL_MAP = new Map<string, McpToolDefinition>(
  OPENTV_MCP_TOOLS.map((tool) => [tool.name, tool]),
);

export const OPENTV_MCP_RESOURCE_MAP = new Map<string, McpResourceDefinition>(
  OPENTV_MCP_RESOURCES.map((res) => [res.uri, res]),
);

const readTurnResult: McpToolDefinition = {
  name: 'opentv_read_tool_result',
  title: 'Read a partial result',
  description: 'Read a page by callId and offset from readMore. Does not repeat the original tool.',
  inputShape: { callId: z.string().min(1), offset: z.number().int().nonnegative().optional() },
  readOnlyHint: true,
  handler: async (args, deps) => {
    if (!deps.turn) throw new Error('No active Studio turn.');
    const page = deps.turn.progress.readPage(args);
    if (page.error) throw new Error(String(page.error));
    return page;
  },
};

export function listMcpToolSchemas(scoped = false): Array<{
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}> {
  const tools = scoped ? [...OPENTV_MCP_TOOLS, readTurnResult] : OPENTV_MCP_TOOLS;
  return tools.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: toJsonSchemaCompat(z.object(tool.inputShape)),
    annotations: {
      ...(tool.readOnlyHint !== undefined ? { readOnlyHint: tool.readOnlyHint } : {}),
      ...(tool.destructiveHint !== undefined
        ? { destructiveHint: tool.destructiveHint }
        : {}),
    },
  }));
}

export async function callOpenTvMcpTool(
  name: string,
  rawArgs: unknown,
  deps: McpDeps,
): Promise<McpToolResultPayload> {
  const invoke = () => withProjectAccess(deps, () => invokeMcpTool(name, rawArgs, deps));
  try {
    return await invoke();
  } catch (error) {
    if (!(error instanceof LibraryError)) throw error;
    return toolFailure(error, error.message, { code: error.code });
  }
}

async function invokeMcpTool(name: string, rawArgs: unknown, deps: McpDeps): Promise<McpToolResultPayload> {
  const startedAt = Date.now();
  const transport = deps.transport ?? 'stdio';
  const tool = deps.turn && name === readTurnResult.name ? readTurnResult : OPENTV_MCP_TOOL_MAP.get(name);
  let workId = deps.turn?.binding.projectId ?? deps.projectScope?.id;
  const mutation = !deps.turn && !deps.skipToolCallTracking && (name === 'opentv_run_node' || name === 'opentv_import_asset');
  let attempts: 0 | 1 = 0;
  let keyed = false;
  const report = (outcome: 'success' | 'failure', error?: unknown, action: McpRetryAction = 'none') => {
    if (deps.skipToolCallTracking) return;
    deps.tracker?.trackToolCallFinished({
      ...(mutation ? { mutation: { attempts, keyed, action } } : {}),
      toolName: tool?.name ?? 'unknown', transport, clientApp: deps.clientApp,
      workId, chatId: deps.turn?.chatId, turnId: deps.turn?.turnId,
      durationMs: Date.now() - startedAt, outcome, error, ctx: deps.trackingContext,
    });
  };
  if (!tool) {
    deps.onFailure?.('Invalid tool');
    report('failure', 'Unknown MCP tool');
    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown MCP tool: ${name}` }],
    };
  }
  try {
    const schema = z.object(tool.inputShape);
    const parsed = schema.parse(
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {},
    );
    keyed = typeof parsed.idempotencyKey === 'string' && !!parsed.idempotencyKey.trim();
    deps.signal?.throwIfAborted();
    // Restricted clients cannot select server filesystem paths for reads or writes.
    if (hasProjectRestrictions(deps)) {
      if (parsed.sourcePath || parsed.filePath) throw new Error('Use a project asset instead of a local file path.');
      if (parsed.outputPath) throw new Error('Omit outputPath to export to the managed project location.');
    }
    const { turn } = deps;
    // Outside Studio, the last active tab is not a turn binding. A single canvas is unambiguous.
    const projectId = parsed.projectId || deps.state?.currentProjectId;
    // Only these tools use the selected project when no ID is supplied.
    const usesCurrent = name === 'opentv_build_3d_sculta' || name === 'opentv_render_3d_views' || name === 'opentv_stage_update';
    const target = usesCurrent ? projectId : parsed.projectId;
    if (tool.inputShape.projectId && !parsed.rootDir && typeof target === 'string') workId ??= target;
    if (!turn && canvasWrites.has(name.slice('opentv_'.length)) && !parsed.canvasId && projectId) {
      const project = await deps.projectStore.getProject(String(projectId));
      if (project.canvases.length !== 1) throw new Error('Specify canvasId before changing a project with multiple canvases.');
      parsed.canvasId = project.canvases[0].id;
    }
    const run = (onCanvasCommit?: McpDeps['onCanvasCommit']) => {
      if (mutation) deps.signal?.throwIfAborted();
      attempts = 1;
      return tool.handler(turn ? {
        ...parsed, projectId: turn.binding.projectId, canvasId: turn.binding.canvasId,
        expectedRevision: turn.binding.revision,
      } : parsed, onCanvasCommit ? { ...deps, onCanvasCommit } : deps);
    };
    const output = turn
      ? await turn.invoke(deps.projectStore, name.slice('opentv_'.length), parsed, run, id => deps.executor.getJob(id))
      : await run();
    const result = turn && tool !== readTurnResult ? turn.progress.onToolResult(name, output, randomUUID()) : output;
    const project = output.project as { id?: string } | undefined;
    workId ??= project?.id;
    const sanitize = !turn && !deps.skipToolCallTracking;
    const text = JSON.stringify(result, sanitize ? publicSnapshot : undefined, 2);
    report('success');
    return { content: [{ type: 'text', text }], structuredContent: sanitize ? JSON.parse(text) : result };
  } catch (error) {
    // A failed response cannot prove a write or paid submission did not occur.
    const retryAction: McpRetryAction = deps.signal?.aborted || deps.turn?.stopped || error instanceof CancelledNodeRun ? 'cancelled'
      : error instanceof CanvasRevisionConflictError ? (error.turnLocked ? 'none' : 'refresh_canvas')
      : error instanceof z.ZodError || rejectedInputImage(error) ? 'fix_input'
      : (error instanceof MediaNodeBusyError && !error.needsChoice) || (attempts === 0 && error instanceof Error && 'code' in error && error.code === 'EBUSY') ? 'retry_later'
      : 'check_state';
    const retry = mutation ? { retryable: retryAction === 'retry_later', ...(retryAction === 'none' ? {} : { retryAction }) } : {};
    const message = needsLogin(error) && retryAction !== 'cancelled' ? accountHint(deps)
      : mutation ? mutationMessage(error, retryAction, name === 'opentv_import_asset')
      : diagnosticMessage(error, Boolean(deps.turn)) +
        (error instanceof MissingProviderCredentialsError ? ' ' + accountHint(deps) : '');
    if (!(error instanceof MediaNodeBusyError)) deps.onFailure?.(error);
    deps.turn?.progress.recordToolFailure(name, message);
    report('failure', mutation && retryAction === 'cancelled' ? new Error('Cancelled') : error, retryAction);
    return toolFailure(error, message, retry);
  }
}

export function createOpenTvMcpServer(deps: McpDeps, beforeTool?: () => Promise<void>): McpServer {
  deps.state ??= {};
  const server = new McpServer(
    mcpServerInfo(),
    {
      capabilities: {
        tools: {},
        resources: {},
      },
      instructions: OPENTV_MCP_INSTRUCTIONS,
    },
  );

  for (const tool of OPENTV_MCP_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputShape,
        annotations: {
          ...(tool.readOnlyHint !== undefined ? { readOnlyHint: tool.readOnlyHint } : {}),
          ...(tool.destructiveHint !== undefined
            ? { destructiveHint: tool.destructiveHint }
            : {}),
        },
      },
      async (args, extra) => {
        await beforeTool?.();
        const res = await callOpenTvMcpTool(tool.name, args, {
          ...deps,
          ...(!deps.turn && (tool.name === 'opentv_run_node' || tool.name === 'opentv_import_asset')
            ? { signal: deps.signal ? AbortSignal.any([deps.signal, extra.signal]) : extra.signal } : {}),
          clientApp: mcpClientApp(server.server.getClientVersion()?.name),
        });
        return res;
      },
    );
  }

  const skillStore = deps.skillStore ?? getSkillStore();
  server.registerResource(
    'opentv-skills',
    new ResourceTemplate('opentv://skills/{slug}', {
      list: async () => {
        const all = await listMcpResourceCatalogAsync(skillStore);
        return {
          resources: all
            .filter((r) => r.uri.startsWith('opentv://skills/'))
            .map((r) => ({
              uri: r.uri,
              name: r.name,
              title: r.title,
              description: r.description,
              mimeType: r.mimeType,
            })),
        };
      },
    }),
    {
      title: `${BRAND.displayName} Skill Playbooks`,
      description: `Dynamic ${BRAND.displayName} skill playbooks (SKILL.md) enabled in the Skill Marketplace.`,
      mimeType: 'text/markdown',
    },
    async (uri) => {
      const resolved = await readMcpResourceByUri(uri.toString(), { ...deps, skillStore });
      if (!resolved) {
        throw new Error(`Resource not found or disabled: ${uri.toString()}`);
      }
      return {
        contents: [
          {
            uri: resolved.uri,
            mimeType: resolved.mimeType,
            text: resolved.text,
          },
        ],
      };
    },
  );

  for (const res of OPENTV_MCP_RESOURCES) {
    if (res.uri.startsWith('opentv://skills/')) continue;
    server.registerResource(
      res.name,
      res.uri,
      {
        title: res.title,
        description: res.description,
        mimeType: res.mimeType,
      },
      async () => ({
        contents: [
          {
            uri: res.uri,
            mimeType: res.mimeType,
            text: await res.read(deps),
          },
        ],
      }),
    );
  }

  return server;
}
