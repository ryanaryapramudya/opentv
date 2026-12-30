import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { EditorTimelineState } from '../../shared/types.ts';

export interface EditorTimelineSnapshot {
  savedAt: string;
  reason: string;
  timeline: EditorTimelineState;
}

const MAX_SNAPSHOTS = 10;

function historyFilePath(projectRootDir: string, nodeId: string): string {
  const safeId = nodeId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(projectRootDir, '.opentv', 'editor-history', `${safeId}.json`);
}

export async function readEditorTimelineSnapshots(
  projectRootDir: string,
  nodeId: string,
): Promise<EditorTimelineSnapshot[]> {
  const file = historyFilePath(projectRootDir, nodeId);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return Array.isArray(parsed) ? (parsed as EditorTimelineSnapshot[]) : [];
  } catch {
    // fail-open: corrupt snapshot file is treated as empty history
    return [];
  }
}

export async function saveEditorTimelineSnapshot(
  projectRootDir: string,
  nodeId: string,
  timeline: EditorTimelineState,
  reason: string,
): Promise<void> {
  const file = historyFilePath(projectRootDir, nodeId);
  await mkdir(path.dirname(file), { recursive: true });
  const existing = await readEditorTimelineSnapshots(projectRootDir, nodeId);
  const next: EditorTimelineSnapshot[] = [
    { savedAt: new Date().toISOString(), reason, timeline },
    ...existing,
  ].slice(0, MAX_SNAPSHOTS);
  await writeFile(file, JSON.stringify(next, null, 2), 'utf8');
}
