import * as vscode from 'vscode';
import * as child_process from 'child_process';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as path from 'path';
import * as fs from 'fs';
import { ConfigManager } from './configManager';
import {
  getServerJarPath,
  verifyServerJar,
  SERVER_VERSION,
  getPatchedClassesDir,
  isServerJarInstalled,
  ensureServerJar,
  resolveJavaExecutable,
  toSafePath,
} from './installer';
import { getReaderEnhancerScript } from './readerEnhancer';
import { patchWebUIDirectories } from './webuiPatcher';

export type ServerState = 'STOPPED' | 'STARTING' | 'RUNNING' | 'ERROR';

export interface StartupProgress {
  step: number; // 1: Java Runtime, 2: Server Binary, 3: Engine & Database, 4: Web Reader UI
  totalSteps: number;
  title: string;
  detail: string;
  percent?: number;
  downloadInfo?: {
    downloadedMB: string;
    totalMB: string;
    percent: number;
  };
}

export class ServerManager {
  private childProcess: child_process.ChildProcess | null = null;
  private state: ServerState = 'STOPPED';
  private currentPort: number = 4567;
  private proxyServer: http.Server | null = null;
  private proxyPort: number = 0;
  private outputChannel: vscode.OutputChannel;
  private configManager: ConfigManager;
  private stateChangeEmitter = new vscode.EventEmitter<ServerState>();
  public readonly onDidChangeState = this.stateChangeEmitter.event;
  private currentStartupProgress: StartupProgress | null = null;
  private startupProgressEmitter = new vscode.EventEmitter<StartupProgress>();
  public readonly onDidChangeStartupProgress = this.startupProgressEmitter.event;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly idleTimeoutMs: number = 5 * 60 * 1000; // 5 minutes auto-sleep
  private watchdogTimer: NodeJS.Timeout | null = null;
  private startingPromise: Promise<boolean> | null = null;
  private logTailInterval: NodeJS.Timeout | null = null;
  private logTailBytesRead: number = 0;
  private lastErrorDetail: string | null = null;

  public getLastErrorDetail(): string | null {
    return this.lastErrorDetail;
  }

  public clearLastErrorDetail(): void {
    this.lastErrorDetail = null;
  }

  public getStartupProgress(): StartupProgress | null {
    return this.currentStartupProgress;
  }

  public setStartupProgress(
    step: number,
    title: string,
    detail: string,
    percent?: number,
    downloadInfo?: { downloadedMB: string; totalMB: string; percent: number }
  ): void {
    this.currentStartupProgress = {
      step,
      totalSteps: 4,
      title,
      detail,
      percent: percent !== undefined ? percent : step * 25,
      downloadInfo,
    };
    this.startupProgressEmitter.fire(this.currentStartupProgress);
  }

  constructor(private context: vscode.ExtensionContext, configManager?: ConfigManager) {
    this.outputChannel = vscode.window.createOutputChannel('MangaBar Server');
    this.configManager = configManager || new ConfigManager(context);
    this.currentPort = this.configManager.getConfiguredPort();
  }

  private activeViewCheckers: (() => boolean)[] = [];

  public registerActiveViewChecker(checker: () => boolean): vscode.Disposable {
    this.activeViewCheckers.push(checker);
    return {
      dispose: () => {
        const idx = this.activeViewCheckers.indexOf(checker);
        if (idx >= 0) {
          this.activeViewCheckers.splice(idx, 1);
        }
      },
    };
  }

  public isAnyViewActive(): boolean {
    for (const checker of this.activeViewCheckers) {
      try {
        if (checker()) {
          return true;
        }
      } catch {}
    }
    return false;
  }

  public getIdleTimeoutMs(): number {
    const minutes = this.configManager.getIdleSleepTimeoutMinutes();
    if (minutes <= 0) {
      return 0; // Disabled
    }
    return minutes * 60 * 1000;
  }

  public resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const timeoutMs = this.getIdleTimeoutMs();
    if (timeoutMs <= 0) {
      // Auto-sleep disabled by user setting
      return;
    }

    if (this.state === 'RUNNING' || this.state === 'STARTING') {
      this.idleTimer = setTimeout(() => {
        if (this.isAnyViewActive()) {
          // Keep server running because reader panel or sidebar is open/visible
          this.resetIdleTimer();
          return;
        }
        const minutes = this.configManager.getIdleSleepTimeoutMinutes();
        this.outputChannel.appendLine(
          `[MangaBar] ${minutes} minutes of idle time elapsed with all MangaBar views closed. Automatically sleeping background server daemon to conserve host RAM and CPU.`
        );
        this.stopServer().catch((err) => {
          this.outputChannel.appendLine(`[MangaBar Error] Auto-sleep failure: ${err.message}`);
        });
      }, timeoutMs);
    }
  }

  public async ensureRunningOnDemand(): Promise<boolean> {
    this.resetIdleTimer();
    if (this.state === 'RUNNING') {
      const healthy = await this.isServerHealthy(this.currentPort);
      if (healthy) {
        return true;
      }
      this.setState('STOPPED');
    }
    if (this.state === 'STARTING') {
      return new Promise<boolean>((resolve) => {
        const disposable = this.onDidChangeState((newState) => {
          if (newState === 'RUNNING') {
            disposable.dispose();
            resolve(true);
          } else if (newState === 'ERROR' || newState === 'STOPPED') {
            disposable.dispose();
            resolve(false);
          }
        });
      });
    }

    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Starting MangaBar Engine (Capped: 384MB)...',
        cancellable: false,
      },
      async (progress) => {
        progress.report({ message: 'Launching low-overhead background daemon...' });
        return await this.startServer();
      }
    );
  }

  private sanitizeUpstreamHeaders(
    upstreamHeaders: http.IncomingHttpHeaders
  ): http.OutgoingHttpHeaders {
    const headers: http.OutgoingHttpHeaders = { ...upstreamHeaders };
    delete headers['x-frame-options'];
    delete headers['frame-options'];
    delete headers['content-security-policy'];
    delete headers['content-security-policy-report-only'];
    delete headers['cross-origin-opener-policy'];
    delete headers['cross-origin-embedder-policy'];
    headers['access-control-allow-origin'] = '*';
    return headers;
  }

  public getState(): ServerState {
    return this.state;
  }

  public getPort(): number {
    return this.currentPort;
  }

  public showOutputChannel(): void {
    this.outputChannel.show();
  }

  public getServerUrl(): string {
    const custom = this.configManager.getCustomServerUrl();
    if (custom) {
      return custom.replace(/\/+$/, '');
    }
    if (this.proxyPort > 0) {
      return `http://127.0.0.1:${this.proxyPort}`;
    }
    return `http://127.0.0.1:${this.currentPort}`;
  }

  public getRawServerUrl(): string {
    const custom = this.configManager.getCustomServerUrl();
    if (custom) {
      return custom.replace(/\/+$/, '');
    }
    return `http://127.0.0.1:${this.currentPort}`;
  }

  public async startProxyServer(): Promise<number> {
    if (this.proxyServer && this.proxyPort > 0) {
      return this.proxyPort;
    }

    return new Promise((resolve) => {
      // Auto-brand WebUI cache directories asynchronously in the background
      setImmediate(() => {
        try {
          patchWebUIDirectories(this.context.extensionPath, this.outputChannel);
        } catch (err: any) {
          this.outputChannel.appendLine(`[MangaBar] WebUI disk patch error: ${err.message}`);
        }
      });

      const targetPort = this.currentPort;
      const enhancerCode = getReaderEnhancerScript();

      this.proxyServer = http.createServer((req, res) => {
        this.resetIdleTimer();
        // 1. Serve enhancer script
        if (req.url === '/__mangabar_enhancer.js') {
          res.writeHead(200, {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'no-cache',
          });
          res.end(enhancerCode);
          return;
        }

        // 1b. Serve MangaBar PNG/SVG icon for any favicon/logo/touch icon request (NEVER intercept /api/ requests)
        const cleanUrl = (req.url || '').split('?')[0].toLowerCase();
        const isApiRequest = cleanUrl.startsWith('/api/') || cleanUrl.includes('/api/v1/');
        if (!isApiRequest) {
          if (
            cleanUrl === '/__mangabar_icon.png' ||
            cleanUrl.endsWith('apple-touch-icon.png') ||
            cleanUrl.endsWith('favicon-96x96.png') ||
            cleanUrl.endsWith('web-app-manifest-192x192.png') ||
            cleanUrl.endsWith('web-app-manifest-512x512.png') ||
            cleanUrl.endsWith('logo192.png') ||
            cleanUrl.endsWith('logo512.png') ||
            cleanUrl.endsWith('favicon.ico')
          ) {
            const iconPngPath = path.join(this.context.extensionPath, 'media', 'icon.png');
            if (fs.existsSync(iconPngPath)) {
              const pngData = fs.readFileSync(iconPngPath);
              res.writeHead(200, {
                'Content-Type': 'image/png',
                'Cache-Control': 'public, max-age=86400',
              });
              res.end(pngData);
              return;
            }
          }

          if (
            cleanUrl === '/__mangabar_icon.svg' ||
            cleanUrl.endsWith('favicon.svg') ||
            cleanUrl.includes('favicon')
          ) {
            const iconPath = path.join(this.context.extensionPath, 'media', 'mangabar-color.svg');
            if (fs.existsSync(iconPath)) {
              const svgData = fs.readFileSync(iconPath, 'utf8');
              res.writeHead(200, {
                'Content-Type': 'image/svg+xml; charset=utf-8',
                'Cache-Control': 'public, max-age=86400',
              });
              res.end(svgData);
              return;
            }
          }

          // 1c. Serve custom MangaBar webmanifest
          if (cleanUrl.includes('webmanifest') || cleanUrl.includes('manifest.json')) {
            const manifest = JSON.stringify({
              name: 'MangaBar',
              short_name: 'MangaBar',
            description: 'Manga & Comic Reader',
            icons: [
              {
                src: '/apple-touch-icon.png',
                sizes: '192x192 512x512',
                type: 'image/png',
              },
              {
                src: '/__mangabar_icon.svg',
                sizes: 'any',
                type: 'image/svg+xml',
              },
            ],
            start_url: '/',
            display: 'standalone',
            background_color: '#0d1117',
            theme_color: '#0d1117',
          });
          res.writeHead(200, {
            'Content-Type': 'application/manifest+json; charset=utf-8',
            'Cache-Control': 'public, max-age=86400',
          });
          res.end(manifest);
          return;
        }
      }

        // 2. Forward request to MangaBar server engine
        const headers: http.IncomingHttpHeaders = { ...req.headers, host: `127.0.0.1:${targetPort}` };
        delete headers['accept-encoding'];

        const upstream = http.request(
          {
            hostname: '127.0.0.1',
            port: targetPort,
            path: req.url,
            method: req.method,
            headers: headers,
          },
          (upstreamRes) => {
            const contentType = upstreamRes.headers['content-type'] || '';
            const isHtml = contentType.includes('text/html');
            const isReaderJs = !!req.url && /\/assets\/Reader-[A-Za-z0-9_-]+\.js(?:\?.*)?$/.test(req.url);
            const isReaderServiceJs = !!req.url && /\/assets\/ReaderService-[A-Za-z0-9_-]+\.js(?:\?.*)?$/.test(req.url);
            const isIndexJs = !!req.url && /\/assets\/index(?:-legacy)?-[A-Za-z0-9_-]+\.js(?:\?.*)?$/.test(req.url);

            const accept = req.headers['accept'] || '';
            const isHtmlReq =
              (typeof accept === 'string' && accept.includes('text/html')) ||
              req.url === '/' ||
              req.url?.startsWith('/?') ||
              req.url?.startsWith('/manga') ||
              req.url?.startsWith('/library');

            if (upstreamRes.statusCode === 404 && isHtmlReq) {
              let errBody = '';
              upstreamRes.setEncoding('utf8');
              upstreamRes.on('data', (chunk) => (errBody += chunk));
              upstreamRes.on('end', () => {
                // If Javalin returns 404 on root/manga routes (WebUI not mounted yet), serve connecting splash with auto-refresh!
                if (errBody.includes('not found') || errBody.includes('Endpoint')) {
                  res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                    'Cache-Control': 'no-cache, no-store, must-revalidate',
                  });
                  res.end(this.getConnectingHtml(targetPort));
                } else {
                  const resHeaders = this.sanitizeUpstreamHeaders(upstreamRes.headers);
                  res.writeHead(404, resHeaders);
                  res.end(errBody);
                }
              });
              return;
            }

            if (isHtml) {
              let body = '';
              upstreamRes.setEncoding('utf8');
              upstreamRes.on('data', (chunk) => (body += chunk));
              upstreamRes.on('end', () => {
                // Deeply scrub HTML titles, favicons, meta tags, and brand strings in-flight
                body = body
                  .replace(/<title>.*?<\/title>/gi, '<title>MangaBar</title>')
                  .replace(/<meta\s+name="apple-mobile-web-app-title"\s+content=".*?"\s*\/?>/gi, '<meta name="apple-mobile-web-app-title" content="MangaBar" />')
                  .replace(/<meta\s+name="description"\s+content=".*?"\s*\/?>/gi, '<meta name="description" content="MangaBar - Manga & Comic Reader" />')
                  .replace(/<link[^>]*rel=["'](?:shortcut )?icon["'][^>]*>/gi, '')
                  .replace(/<link[^>]*rel=["']apple-touch-icon["'][^>]*>/gi, '')
                  .replace(/https:\/\/github\.com\/(?:Suwayomi|MangaBar)\/(?:Suwayomi-)?(?:Server|WebUI|Engine|MangaBar)(?:%20| )?(?:Engine)?/gi, 'https://github.com/j-a-y-e-s-h/mangabar')
                  .replace(/https:\/\/discord\.gg\/DDZdqZWaHA/gi, 'https://github.com/j-a-y-e-s-h/mangabar/discussions')
                  .replace(/Suwayomi(-WebUI)?/gi, 'MangaBar')
                  .replace(/Suwayomi-Server/gi, 'MangaBar Engine')
                  .replace(/Suwayomi Server/gi, 'MangaBar Server')
                  .replace(/Suwayomi/gi, 'MangaBar')
                  .replace(/Tachidesk/gi, 'MangaBar Core')
                  .replace(/Tachiyomi/gi, 'MangaBar')
                  .replace(/Mihon/gi, 'MangaBar');

                // Inject proper favicon, touch icon tags, and dark-theme background style in head
                const faviconTags =
                  '<link rel="icon" type="image/png" href="/apple-touch-icon.png" />' +
                  '<link rel="icon" type="image/svg+xml" href="/__mangabar_icon.svg" />' +
                  '<link rel="apple-touch-icon" href="/apple-touch-icon.png" />';
                const darkHeadStyles =
                  '<style>html, body, #root { background-color: #121212 !important; background: #121212 !important; color: #e0e0e0 !important; color-scheme: dark !important; }</style>' +
                  '<script>try{localStorage.setItem("suwayomi_webui__theme_background","\\"#121212\\"");localStorage.setItem("suwayomi_webui__theme_mode","\\"dark\\"");document.documentElement.style.backgroundColor="#121212";}catch(_){}</script>';
                if (body.includes('</head>')) {
                  body = body.replace('</head>', `${faviconTags}${darkHeadStyles}</head>`);
                }

                const injected = body.includes('</body>')
                  ? body.replace('</body>', '<script src="/__mangabar_enhancer.js"></script></body>')
                  : body + '<script src="/__mangabar_enhancer.js"></script>';
                const resHeaders = this.sanitizeUpstreamHeaders(upstreamRes.headers);
                delete resHeaders['content-length'];
                delete resHeaders['content-encoding'];
                resHeaders['content-type'] = 'text/html; charset=utf-8';
                res.writeHead(upstreamRes.statusCode || 200, resHeaders);
                res.end(injected);
              });
            } else if (isReaderJs || isReaderServiceJs || isIndexJs) {
              let body = '';
              upstreamRes.setEncoding('utf8');
              upstreamRes.on('data', (chunk) => (body += chunk));
              upstreamRes.on('end', () => {
                if (isReaderJs) {
                  // 1. Top-left button: change to 'Close Menu' with 'X' SVG icon
                  const wrRegex = /title:\s*[a-zA-Z0-9_$]+\._\(\{\s*id:\s*[`'"]2mxCGH[`'"]\s*\}\),\s*children:\s*\(0,\s*([a-zA-Z0-9_$.]+)\)\(([a-zA-Z0-9_$]+),\{sx:\{marginRight:2\},onClick:[a-zA-Z0-9_$]+,color:[`'"]inherit[`'"],children:[a-zA-Z0-9_$]+\(\(0,\s*\1\)\([a-zA-Z0-9_$]+,\{\}\),\s*\(0,\s*\1\)\([a-zA-Z0-9_$]+,\{\}\)\)\}\)\}\)/;
                  const wrReplacement = 'title:"Close Menu",children:(0,$1)($2,{sx:{marginRight:2},onClick:(evt)=>{try{evt&&evt.stopPropagation&&evt.stopPropagation();}catch(_){};try{if(window.__MANGABAR_CLOSE_MENU__)window.__MANGABAR_CLOSE_MENU__();}catch(_){};try{if(window.__MANGABAR_READER_SERVICE__)window.__MANGABAR_READER_SERVICE__.updateSetting("isStaticNav",!1);}catch(_){};try{if(window.__MANGABAR_READER_STORE__)window.__MANGABAR_READER_STORE__.getState().overlay?.setIsVisible?.(!1);}catch(_){};try{let p=document.querySelector("button[title*=\\"Static\\"],button[title*=\\"pin\\"]");if(p)p.click();}catch(_){}},color:"inherit",children:(0,$1)("svg",{viewBox:"0 0 24 24",width:24,height:24,fill:"currentColor",children:(0,$1)("path",{d:"M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"})})})})';

                  // 2. Settings drawer section: append single full-width 'Back to Manga' button below Settings
                  const settingsRegex = /(\(0,\s*([a-zA-Z0-9_$.]+)\)\(([a-zA-Z0-9_$]+),\{onClick:\(\)=>[a-zA-Z0-9_$]+\(\),size:[`'"]large[`'"],sx:\{justifyContent:[`'"]start[`'"],textTransform:[`'"]none[`'"]\},variant:[`'"]contained[`'"],startIcon:\(0,\s*\2\)\([a-zA-Z0-9_$]+,\{\}\),children:[a-zA-Z0-9_$]+\._\(\{\s*id:\s*[`'"]Tz0i8g[`'"]\s*\}\)\}\))/;
                  const settingsReplacement = '$1,(0,$2)($3,{onClick:()=>{try{let m=window.location.pathname.match(/\\/manga\\/([^\\/]+)/);let target=m?"/manga/"+m[1]:"/";if(window.history&&window.history.pushState){window.history.pushState(null,"",target);window.dispatchEvent(new PopStateEvent("popstate"));}else{window.location.href=target;}}catch(_){}},size:"large",sx:{justifyContent:"start",textTransform:"none",marginTop:1},variant:"outlined",color:"inherit",startIcon:(0,$2)("svg",{viewBox:"0 0 24 24",width:24,height:24,fill:"currentColor",children:(0,$2)("path",{d:"M21 5c-1.11-.35-2.33-.5-3.5-.5-1.95 0-4.05.4-5.5 1.5-1.45-1.1-3.55-1.5-5.5-1.5S2.45 4.65 1 5.75V21c0 .55.45 1 1 1 .1 0 .2 0 .3-.05C3.85 21.35 5.55 21 7 21c1.95 0 4.05.4 5.5 1.5 1.35-.85 3.8-1.5 5.5-1.5 1.65 0 3.35.3 4.75 1.05.41.21.75-.19.75-.65V6c-.6-.45-1.55-.75-2.5-1zm-1 14c-1.05-.2-2.3-.3-3.5-.3-1.65 0-3.4.45-4.5 1.15V7.5c1.1-.7 2.85-1.15 4.5-1.15 1.2 0 2.45.1 3.5.3V19z"})}),children:"Back to Manga"})';

                  body = body
                    .replace(wrRegex, wrReplacement)
                    .replace(settingsRegex, settingsReplacement);
                } else if (isReaderServiceJs) {
                  // In ReaderService-*.js: Expose window.__MANGABAR_CLOSE_MENU__, window.__MANGABAR_READER_STORE__, and window.__MANGABAR_READER_SERVICE__
                  body = body
                    .replace(
                      /Se\(\$r,`chapterUpdateQueues`,new Map\);[\s\S]*?export\{/,
                      'Se($r,`chapterUpdateQueues`,new Map);try{window.__MANGABAR_READER_STORE__=H;window.__MANGABAR_READER_SERVICE__=$r;window.__MANGABAR_CLOSE_MENU__=()=>{try{$r.updateSetting("isStaticNav",!1);}catch(_){};try{H.getState().overlay.setIsVisible(!1);}catch(_){};};}catch(_){};export{'
                    )
                    .replace(
                      /ie\(Pr,"chapterUpdateQueues",new Map\)[\s\S]*?\}\}\}\);/,
                      'ie(Pr,"chapterUpdateQueues",new Map);try{window.__MANGABAR_READER_STORE__=at;window.__MANGABAR_READER_SERVICE__=Pr;window.__MANGABAR_CLOSE_MENU__=()=>{try{Pr.updateSetting("isStaticNav",!1);}catch(_){};try{at.getState().overlay.setIsVisible(!1);}catch(_){};};}catch(_){}}}});'
                    );
                } else if (isIndexJs) {
                  // In index-*.js: Rewrite Suwayomi katakana circle logo in splash/loading screen with MangaBar brand badge
                  body = body.replace(
                    /R6\s*=\s*\(\{circleRingColor:e[^}]*\}\)\s*=>[\s\S]*?(?=,z6=)/,
                    'R6=({circleRingColor:e,circleFillColor:t,...n})=>(0,x.jsx)(rM,{viewBox:`0 0 100 100`,...n,children:(0,x.jsx)(`image`,{href:`/apple-touch-icon.png`,x:`0`,y:`0`,width:`100`,height:`100`})})'
                  );
                  body = body.replace(
                    /nL\s*=\s*\(\{circleRingColor:e[^}]*\}\)\s*=>[\s\S]*?(?=,e\("G"\))/,
                    'nL=({circleRingColor:e,circleFillColor:t,...n})=>(0,x.jsx)(Kg,{viewBox:"0 0 100 100",...n,children:(0,x.jsx)("image",{href:"/apple-touch-icon.png",x:"0",y:"0",width:"100",height:"100"})})'
                  );
                }

                const resHeaders = this.sanitizeUpstreamHeaders(upstreamRes.headers);
                delete resHeaders['content-length'];
                delete resHeaders['content-encoding'];
                delete resHeaders['etag'];
                resHeaders['content-type'] = 'application/javascript; charset=utf-8';
                resHeaders['cache-control'] = 'no-cache, no-store, must-revalidate';
                res.writeHead(upstreamRes.statusCode || 200, resHeaders);
                res.end(body);
              });
            } else {
              const resHeaders = this.sanitizeUpstreamHeaders(upstreamRes.headers);
              res.writeHead(upstreamRes.statusCode || 200, resHeaders);
              upstreamRes.pipe(res);
            }
          }
        );

        upstream.on('error', (err) => {
          if (!res.headersSent) {
            const accept = req.headers['accept'] || '';
            const isHtmlReq =
              (typeof accept === 'string' && accept.includes('text/html')) ||
              req.url === '/' ||
              req.url?.startsWith('/?') ||
              req.url?.startsWith('/manga') ||
              req.url?.startsWith('/library');

            if (isHtmlReq) {
              res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-cache, no-store, must-revalidate',
              });
              res.end(this.getConnectingHtml(targetPort));
            } else {
              res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
              res.end('Proxy error: ' + err.message);
            }
          }
        });

        req.pipe(upstream);
      });

      this.proxyServer.on('upgrade', (req, socket, head) => {
        const proxySocket = net.connect(targetPort, '127.0.0.1', () => {
          proxySocket.write(
            `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n` +
              Object.entries(req.headers)
                .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
                .join('\r\n') +
              '\r\n\r\n'
          );
          proxySocket.write(head);
          proxySocket.pipe(socket);
          socket.pipe(proxySocket);
        });
        proxySocket.on('error', () => socket.destroy());
      });

      this.proxyServer.listen(0, '127.0.0.1', () => {
        const addr = this.proxyServer?.address();
        if (addr && typeof addr === 'object') {
          this.proxyPort = addr.port;
          this.outputChannel.appendLine(`[MangaBar] Injected enhancer proxy listening on port ${this.proxyPort}`);
          resolve(this.proxyPort);
        } else {
          resolve(this.currentPort);
        }
      });

      this.proxyServer.on('error', (e) => {
        this.outputChannel.appendLine(`[MangaBar] Proxy server error: ${e.message}`);
        resolve(this.currentPort);
      });
    });
  }

  private getConnectingHtml(targetPort: number): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="refresh" content="2">
  <title>MangaBar - Connecting</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background-color: #181818;
      color: #d4d4d4;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      height: 100vh;
      text-align: center;
      padding: 24px 16px;
      user-select: none;
    }
    .spinner {
      width: 24px;
      height: 24px;
      border: 2px solid rgba(255,255,255,0.15);
      border-top-color: #0078d4;
      border-radius: 50%;
      animation: spin 0.8s linear infinite;
      margin-bottom: 14px;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    .title { font-size: 14px; font-weight: 600; margin-bottom: 6px; }
    .subtitle { font-size: 11.5px; opacity: 0.7; max-width: 260px; line-height: 1.45; margin-bottom: 18px; }
    .action-btn {
      background: #0078d4;
      color: #ffffff;
      border: none;
      padding: 6px 16px;
      border-radius: 4px;
      font-size: 12px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .action-btn:hover { background: #0066b3; }
  </style>
</head>
<body>
  <div class="spinner"></div>
  <div class="title">Initializing MangaBar Engine…</div>
  <div class="subtitle">Waiting for web reader on port ${targetPort} to finish mounting. The page will auto-refresh once ready.</div>
  <button class="action-btn" onclick="location.reload()">
    <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" d="M8 3a5 5 0 1 0 4.546 2.914.5.5 0 0 1 .908-.417A6 6 0 1 1 8 2v1z"/><path d="M8 4.466V.534a.25.25 0 0 1 .41-.192l2.36 1.966c.12.1.12.284 0 .384L8.41 4.658A.25.25 0 0 1 8 4.466z"/></svg>
    <span>Refresh Now</span>
  </button>
  <script>
    let pollInterval = setInterval(() => {
      fetch('/')
        .then((r) => r.text())
        .then((txt) => {
          if ((txt.includes('<div id="root">') || txt.includes('<!doctype') || txt.includes('<html')) && !txt.includes('Endpoint GET / not found')) {
            clearInterval(pollInterval);
            location.reload();
          }
        })
        .catch(() => {});
    }, 1000);
  </script>
</body>
</html>`;
  }

  public stopProxyServer(): void {
    if (this.proxyServer) {
      try {
        this.proxyServer.close();
      } catch {}
      this.proxyServer = null;
      this.proxyPort = 0;
    }
  }

  private setState(newState: ServerState) {
    if (this.state === newState) return;
    this.state = newState;
    if (newState === 'RUNNING') {
      this.startWatchdog();
    } else {
      this.stopWatchdog();
    }
    this.stateChangeEmitter.fire(newState);
  }

  private startWatchdog(): void {
    this.stopWatchdog();
    this.watchdogTimer = setInterval(async () => {
      if (this.state === 'RUNNING') {
        const customUrl = this.configManager.getCustomServerUrl();
        const healthy = customUrl
          ? await this.testUrlReachable(customUrl)
          : await this.isServerHealthy(this.currentPort);
        if (!healthy) {
          // Double-check with a 2nd probe 1.5s later to prevent false positive drops
          await new Promise((r) => setTimeout(r, 1500));
          const retryHealthy = customUrl
            ? await this.testUrlReachable(customUrl)
            : await this.isServerHealthy(this.currentPort);
          if (!retryHealthy && this.state === 'RUNNING') {
            this.outputChannel.appendLine(
              `[MangaBar Watchdog] Server engine on port ${this.currentPort} is no longer responding. Updating state to STOPPED.`
            );
            this.setState('STOPPED');
          }
        }
      }
    }, 5000);
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  public setOfflineState(): void {
    if (this.state === 'RUNNING') {
      this.setState('STOPPED');
    }
  }

  public async testUrlReachable(urlStr: string): Promise<boolean> {
    try {
      return await new Promise<boolean>((resolve) => {
        const client = urlStr.startsWith('https') ? https : http;
        const req = client.get(urlStr, { timeout: 2500 }, (res) => {
          res.resume();
          resolve(res.statusCode !== undefined && res.statusCode < 500);
        });
        req.on('error', () => resolve(false));
        req.on('timeout', () => {
          req.destroy();
          resolve(false);
        });
      });
    } catch {
      return false;
    }
  }

  /**
   * Tests if MangaBar server's HTTP or GraphQL API is already alive and responding on a port.
   */
  public async getBackendVersion(port: number): Promise<string | null> {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/graphql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '{ aboutServer { version } }' }),
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) return null;
      const result = await response.json() as { data?: { aboutServer?: { version?: string } }; errors?: unknown[] };
      return result.errors?.length ? null : result.data?.aboutServer?.version ?? null;
    } catch { return null; }
  }

  public async isServerHealthy(port: number): Promise<boolean> {
    const endpoints = ['/', '/api/graphql', '/api/v1'];
    for (const ep of endpoints) {
      try {
        const ok = await new Promise<boolean>((resolve) => {
          const req = http.get(`http://127.0.0.1:${port}${ep}`, { timeout: 1500 }, (res) => {
            res.resume();
            resolve(res.statusCode !== undefined && (res.statusCode === 200 || res.statusCode === 302 || res.statusCode === 404));
          });
          req.on('error', () => resolve(false));
          req.on('timeout', () => {
            req.destroy();
            resolve(false);
          });
        });
        if (ok) return true;
      } catch {
        // continue
      }
    }
    return false;
  }

  private async isPortAvailable(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const tester = net
        .createServer()
        .once('error', () => resolve(false))
        .once('listening', () => {
          tester.once('close', () => resolve(true)).close();
        })
        .listen(port, '127.0.0.1');
    });
  }

  /**
   * Finds the PID listening on a given port on Windows/Unix asynchronously.
   */
  private async getListeningPid(port: number): Promise<number | null> {
    return new Promise((resolve) => {
      try {
        if (process.platform === 'win32') {
          child_process.exec(`netstat -ano | findstr :${port}`, { windowsHide: true }, (err, stdout) => {
            if (err || !stdout) return resolve(null);
            const lines = stdout.split('\n');
            for (const line of lines) {
              if (line.includes('LISTENING')) {
                const parts = line.trim().split(/\s+/);
                const pid = parseInt(parts[parts.length - 1], 10);
                if (!isNaN(pid) && pid > 0) {
                  return resolve(pid);
                }
              }
            }
            resolve(null);
          });
        } else {
          child_process.exec(`lsof -ti :${port}`, (err, stdout) => {
            if (err || !stdout) return resolve(null);
            const pid = parseInt(stdout.trim(), 10);
            resolve(!isNaN(pid) && pid > 0 ? pid : null);
          });
        }
      } catch {
        resolve(null);
      }
    });
  }

  private isPidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Forcefully kills a process by PID and awaits its termination asynchronously.
   */
  private async forceKillPid(pid: number): Promise<void> {
    await new Promise<void>((resolve) => {
      try {
        if (process.platform === 'win32') {
          child_process.exec(`taskkill /F /T /PID ${pid}`, { windowsHide: true }, () => resolve());
        } else {
          process.kill(-pid, 'SIGKILL');
          resolve();
        }
      } catch {
        resolve();
      }
    });

    const start = Date.now();
    while (Date.now() - start < 3000) {
      if (!this.isPidAlive(pid)) {
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /**
   * Kills any process holding the specified port and awaits clearance.
   */
  private async killProcessOnPort(port: number): Promise<void> {
    const pid = await this.getListeningPid(port);
    if (pid) {
      this.outputChannel.appendLine(`[MangaBar] Terminating process (PID: ${pid}) holding port ${port}...`);
      await this.forceKillPid(pid);
    }
  }

  /**
   * Tails the application.log file created by Suwayomi logback so users see
   * DB migration and server startup progress in real time in the output window.
   */
  private startLogTailing(dataDir: string): void {
    this.stopLogTailing();
    const logFile = path.join(dataDir, 'logs', 'application.log');
    this.logTailBytesRead = 0;
    if (fs.existsSync(logFile)) {
      try {
        this.logTailBytesRead = fs.statSync(logFile).size;
      } catch {}
    }

    this.logTailInterval = setInterval(() => {
      try {
        if (!fs.existsSync(logFile)) return;
        const stat = fs.statSync(logFile);
        if (stat.size > this.logTailBytesRead) {
          const stream = fs.createReadStream(logFile, {
            start: this.logTailBytesRead,
            end: stat.size,
            encoding: 'utf8',
          });
          this.logTailBytesRead = stat.size;
          stream.on('data', (chunk) => {
            const text = this.sanitizeLogOutput(chunk.toString());
            if (text) {
              this.outputChannel.append(text);
              if (this.state === 'STARTING') {
                if (text.includes('Running migrations') || text.includes('HikariDataSource') || text.includes('database')) {
                  this.setStartupProgress(3, 'Database Migration', 'Migrating database tables & schema...', 75);
                } else if (text.includes('Starting Javalin') || text.includes('Static file handler') || text.includes('Serving SPA') || text.includes('WebUI')) {
                  this.setStartupProgress(4, 'Mounting Web Reader', 'Extracting and mounting WebUI reader...', 90);
                }
              }
            }
          });
        }
      } catch {}
    }, 250);
  }

  private stopLogTailing(): void {
    if (this.logTailInterval) {
      clearInterval(this.logTailInterval);
      this.logTailInterval = null;
    }
  }

  private printMangaBarBanner(): void {
    const banner = [
      '========================================================================',
      ' __  __                         ____             ',
      '|  \\/  | __ _ _ __   __ _  __ _| __ )  __ _ _ __ ',
      '| |\\/| |/ _` | \'_ \\ / _` |/ _` |  _ \\ / _` | \'__|',
      '| |  | | (_| | | | | (_| | (_| | |_) | (_| | |   ',
      '|_|  |_|\\__,_|_| |_|\\__, |\\__,_|____/ \\__,_|_|   ',
      '                    |___/                        ',
      'MangaBar Server Engine v0.2.4 • High-Performance Manga Server',
      '========================================================================',
    ].join('\n');
    this.outputChannel.appendLine(banner);
  }

  private sanitizeLogOutput(text: string): string {
    if (!text) return text;

    const lines = text.split('\n');
    const filteredLines: string[] = [];

    for (const line of lines) {
      // Filter out ASCII art lines from upstream server banner
      if (
        /(\/ __|_|\\__ \\|\|___\/|\/__\/|\/ _ \\|suwayomi-server|tachidesk-server)/i.test(line) &&
        !line.includes('MangaBar')
      ) {
        continue;
      }

      // Rebrand string tokens
      const sanitized = line
        .replace(/Suwayomi-Server/gi, 'MangaBar Engine')
        .replace(/Suwayomi Server/gi, 'MangaBar Server')
        .replace(/Suwayomi-WebUI/gi, 'MangaBar WebUI')
        .replace(/Suwayomi/gi, 'MangaBar')
        .replace(/Tachidesk/gi, 'MangaBar Core')
        .replace(/Tachiyomi/gi, 'MangaBar')
        .replace(/suwayomi\.tachidesk/gi, 'mangabar.engine')
        .replace(/\[Mihon\]/gi, '[MangaBar]')
        .replace(/\[Mihon Error\]/gi, '[MangaBar Error]')
        .replace(/Mihon/gi, 'MangaBar');

      filteredLines.push(sanitized);
    }

    return filteredLines.join('\n');
  }

  public async startServer(): Promise<boolean> {
    this.clearLastErrorDetail();
    if (this.state === 'RUNNING' && this.childProcess) {
      return true;
    }
    if (this.startingPromise) {
      this.outputChannel.appendLine('[MangaBar] Server startup already in progress. Waiting for active startup attempt...');
      return this.startingPromise;
    }
    this.startingPromise = this._internalStartServer();
    try {
      return await this.startingPromise;
    } finally {
      this.startingPromise = null;
    }
  }

  private async _internalStartServer(): Promise<boolean> {
    if (this.state === 'RUNNING' && this.childProcess) {
      return true;
    }

    // STEP 0: Check if a custom server URL is configured
    const customUrl = this.configManager.getCustomServerUrl();
    if (customUrl) {
      this.outputChannel.appendLine(`[MangaBar] Checking custom server URL: ${customUrl}`);
      const isReachable = await this.testUrlReachable(customUrl);
      if (isReachable) {
        this.outputChannel.appendLine(`[MangaBar] Custom server is responsive. Connecting directly.`);
        await this.startProxyServer();
        this.setState('RUNNING');
        return true;
      } else {
        this.outputChannel.appendLine(`[MangaBar] Custom server at ${customUrl} is not responding.`);
        vscode.window.showErrorMessage(
          `MangaBar could not reach server at ${customUrl}. Check that the external server is running, or clear customServerUrl in settings.`
        );
        this.setState('ERROR');
        return false;
      }
    }

    const defaultPort = this.configManager.getConfiguredPort();
    this.currentPort = defaultPort;

    // STEP 1: Check if an active server is already running on the configured port
    const alreadyHealthy = await this.isServerHealthy(this.currentPort);
    if (alreadyHealthy) {
      // An already running server may belong to the previous version. Do not kill it or silently reuse it.
      const version = await this.getBackendVersion(this.currentPort);
      if (version?.replace(/^v/, '') !== SERVER_VERSION.slice(1)) {
        this.setState('ERROR');
        this.lastErrorDetail = 'Another or older server is already running. Stop it in the previous MangaBar installation, then retry, or configure a custom server URL.';
        vscode.window.showErrorMessage(this.lastErrorDetail);
        return false;
      }
      this.outputChannel.appendLine(
        `[MangaBar] Found existing active MangaBar server on port ${this.currentPort}. Connecting directly.`
      );
      await this.startProxyServer();
      this.setState('RUNNING');
      return true;
    }

    // STEP 2: If port is occupied by an unresponsive process or lingering zombie, clean it up
    const available = await this.isPortAvailable(this.currentPort);
    if (!available) {
      this.outputChannel.appendLine(
        `[MangaBar] Port ${this.currentPort} is busy. Checking for lingering zombie processes...`
      );
      await this.killProcessOnPort(this.currentPort);
      await new Promise((r) => setTimeout(r, 1200));

      // Re-verify port availability
      const rechecked = await this.isPortAvailable(this.currentPort);
      if (!rechecked) {
        this.setState('ERROR');
        vscode.window.showErrorMessage(
          `Port ${this.currentPort} is occupied by another application and could not be freed.`
        );
        return false;
      }
    }

    this.setState('STARTING');
    this.setStartupProgress(1, 'Verifying Environment', 'Checking network ports & local resources...', 10);

    const extensionRoot = this.context.extensionPath;
    const workspaceRoot = this.configManager.getWorkspaceRoot();

    // STEP 3: Verify server jar is present (with user confirmation & custom server option)
    this.setStartupProgress(2, 'Verifying Server Engine', 'Checking server JAR binary...', 20);
    if (!isServerJarInstalled(extensionRoot, workspaceRoot)) {
      const choice = await vscode.window.showInformationMessage(
        'MangaBar requires the server engine binary (approximately 183 MB / 175 MiB). Would you like to automatically download it, or connect to an existing server?',
        { modal: true },
        'Download & Setup',
        'Use Custom Server URL',
        'Cancel'
      );

      if (choice === 'Use Custom Server URL') {
        const input = await vscode.window.showInputBox({
          prompt: 'Enter MangaBar server URL (e.g. http://127.0.0.1:4567 or remote host)',
          placeHolder: 'http://127.0.0.1:4567',
          value: 'http://127.0.0.1:4567',
        });
        if (input && input.trim()) {
          await this.configManager.setCustomServerUrl(input.trim());
          this.outputChannel.appendLine(`[MangaBar] Configured custom server URL: ${input.trim()}`);
          await this.startProxyServer();
          this.setState('RUNNING');
          return true;
        }
        this.setState('STOPPED');
        return false;
      }

      if (choice !== 'Download & Setup') {
        this.setState('STOPPED');
        return false;
      }

      this.setState('STARTING');
      this.outputChannel.appendLine('[MangaBar] Server binary missing. Starting download...');
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'Downloading MangaBar Server Engine...',
            cancellable: false,
          },
          async (progress) => {
            let lastPercent = 0;
            await ensureServerJar(
              extensionRoot,
              workspaceRoot,
              (percent, downMB, totalMB) => {
                const increment = percent - lastPercent;
                lastPercent = percent;
                progress.report({
                  increment,
                  message: `${downMB} MB / ${totalMB} MB (${percent}%)`,
                });
                this.setStartupProgress(
                  2,
                  'Downloading Server Engine',
                  `Downloading engine binary: ${downMB} MB / ${totalMB} MB (${percent}%)`,
                  Math.round(20 + percent * 0.25),
                  { downloadedMB: downMB, totalMB, percent }
                );
              },
              this.configManager.getServerDownloadUrl()
            );
          }
        );
        this.outputChannel.appendLine('[MangaBar] Binary downloaded successfully.');
      } catch (err: any) {
        this.setState('ERROR');
        const isNet = /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|getaddrinfo|network|status code 404/i.test(err.message || '');
        this.lastErrorDetail = isNet
          ? 'Internet connection required for initial setup. Please connect to Wi-Fi/Internet and click Retry Launch.'
          : `Failed to download MangaBar server engine: ${err.message}`;
        vscode.window.showErrorMessage(this.lastErrorDetail);
        this.outputChannel.appendLine(`[MangaBar Error] ${this.lastErrorDetail}`);
        return false;
      }
    }
    this.setStartupProgress(2, 'Server Engine Ready', 'Server binary verified.', 40);

    // STEP 4: Resolve Java runtime
    this.setStartupProgress(1, 'Resolving Java Runtime', 'Locating Java 21 environment...', 42);
    let javaCmd = 'java';
    try {
      javaCmd = await resolveJavaExecutable(extensionRoot, workspaceRoot, (percent, downMB, totalMB) => {
        this.outputChannel.appendLine(`[MangaBar] Downloading Java runtime: ${downMB}/${totalMB} MB (${percent}%)`);
        this.setStartupProgress(
          1,
          'Downloading Java Runtime',
          `Downloading portable JRE 21: ${downMB} MB / ${totalMB} MB (${percent}%)`,
          Math.round(10 + percent * 0.3),
          { downloadedMB: downMB, totalMB, percent }
        );
      });
      this.outputChannel.appendLine(`[MangaBar] Using Java runtime: ${javaCmd}`);
      this.setStartupProgress(1, 'Java Runtime Ready', `Using Java: ${path.basename(javaCmd)}`, 50);
    } catch (javaErr: any) {
      this.outputChannel.appendLine(`[MangaBar] Java resolution notice: ${javaErr.message}`);
      const isNet = /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|getaddrinfo|network/i.test(javaErr.message || '');
      if (isNet) {
        this.lastErrorDetail = 'Internet connection required to download Java 21 runtime. Please connect to Wi-Fi/Internet and click Retry Launch.';
      }
      this.setState('ERROR');
      this.lastErrorDetail = this.lastErrorDetail || 'A patched Java runtime is required (Java 21.0.13.1+ or Java 25+). Install it and retry setup.';
      vscode.window.showErrorMessage(this.lastErrorDetail);
      return false;
    }

    const rawJarPath = getServerJarPath(extensionRoot, workspaceRoot);
    if (!verifyServerJar(rawJarPath)) {
      this.setState('ERROR');
      this.lastErrorDetail = 'Server engine integrity verification failed. Retry setup to download a verified copy.';
      vscode.window.showErrorMessage(this.lastErrorDetail);
      return false;
    }
    const jarPath = toSafePath(rawJarPath);

    // Prepare data directory and config
    const rawDataDir = this.configManager.prepareDataDirectory(this.currentPort);
    const dataDir = toSafePath(rawDataDir);

    this.printMangaBarBanner();
    this.outputChannel.appendLine(`[MangaBar] Launching server on port ${this.currentPort}...`);
    this.outputChannel.appendLine(`[MangaBar] Data directory: ${dataDir}`);

    this.setState('STARTING');
    this.setStartupProgress(3, 'Launching Server Process', `Spawning server daemon on port ${this.currentPort}...`, 55);

    const javaArgs = [
      '-Xmx192m',
      '-Xms32m',
      '-XX:+UseSerialGC',
      '-XX:TieredStopAtLevel=1',
      '-XX:MinHeapFreeRatio=10',
      '-XX:MaxHeapFreeRatio=20',
      '-XX:MaxMetaspaceSize=96m',
      '-XX:+UseCompressedOops',
      '-XX:+UseCompressedClassPointers',
      '--add-opens=java.base/java.lang=ALL-UNNAMED',
      '--add-opens=java.base/java.util=ALL-UNNAMED',
      '--add-opens=java.base/java.lang.reflect=ALL-UNNAMED',
      '-Djava.awt.headless=true',
      `-Dconfig.file=${toSafePath(path.join(dataDir, 'server.conf'))}`,
      `-Dsuwayomi.tachidesk.config.server.rootDir=${dataDir}`,
      `-Dsuwayomi.tachidesk.config.server.port=${this.currentPort}`,
      '-Dsuwayomi.tachidesk.config.server.ip=127.0.0.1',
      '-Dsuwayomi.tachidesk.config.server.initialOpenInBrowserEnabled=false',
      '-Dsuwayomi.tachidesk.config.server.systemTrayEnabled=false',
      '-Dsuwayomi.tachidesk.config.server.kcefEnabled=false',
      '-Dsuwayomi.tachidesk.config.server.webUIInterface=BROWSER',
      '-Dsuwayomi.tachidesk.config.server.webUIChannel=BUNDLED',
      '-Dsuwayomi.tachidesk.config.server.webUIUpdateCheckInterval=0.0',
      '-Dsuwayomi.tachidesk.config.server.globalUpdateInterval=0.0',
    ];

    const patchedClasses = getPatchedClassesDir(extensionRoot, workspaceRoot);
    if (patchedClasses) {
      const safePatched = toSafePath(patchedClasses);
      this.outputChannel.appendLine(`[MangaBar] Applying engine startup hotfix classes: ${safePatched}`);
      javaArgs.push(
        '-cp',
        `${safePatched}${path.delimiter}${jarPath}`,
        'suwayomi.tachidesk.MainKt'
      );
    } else {
      javaArgs.push('-jar', jarPath);
    }

    let lastErrorOutput = '';
    let processExitedEarly = false;
    let exitCodeResult: number | null = null;

    try {
      const launchCwd = fs.existsSync(dataDir) ? dataDir : path.dirname(jarPath);
      this.childProcess = child_process.spawn(javaCmd, javaArgs, {
        cwd: launchCwd,
        windowsHide: true,
      });

      this.startLogTailing(dataDir);

      const inspectProgress = (txt: string) => {
        if (this.state !== 'STARTING') return;
        if (txt.includes('Running migrations') || txt.includes('HikariDataSource') || txt.includes('database')) {
          this.setStartupProgress(3, 'Database Migration', 'Migrating database tables & schema...', 75);
        } else if (txt.includes('Starting Javalin') || txt.includes('Static file handler') || txt.includes('Serving SPA') || txt.includes('WebUI')) {
          this.setStartupProgress(4, 'Mounting Web Reader', 'Extracting and mounting WebUI reader...', 90);
        }
      };

      this.childProcess.stdout?.on('data', (data) => {
        const text = this.sanitizeLogOutput(data.toString());
        if (text) {
          this.outputChannel.append(text);
          inspectProgress(text);
        }
      });

      this.childProcess.stderr?.on('data', (data) => {
        const raw = data.toString();
        lastErrorOutput += raw;
        const text = this.sanitizeLogOutput(raw);
        if (text) {
          this.outputChannel.append(text);
          inspectProgress(text);
        }
      });

      this.childProcess.on('exit', (code, signal) => {
        this.outputChannel.appendLine(
          `[MangaBar] Process exited with code: ${code}, signal: ${signal}`
        );
        this.stopLogTailing();
        this.currentStartupProgress = null;
        processExitedEarly = true;
        exitCodeResult = code;
        this.childProcess = null;
        if (this.state === 'STARTING') {
          this.setState('ERROR');
        } else {
          this.setState('STOPPED');
        }
      });

      this.childProcess.on('error', (err) => {
        this.outputChannel.appendLine(`[MangaBar] Process spawn error: ${err.message}`);
        this.stopLogTailing();
        this.currentStartupProgress = null;
        this.setState('ERROR');
        if (!this.lastErrorDetail) {
          if (err.message.includes('ENOENT') || err.message.includes('not found')) {
            this.lastErrorDetail = 'Java 21 runtime not found. Connect to the internet to download portable Java or install Java 21.';
          } else {
            this.lastErrorDetail = `Failed to launch MangaBar Server Engine: ${err.message}`;
          }
        }
        vscode.window.showErrorMessage(this.lastErrorDetail);
      });
    } catch (err: any) {
      this.currentStartupProgress = null;
      this.setState('ERROR');
      if (!this.lastErrorDetail) {
        this.lastErrorDetail = `Failed to spawn server process: ${err.message}`;
      }
      vscode.window.showErrorMessage(this.lastErrorDetail);
      return false;
    }

    // Healthcheck polling with early exit detection (up to 90s for first-run migrations)
    const ready = await this.pollHealthcheck(
      90000,
      () => processExitedEarly,
      () => exitCodeResult,
      () => lastErrorOutput
    );

    if (ready) {
      this.setStartupProgress(4, 'Server Ready', 'Web Reader mounted successfully.', 100);
      await this.startProxyServer();
      this.setState('RUNNING');
      this.resetIdleTimer();
      this.outputChannel.appendLine(`[MangaBar] Server is READY at ${this.getServerUrl()}`);
      return true;
    } else {
      this.currentStartupProgress = null;
      this.outputChannel.appendLine(
        '[MangaBar Error] Server startup failed or timed out. Force-terminating process to release database locks...'
      );
      this.stopLogTailing();
      if (this.childProcess) {
        const pid = this.childProcess.pid;
        if (pid) {
          await this.forceKillPid(pid);
        }
        this.childProcess = null;
      }
      await this.killProcessOnPort(this.currentPort);
      this.setState('ERROR');
      return false;
    }
  }

  private async pollHealthcheck(
    timeoutMs: number,
    hasExited: () => boolean,
    getExitCode: () => number | null,
    getLastError: () => string
  ): Promise<boolean> {
    const startTime = Date.now();
    const rawUrl = this.getRawServerUrl();

    let lastProgressLog = 0;
    while (Date.now() - startTime < timeoutMs) {
      // Early exit detection: don't hang if process died
      if (hasExited()) {
        const code = getExitCode();
        const errDetails = getLastError().split('\n').filter(Boolean).slice(-2).join(' ') || 'Process exited prematurely.';
        this.outputChannel.appendLine(`[MangaBar] Server process terminated during startup (exit code: ${code}): ${errDetails}`);
        vscode.window.showErrorMessage(`MangaBar Server failed to start (exit code ${code}): ${errDetails}`);
        return false;
      }

      const elapsed = Math.floor((Date.now() - startTime) / 1000);
      if (elapsed > 0 && elapsed % 10 === 0 && Date.now() - lastProgressLog > 5000) {
        lastProgressLog = Date.now();
        this.outputChannel.appendLine(`[MangaBar] Engine initializing & database migrating... (${elapsed}s elapsed)`);
        this.setStartupProgress(3, 'Engine Initializing', `Database migrating (${elapsed}s elapsed)...`, Math.min(88, 65 + elapsed));
      }

      // 1. Primary check: WebUI root must return 200 and serve HTML (not Javalin 404 "Endpoint GET / not found")
      try {
        const isWebUIReady = await new Promise<boolean>((resolve) => {
          const req = http.get(`${rawUrl}/`, { timeout: 2000 }, (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => (data += chunk));
            res.on('end', () => {
              const isHtml =
                (res.statusCode === 200 || res.statusCode === 302) &&
                (data.includes('<html') || data.includes('<!doctype') || data.includes('<div id="root">')) &&
                !data.includes('Endpoint GET / not found');
              resolve(isHtml);
            });
          });
          req.on('error', () => resolve(false));
          req.on('timeout', () => {
            req.destroy();
            resolve(false);
          });
        });

        if (isWebUIReady) {
          return true;
        }
      } catch {
        // continue polling
      }

      // 2. Fallback: check the actual pinned engine through its supported GraphQL API.
      if (elapsed >= 45 && (await this.getBackendVersion(this.currentPort))?.replace(/^v/, '') === SERVER_VERSION.slice(1)) {
        return true;
      }

      await new Promise((r) => setTimeout(r, 1000));
    }

    vscode.window.showErrorMessage('MangaBar Server failed to become responsive within timeout.');
    return false;
  }

  public async stopServer(): Promise<void> {
    this.stopLogTailing();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const port = this.currentPort;
    this.outputChannel.appendLine(`[MangaBar] Stopping server on port ${port}...`);

    if (this.childProcess) {
      const pid = this.childProcess.pid;
      if (pid) {
        await this.forceKillPid(pid);
      }
      this.childProcess = null;
    }

    // Also check and kill any remaining process holding the port
    await this.killProcessOnPort(port);

    // Await port release
    const start = Date.now();
    while (Date.now() - start < 3000) {
      const isFree = await this.isPortAvailable(port);
      if (isFree) {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    this.currentStartupProgress = null;
    this.stopProxyServer();
    this.setState('STOPPED');
    this.outputChannel.appendLine('[MangaBar] Server stopped cleanly and port released.');
  }

  /**
   * Safely restarts the MangaBar server engine backend with proper lock and port clearance.
   */
  public async restartServer(): Promise<boolean> {
    this.outputChannel.appendLine('[MangaBar] Initiating safe server restart...');
    this.setState('STARTING');

    // Step 1: Cleanly stop existing server and await process termination
    await this.stopServer();

    // Step 2: Cooldown to allow OS file handles and H2 database lock (server.mv.db) to release
    this.outputChannel.appendLine('[MangaBar] Releasing database locks and network sockets...');
    await new Promise((r) => setTimeout(r, 1500));

    // Step 3: Re-verify port availability; force-kill any lingering zombie if needed
    let available = await this.isPortAvailable(this.currentPort);
    if (!available) {
      this.outputChannel.appendLine(
        `[MangaBar] Port ${this.currentPort} still busy after stop. Cleaning up lingering process...`
      );
      await this.killProcessOnPort(this.currentPort);
      await new Promise((r) => setTimeout(r, 1000));
      available = await this.isPortAvailable(this.currentPort);
    }

    this.setState('STOPPED');

    // Step 4: Start fresh server instance
    const success = await this.startServer();
    if (!success) {
      // If first attempt failed (e.g. slight lock contention), retry once more after 2s
      this.outputChannel.appendLine(
        '[MangaBar] First restart attempt did not succeed. Retrying once after clearing locks...'
      );
      await this.stopServer();
      await new Promise((r) => setTimeout(r, 2000));
      return await this.startServer();
    }
    return success;
  }

  public dispose() {
    this.stopWatchdog();
    this.stopProxyServer();
    this.stopServer();
    this.outputChannel.dispose();
    this.stateChangeEmitter.dispose();
    this.startupProgressEmitter.dispose();
  }
}
