// VS Code integration — captures the folders/workspaces VS Code has open (from
// its persisted window state) and reopens exactly those on restore. Each open
// folder is an individually toggleable item.
import {
  cleanList,
  defineIntegration,
  known,
  notRunning,
  planByKey,
  restoreByKey,
  type BuildContext,
  type CaptureContext,
  type CaptureItem,
  type RestoreContext,
} from '@lockethq/snapback-sdk';
import { collapseHome, expandHome, foregroundApps, openApp } from '@lockethq/snapback-sdk/macos';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

const APP = 'Visual Studio Code';

/** Captured state: the open folder paths, plus whether VS Code was running at
 *  all (so a window with no readable folder still reopens the app). */
interface State {
  folders: string[];
  running: boolean;
}

const STORAGE_PATHS = (): string[] => {
  const home = homedir();
  return [
    join(home, 'Library/Application Support/Code/storage.json'),
    join(home, 'Library/Application Support/Code/User/globalStorage/storage.json'),
    join(home, '.config/Code/storage.json'),
  ];
};

const uriToPath = (uri: string): string => {
  try {
    return decodeURIComponent(uri.replace(/^file:\/\//, ''));
  } catch {
    return uri;
  }
};

/** The folder/workspace paths VS Code currently has open, read from the first
 *  readable `storage.json`. Empty when none is readable. */
function readOpenFolders(): string[] {
  for (const path of STORAGE_PATHS()) {
    try {
      const windowsState = JSON.parse(readFileSync(path, 'utf8'))?.windowsState;
      if (!windowsState) continue;
      const windows = [...(windowsState.openedWindows ?? []), windowsState.lastActiveWindow].filter(Boolean);
      const folders = windows
        .map((w: { folder?: string; workspace?: { configPath?: string } }) => w.folder || w.workspace?.configPath)
        .filter((u): u is string => typeof u === 'string')
        .map(uriToPath);
      const unique = [...new Set(folders)];
      if (unique.length) return unique;
    } catch {
      // unreadable or malformed — try the next candidate path
    }
  }
  return [];
}

function isRunning(running: string[] | undefined): boolean {
  const names = running ?? [];
  return names.includes('Code') || names.includes(APP);
}

const folderItem = (path: string): CaptureItem => ({ id: path, label: basename(path) || path, sub: collapseHome(path) });

/** Identifies the relaunch-only item used when VS Code is open but its folder
 *  list can't be read. */
const RELAUNCH_ID = 'vscode';
const relaunchItem: CaptureItem = { id: RELAUNCH_ID, label: 'VS Code', sub: 'reopens on restore' };

export default defineIntegration<State>({
  emptyState: { folders: [], running: false },
  migrations: { 2: (v2: { running?: boolean }) => ({ folders: [], running: !!v2?.running }) },
  manifest: {
    id: 'sh.snapback.vscode',
    name: 'VS Code',
    version: '1.0.0',
    schemaVersion: 3,
    by: 'Snapback Labs',
    category: 'Editors',
    description: 'Reopens the exact folders you had open in VS Code.',
    platforms: ['darwin'],
    permissions: ['fs:read:vscode-state', 'process:spawn:code'],
    restorePriority: 1,
    appKey: 'code',
    tint: 'violet',
    detectsApps: ['Code', APP],
    layout: [{ x: 64, y: 6, w: 33, h: 52, tint: 'violet' }],
    builder: {
      blurb: 'Folders to reopen in VS Code.',
      itemNoun: 'folder',
      fields: [
        {
          kind: 'list', key: 'folders', label: 'Project folders', path: true,
          placeholder: '~/work/api',
          help: 'Absolute or ~ paths — each opens as a VS Code window on restore.',
        },
      ],
    },
  },
  async capture(ctx: CaptureContext) {
    if (!isRunning(ctx.runningApps ?? (await foregroundApps()))) return notRunning({ folders: [], running: false }, 'not running', 'VS Code is not open');

    let folders = readOpenFolders();
    if (ctx.select) folders = folders.filter((f) => ctx.select!.includes(f));

    if (folders.length === 0) {
      // Running but no readable folder (a fresh window, or no permission) — keep
      // a single relaunch item so the app still reopens.
      return { payload: { folders: [], running: true }, digest: { detail: 'open', sub: 'windows reopen on restore' }, items: [relaunchItem] };
    }
    return {
      payload: { folders, running: true },
      digest: { detail: `${folders.length} folder${folders.length === 1 ? '' : 's'}`, sub: folders.map((f) => basename(f)).join(' · ') },
      items: folders.map(folderItem),
    };
  },
  plan(state) {
    // VS Code has no scriptable per-window close, so the diff only ever opens
    // or keeps — it never reports closes.
    const live = new Set(readOpenFolders());
    return {
      open: state.folders.filter((f) => !live.has(f)).map(folderItem),
      keep: state.folders.filter((f) => live.has(f)).map(folderItem),
      close: [],
    };
  },
  async restore(state: State, ctx: RestoreContext) {
    const desired = state.folders.filter((f) => !ctx.skipItemIds.includes(f));
    if (desired.length === 0) {
      if (state.running && !ctx.skipItemIds.includes(RELAUNCH_ID)) {
        await openApp(APP);
        return { ok: true, detail: 'VS Code relaunched' };
      }
      return { ok: false, detail: 'nothing to restore' };
    }
    const { opened } = await restoreByKey({
      desired,
      live: known(readOpenFolders()),
      keyOf: (f) => f,
      open: (folders) => openApp(APP, { args: folders }).then(() => undefined),
      close: () => undefined,
      mode: ctx.mode,
    });
    return opened.length
      ? { ok: true, detail: `${opened.length} VS Code folder${opened.length === 1 ? '' : 's'} reopened` }
      : { ok: false, detail: 'already open' };
  },
  build(ctx: BuildContext) {
    const folders = cleanList(ctx.values.folders).map(expandHome);
    if (folders.length === 0) return null;
    return {
      payload: { folders, running: true },
      digest: { detail: `${folders.length} folder${folders.length === 1 ? '' : 's'}`, sub: folders.map((f) => basename(f)).join(' · ') },
      items: folders.map(folderItem),
    };
  },
  toBuild(state) {
    return state.folders.length ? { folders: state.folders.map(collapseHome) } : null;
  },
  itemsOf(state) {
    if (state.folders.length) return state.folders.map(folderItem);
    return state.running ? [relaunchItem] : [];
  },
  removeItem(state, itemId) {
    if (itemId === RELAUNCH_ID) return { ...state, running: false };
    return { ...state, folders: state.folders.filter((f) => f !== itemId) };
  },
  healthCheck() {
    return { ok: true };
  },
});
