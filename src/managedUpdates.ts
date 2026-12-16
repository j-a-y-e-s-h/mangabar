import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

export const RELEASE_API = 'https://api.github.com/repos/j-a-y-e-s-h/mangabar/releases/latest';
export const RELEASE_PAGE = 'https://github.com/j-a-y-e-s-h/mangabar/releases/latest';
export const ENGINE_MARKER = '.mangabar-engine-version';

function versionParts(value: string): number[] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

export function newerStableRelease(current: string, release: unknown): string | null {
  if (!release || typeof release !== 'object') return null;
  const item = release as { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: { name?: string; size?: number }[] };
  if (item.draft !== false || item.prerelease !== false || typeof item.tag_name !== 'string') return null;
  const a = versionParts(current), b = versionParts(item.tag_name);
  if (!a || !b) return null;
  const diff = b.findIndex((part, i) => part !== a[i]);
  if (diff < 0 || b[diff] < a[diff]) return null;
  const version = b.join('.');
  if (!Array.isArray(item.assets) || !item.assets.some(asset => asset?.name === 'mangabar-' + version + '.vsix' && typeof asset.size === 'number' && asset.size > 0)) return null;
  return version;
}

// The exact read-only upstream WebUI operation is mapped to the managed
// release channel. Do not intercept mixed queries, mutations or uploads.
export function isStandaloneServerUpdateQuery(body: string): boolean {
  try {
    const data = JSON.parse(body);
    if (!data || Array.isArray(data) || typeof data.query !== 'string') return false;
    if (data.operationName != null && data.operationName !== 'CHECK_FOR_SERVER_UPDATES') return false;
    if (data.variables != null && (typeof data.variables !== 'object' || Array.isArray(data.variables) || Object.keys(data.variables).length)) return false;
    const query = data.query.replace(/[\s,]/g, '');
    return /^(?:queryCHECK_FOR_SERVER_UPDATES)?\{checkForServerUpdates\{channeltagurl(?:__typename)?\}(?:__typename)?\}$/.test(query);
  } catch { return false; }
}

function contains(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

export async function needsUpgradeSnapshot(dataDir: string, version: string): Promise<boolean> {
  try {
    const marker = await fs.readFile(path.join(dataDir, ENGINE_MARKER), 'utf8').catch(() => '');
    if (marker.trim() === version) return false;
    return (await fs.readdir(dataDir)).length > 0;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

// Non-destructive, complete local snapshot. The caller must stop all engines
// before invoking this function. Never restore over a live or newer library.
export async function createUpgradeSnapshot(dataDir: string, downloadDir: string): Promise<string> {
  const data = await fs.realpath(dataDir);
  if (data === path.parse(data).root) throw new Error('Choose a dedicated MangaBar data folder before upgrading.');
  let downloads: string | undefined;
  try { downloads = await fs.realpath(downloadDir); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  if (downloads && downloads !== data && contains(downloads, data)) {
    throw new Error('Download directory contains the data directory; make a manual backup and choose separate folders.');
  }
  const separateDownloads = downloads && !contains(data, downloads) ? downloads : undefined;
  if (separateDownloads === path.parse(separateDownloads || '').root && separateDownloads) throw new Error('Choose a dedicated download folder.');
  const root = data + '.mangabar-backups';
  if (separateDownloads && contains(separateDownloads, root)) throw new Error('Backup destination overlaps downloads.');
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  if ((await fs.lstat(root)).isSymbolicLink() || (await fs.realpath(root)) !== root) throw new Error('Backup directory is redirected; choose a local data folder.');
  const stage = await fs.mkdtemp(path.join(root, '.partial-'));
  const target = path.join(root, 'snapshot-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID());
  try {
    const copy = async (source: string, dest: string) => fs.cp(source, dest, {
      recursive: true, force: false, errorOnExist: true, preserveTimestamps: true,
      filter: async src => {
        const stat = await fs.lstat(src);
        if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error('Backup requires ordinary files and folders: ' + src);
        return true;
      },
    });
    await copy(data, path.join(stage, 'data'));
    if (separateDownloads) await copy(separateDownloads, path.join(stage, 'downloads'));
    await fs.writeFile(path.join(stage, 'snapshot.json'), JSON.stringify({ dataDirectory: data, downloadDirectory: downloads || null, externalDownloads: !!separateDownloads, createdAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
    await fs.rename(stage, target);
    return target;
  } catch (err) {
    await fs.rm(stage, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

export async function recordEngineVersion(dataDir: string, version: string): Promise<void> {
  const marker = path.join(dataDir, ENGINE_MARKER);
  const stage = marker + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(stage, version + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(stage, marker);
  } finally { await fs.rm(stage, { force: true }).catch(() => undefined); }
}
