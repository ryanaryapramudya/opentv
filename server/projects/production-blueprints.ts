import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveOpenTvConfigPath } from '../config-path.ts';
import type {
  CanvasModelPolicy,
  CanvasPipelineRules,
  ConsistencyLock,
  EditorDuckOptions,
  SubtitleStyleKind,
} from '../../shared/types.ts';

export interface ProductionBlueprintEditorRecipe {
  aspectRatio?: '16:9' | '9:16' | '1:1' | '4:3';
  fps?: number;
  resolution?: '720p' | '1080p';
  keepClipAudio?: boolean;
  burnSubtitles?: boolean;
  duckBgm?: boolean;
  duckOptions?: EditorDuckOptions;
  loudnorm?: boolean;
  autoColorMatch?: boolean;
  grainStrength?: number;
  audioCrossfadeSec?: number;
  subtitleLanguage?: string;
  subtitleSafeZone?: 'default' | 'reels';
  defaultSubtitleStyle?: SubtitleStyleKind;
  clipRules?: Array<Record<string, unknown>>;
}

export interface ProductionBlueprint {
  version: 1;
  slug: string;
  name: string;
  description?: string;
  updatedAt: string;
  modelPolicy?: CanvasModelPolicy;
  consistencyLock?: ConsistencyLock;
  pipelineRules?: CanvasPipelineRules;
  editorRecipe?: ProductionBlueprintEditorRecipe;
}

export function sanitizeBlueprintSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!cleaned) throw new Error('Blueprint slug/name must contain alphanumeric characters.');
  return cleaned;
}

function blueprintsDir(): string {
  return path.join(path.dirname(resolveOpenTvConfigPath()), 'production-blueprints');
}

function blueprintPath(slug: string): string {
  return path.join(blueprintsDir(), `${sanitizeBlueprintSlug(slug)}.json`);
}

export async function saveProductionBlueprint(
  input: Omit<ProductionBlueprint, 'version' | 'slug' | 'updatedAt'> & { slug?: string },
): Promise<ProductionBlueprint> {
  const slug = sanitizeBlueprintSlug(input.slug || input.name);
  const dir = blueprintsDir();
  await mkdir(dir, { recursive: true });
  const record: ProductionBlueprint = {
    version: 1,
    slug,
    name: input.name.trim() || slug,
    ...(input.description?.trim() ? { description: input.description.trim() } : {}),
    updatedAt: new Date().toISOString(),
    ...(input.modelPolicy ? { modelPolicy: input.modelPolicy } : {}),
    ...(input.consistencyLock ? { consistencyLock: input.consistencyLock } : {}),
    ...(input.pipelineRules ? { pipelineRules: input.pipelineRules } : {}),
    ...(input.editorRecipe ? { editorRecipe: input.editorRecipe } : {}),
  };
  await writeFile(blueprintPath(slug), JSON.stringify(record, null, 2), 'utf8');
  return record;
}

export async function listProductionBlueprints(): Promise<ProductionBlueprint[]> {
  const dir = blueprintsDir();
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir);
  const out: ProductionBlueprint[] = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(await readFile(path.join(dir, name), 'utf8')) as ProductionBlueprint;
      if (raw && raw.slug) out.push(raw);
    } catch {
      // fail-open: skip malformed blueprint files
    }
  }
  return out.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}

export async function getProductionBlueprint(slug: string): Promise<ProductionBlueprint | null> {
  const file = blueprintPath(slug);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(await readFile(file, 'utf8')) as ProductionBlueprint;
  } catch {
    // fail-open: corrupt blueprint treated as missing
    return null;
  }
}

export async function deleteProductionBlueprint(slug: string): Promise<boolean> {
  const file = blueprintPath(slug);
  if (!existsSync(file)) return false;
  await rm(file, { force: true });
  return true;
}
