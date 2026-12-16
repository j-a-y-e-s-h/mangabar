import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import * as http from 'http';
import * as child_process from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { pipeline } from 'stream/promises';
import { promisify } from 'node:util';
const execFileAsync = promisify(child_process.execFile);
import { URL } from 'url';

import * as os from 'os';

export const SERVER_VERSION = 'v2.4.2373';
// Keep older engine files intact for rollback. Download directly from upstream.
export const JAR_FILENAME = `mangabar-server-${SERVER_VERSION}.jar`;
// Published upstream release asset digest.
export const SERVER_SHA256 = 'dd05d523cc785b7acf90c9feac0bc84c53d5fb3af5ab2a33653646e2076e5217';
export const SERVER_BYTES = 182957524;
const JRE21_SHA256 = 'e15ee1e54a5a3b38027a09cedfa87bc3348d7dd3ce50866dd3d9671d7fffc6c1';
export const DEFAULT_SERVER_DOWNLOAD_URL = `https://github.com/Suwayomi/Suwayomi-Server/releases/download/${SERVER_VERSION}/Suwayomi-Server-${SERVER_VERSION}.jar`;
export const ADOPTIUM_JRE21_URL =
  'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jre_x64_windows_hotspot_21.0.13.1_2.zip';

export function getInstalledExtensionDirs(): string[] {
  const extensionBases = [
    path.join(os.homedir(), '.antigravity-ide', 'extensions'),
    path.join(os.homedir(), '.antigravity', 'extensions'),
    path.join(os.homedir(), '.vscode', 'extensions'),
    path.join(os.homedir(), '.cursor', 'extensions'),
    path.join(os.homedir(), '.windsurf', 'extensions'),
    path.join(os.homedir(), '.vscode-oss', 'extensions'),
  ];
  const results: string[] = [];
  for (const base of extensionBases) {
    if (fs.existsSync(base)) {
      try {
        const items = fs.readdirSync(base);
        for (const item of items) {
          if (/^j-a-y-e-s-h\.mangabar-\d+\.\d+\.\d+(?:-[a-z0-9-]+)?$/i.test(item)) {
            results.push(path.join(base, item));
          }
        }
      } catch {
        // Ignore read errors
      }
    }
  }
  return results;
}

export function getBinDirectory(extensionRoot: string): string {
  const binDir = path.join(extensionRoot, 'bin');
  if (!fs.existsSync(binDir)) {
    fs.mkdirSync(binDir, { recursive: true });
  }
  return binDir;
}

// Stream bounded chunks asynchronously: never block the extension host on a large JAR.
export async function verifyFileSha256(filename: string, expected: string): Promise<boolean> {
  try {
    if (!(await fs.promises.stat(filename)).isFile()) return false;
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(filename, { highWaterMark: 256 * 1024 })) {
      hash.update(chunk);
    }
    return hash.digest('hex') === expected.toLowerCase();
  } catch { return false; }
}

export async function verifyServerJar(filename: string): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(filename);
    return stat.isFile() && stat.size === SERVER_BYTES && await verifyFileSha256(filename, SERVER_SHA256);
  } catch { return false; }
}

function trustedBinDirectories(extensionRoot: string): string[] {
  return Array.from(new Set([
    path.join(extensionRoot, 'bin'),
    path.join(os.homedir(), '.mangabar', 'bin'),
    ...getInstalledExtensionDirs().map((d) => path.join(d, 'bin')),
  ]));
}

export async function findVerifiedServerJar(extensionRoot: string): Promise<string | undefined> {
  for (const dir of trustedBinDirectories(extensionRoot)) {
    const filename = path.join(dir, JAR_FILENAME);
    if (await verifyServerJar(filename)) return filename;
  }
  return undefined;
}

export async function getServerJarPath(extensionRoot: string, _workspaceRoot?: string): Promise<string> {
  return (await findVerifiedServerJar(extensionRoot)) || path.join(extensionRoot, 'bin', JAR_FILENAME);
}

export function getPatchedClassesDir(extensionRoot: string, _workspaceRoot?: string): string | null {
  // Older engine bytecode overrides are not compatible by default with this release.
  // Never load them over the security-patched upstream engine.
  return null;
}

export async function isServerJarInstalled(extensionRoot: string, _workspaceRoot?: string): Promise<boolean> {
  return (await findVerifiedServerJar(extensionRoot)) !== undefined;
}

const shortPathCache = new Map<string, string>();

/**
 * On Windows, paths containing spaces can break ClassGraph inside fat JARs.
 * Converting to an 8.3 short path resolves this reliably.
 * Cached in-memory to prevent repeated synchronous PowerShell process launches.
 */
export function toSafePath(targetPath: string): string {
  if (process.platform !== 'win32' || !targetPath.includes(' ') || !fs.existsSync(targetPath)) {
    return targetPath;
  }
  if (shortPathCache.has(targetPath)) {
    return shortPathCache.get(targetPath)!;
  }
  try {
    const isDir = fs.statSync(targetPath).isDirectory();
    const comMethod = isDir ? 'GetFolder' : 'GetFile';
    const escaped = targetPath.replace(/'/g, "''");
    const cmd = `powershell -NoProfile -Command "(New-Object -ComObject Scripting.FileSystemObject).${comMethod}('${escaped}').ShortPath"`;
    const shortPath = child_process.execSync(cmd, { windowsHide: true, timeout: 3000 }).toString().trim();
    if (shortPath && fs.existsSync(shortPath)) {
      shortPathCache.set(targetPath, shortPath);
      return shortPath;
    }
  } catch {
    // fallback to original path
  }
  shortPathCache.set(targetPath, targetPath);
  return targetPath;
}

export function checkJavaVersion(javaExecutable: string): number | null {
  try {
    const res = child_process.spawnSync(javaExecutable, ['-version'], { windowsHide: true });
    const output = (res.stderr?.toString() || '') + (res.stdout?.toString() || '');
    // Regex matches e.g. 'openjdk version "21.0.12"' or 'java version "17.0.1"'
    const match = output.match(/version "(?:1\.)?(\d+)/);
    if (match && match[1]) {
      return parseInt(match[1], 10);
    }
  } catch {
    // not executable
  }
  return null;
}

// Require the patched Java 21 update or a newer supported major release.
// Keep external Java installations unchanged.
export function isSupportedJavaVersion(output: string): boolean {
  const m = output.match(/version "(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return false;
  const major = Number(m[1]), update = Number(m[3] || 0), patch = Number(m[4] || 0);
  return major === 21 ? (update > 13 || (update === 13 && patch >= 1)) : major >= 25;
}

async function hasSupportedJava(javaExecutable: string): Promise<boolean> {
  try {
    const res = await execFileAsync(javaExecutable, ['-version'], { windowsHide: true, timeout: 10000 });
    return isSupportedJavaVersion(res.stderr + res.stdout);
  } catch { return false; }
}

export function autoMigrateJreFolder(extensionRoot: string, workspaceRoot?: string): void {
  const dirs = [extensionRoot, workspaceRoot].filter(Boolean) as string[];
  for (const root of dirs) {
    try {
      const oldJre = path.join(root, 'bin', 'jre');
      const newJre = path.join(root, 'bin', 'jre21');
      if (fs.existsSync(oldJre) && !fs.existsSync(newJre)) {
        fs.renameSync(oldJre, newJre);
      }
    } catch {
      // Ignore migration errors if locked
    }
  }
}

export async function findLocalJreExecutable(extensionRoot: string, workspaceRoot?: string): Promise<string | null> {
  const exeName = process.platform === 'win32' ? 'java.exe' : 'java';
  const candidates = [
    path.join(extensionRoot, 'bin', 'jre21-21.0.13.1', 'bin', exeName),
    path.join(extensionRoot, 'bin', 'jre21', 'bin', exeName),
    path.join(extensionRoot, 'jre21', 'bin', exeName),
    path.join(extensionRoot, 'bin', 'jre', 'bin', exeName),
    path.join(extensionRoot, 'jre', 'bin', exeName),
  ];
  // Never discover a Java executable from the current project's files.
  candidates.push(path.join(os.homedir(), '.mangabar', 'bin', 'jre21', 'bin', exeName));
  for (const extDir of getInstalledExtensionDirs()) {
    candidates.push(path.join(extDir, 'bin', 'jre21', 'bin', exeName));
    candidates.push(path.join(extDir, 'jre21', 'bin', exeName));
  }

  for (const cand of new Set(candidates)) {
    if (fs.existsSync(cand)) {
      if (await hasSupportedJava(cand)) {
        return cand;
      }
    }
  }
  return null;
}

export async function resolveJavaExecutable(
  extensionRoot: string,
  workspaceRoot?: string,
  onProgress?: (percent: number, downloadedMB: string, totalMB: string) => void,
  onExtract?: () => void
): Promise<string> {
  // 1. Check portable bundled JRE in extension or workspace
  const localJre = await findLocalJreExecutable(extensionRoot, workspaceRoot);
  if (localJre) {
    return localJre;
  }

  // 2. Check JAVA_HOME
  if (process.env.JAVA_HOME) {
    const javaHomeExe = path.join(
      process.env.JAVA_HOME,
      'bin',
      process.platform === 'win32' ? 'java.exe' : 'java'
    );
    if (fs.existsSync(javaHomeExe)) {
      if (await hasSupportedJava(javaHomeExe)) {
        return javaHomeExe;
      }
    }
  }

  // 3. Check system PATH 'java'
  if (await hasSupportedJava('java')) {
    return 'java';
  }

  // 4. If on Windows and Java 21 is missing, download portable Adoptium JRE 21 into extensionRoot/bin/jre21
  if (process.platform === 'win32') {
    const binDir = getBinDirectory(extensionRoot);
    const zipPath = path.join(binDir, 'jre21-21.0.13.1.zip');
    const jreTarget = path.join(binDir, 'jre21-21.0.13.1');
    const staging = fs.mkdtempSync(path.join(binDir, 'jre-stage-'));

    await downloadFileWithRedirects(ADOPTIUM_JRE21_URL, zipPath, (downloaded, total) => {
      if (onProgress && total > 0) {
        const percent = Math.min(100, Math.floor((downloaded / total) * 100));
        const downMB = (downloaded / (1024 * 1024)).toFixed(1);
        const totMB = (total / (1024 * 1024)).toFixed(1);
        onProgress(percent, downMB, totMB);
      }
    }, JRE21_SHA256);

    try {
      onExtract?.();
      const escape = (value: string) => value.replace(/'/g, "''");
      await execFileAsync('powershell', ['-NoProfile', '-Command',
        `Expand-Archive -LiteralPath '${escape(zipPath)}' -DestinationPath '${escape(staging)}' -Force`],
        { windowsHide: true });
      const extractedDir = fs.readdirSync(staging).find(i => i.startsWith('jdk-21') || i.startsWith('jre-21'));
      if (!extractedDir) throw new Error('Missing Java runtime in verified archive.');
      const source = path.join(staging, extractedDir);
      if (!await hasSupportedJava(path.join(source, 'bin', 'java.exe'))) throw new Error('Downloaded Java version is not supported.');
      if (fs.existsSync(jreTarget)) {
        if (await hasSupportedJava(path.join(jreTarget, 'bin', 'java.exe'))) return path.join(jreTarget, 'bin', 'java.exe');
        throw new Error('Existing versioned Java directory is invalid. Remove it manually and retry.');
      }
      fs.renameSync(source, jreTarget);
      return path.join(jreTarget, 'bin', 'java.exe');
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
      fs.rmSync(zipPath, { force: true });
    }
  }

  throw new Error('A patched Java runtime is required (Java 21.0.13.1 or later in the 21 series, or Java 25+). Install it and retry setup.');
}

export async function downloadFileWithRedirects(
  targetUrl: string,
  destPath: string,
  onProgress?: (downloadedBytes: number, totalBytes: number) => void,
  expectedSha256?: string
): Promise<void> {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tempPath = `${destPath}.${randomUUID()}.tmp`;
  if (fs.existsSync(tempPath)) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // ignore
    }
  }

  return new Promise<void>((resolve, reject) => {
    function get(currentUrl: string, redirectCount = 0) {
      if (redirectCount > 10) {
        return reject(new Error('Too many redirects while downloading file.'));
      }

      const parsedUrl = new URL(currentUrl);
      const requester = parsedUrl.protocol === 'https:' ? https : http;

      const req = requester.get(
        currentUrl,
        {
          headers: {
            'User-Agent': 'MangaBar-Installer',
          },
        },
        (res) => {
          if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            const redirectUrl = new URL(res.headers.location, currentUrl).toString();
            res.resume();
            return get(redirectUrl, redirectCount + 1);
          }

          if (res.statusCode !== 200) {
            res.resume();
            return reject(new Error(`Download failed with HTTP status code ${res.statusCode}: ${res.statusMessage}`));
          }

          const totalBytes = parseInt(res.headers['content-length'] || '0', 10);
          let downloadedBytes = 0;
          let lastProgress = 0;

          const fileStream = fs.createWriteStream(tempPath);

          res.on('data', (chunk: Buffer) => {
            downloadedBytes += chunk.length;
            const now = Date.now();
            if (onProgress && totalBytes > 0 && (now - lastProgress >= 250 || downloadedBytes === totalBytes)) {
              lastProgress = now;
              onProgress(downloadedBytes, totalBytes);
            }
          });

          pipeline(res, fileStream).then(async () => {
            if (totalBytes > 0 && downloadedBytes !== totalBytes) {
              throw new Error('Incomplete download.');
            }
            if (expectedSha256 && !await verifyFileSha256(tempPath, expectedSha256)) {
              throw new Error('Download integrity verification failed (SHA-256 mismatch).');
            }
            // Do not replace a cached file until the download has passed validation.
            await fs.promises.rename(tempPath, destPath);
            resolve();
          }).catch((err) => {
            try { fs.rmSync(tempPath, { force: true }); } catch {}
            reject(err);
          });
        }
      );

      req.on('error', (err) => {
        try {
          if (fs.existsSync(tempPath)) {
            fs.unlinkSync(tempPath);
          }
        } catch {
          // ignore
        }
        reject(err);
      });
    }

    get(targetUrl);
  });
}

export async function ensureServerJar(
  extensionRoot: string,
  workspaceRoot?: string,
  onProgress?: (percent: number, downloadedMB: string, totalMB: string) => void,
  customDownloadUrl?: string
): Promise<string> {
  const existing = await findVerifiedServerJar(extensionRoot);
  if (existing) return existing;
  const jarPath = path.join(getBinDirectory(extensionRoot), JAR_FILENAME);

  const downloadUrl = customDownloadUrl || DEFAULT_SERVER_DOWNLOAD_URL;

  await downloadFileWithRedirects(downloadUrl, jarPath, (downloaded, total) => {
    if (onProgress && total > 0) {
      const percent = Math.min(100, Math.floor((downloaded / total) * 100));
      onProgress(percent, (downloaded / 1048576).toFixed(1), (total / 1048576).toFixed(1));
    }
  }, SERVER_SHA256);

  // downloadFileWithRedirects already verified the exact file before publishing it.
  if ((await fs.promises.stat(jarPath)).size !== SERVER_BYTES) throw new Error('Server engine size mismatch.');
  return jarPath;
}
