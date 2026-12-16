import * as vscode from 'vscode';
import { ServerManager } from './serverManager';
import { ConfigManager } from './configManager';
import { SidebarProvider } from './sidebarProvider';
import { ReaderPanel } from './readerPanel';
import { RELEASE_API, RELEASE_PAGE, newerStableRelease } from './managedUpdates';

let serverManager: ServerManager | undefined;

export function activate(context: vscode.ExtensionContext) {
  let updateCheckRunning = false;
  const checkForUpdates = async (manual: boolean) => {
    if (updateCheckRunning) return;
    const lastCheck = context.globalState.get<number>('mangabar.lastUpdateCheck', 0);
    if (!manual && Date.now() - lastCheck < 24 * 60 * 60 * 1000) return;
    updateCheckRunning = true;
    try {
      await context.globalState.update('mangabar.lastUpdateCheck', Date.now());
      const response = await fetch(RELEASE_API, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'MangaBar' },
        redirect: 'error', signal: AbortSignal.timeout(10000)
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const version = newerStableRelease(context.extension.packageJSON.version, await response.json());
      if (!version) {
        if (manual) vscode.window.showInformationMessage('MangaBar: no newer published stable VSIX was found.');
        return;
      }
      const notified = context.globalState.get<string>('mangabar.lastNotifiedVersion');
      if (!manual && notified === version) return;
      await context.globalState.update('mangabar.lastNotifiedVersion', version);
      const choice = await vscode.window.showInformationMessage(
        'MangaBar ' + version + ' is available. Update through your IDE or the official MangaBar release. Back up your library before upgrading.',
        'Open Extensions', 'View Release', 'Later'
      );
      if (choice === 'Open Extensions') await vscode.commands.executeCommand('workbench.extensions.search', '@id:j-a-y-e-s-h.mangabar');
      if (choice === 'View Release') await vscode.env.openExternal(vscode.Uri.parse(RELEASE_PAGE));
    } catch (err) {
      if (manual) vscode.window.showWarningMessage('MangaBar could not check for updates. Try again later. ' + String(err));
    } finally { updateCheckRunning = false; }
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('mangabar.checkForUpdates', () => checkForUpdates(true)),
    vscode.commands.registerCommand('mangabar.openSourceComponents', async () => {
      const choice = await vscode.window.showInformationMessage(
        'MangaBar is an IDE client powered by Suwayomi-Server and Suwayomi-WebUI (MPL-2.0). MangaBar is not affiliated with those projects.',
        'Component Licenses'
      );
      if (choice === 'Component Licenses') await vscode.env.openExternal(vscode.Uri.parse('https://github.com/j-a-y-e-s-h/mangabar/blob/main/THIRD_PARTY_NOTICES.md'));
    })
  );
  if (vscode.workspace.getConfiguration('mangabar').get<boolean>('checkForUpdates', true)) {
    void checkForUpdates(false);
  }
  const configManager = new ConfigManager(context);
  serverManager = new ServerManager(context, configManager);

  const sidebarProvider = new SidebarProvider(context.extensionUri, serverManager, configManager);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SidebarProvider.viewType, sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  // Status Bar Item
  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBarItem.command = 'mangabar.toggleReader';
  statusBarItem.tooltip = 'MangaBar Reader: Click to Toggle (Ctrl+Alt+M)';
  context.subscriptions.push(statusBarItem);

  const updateStatusBar = () => {
    if (!serverManager) return;
    const state = serverManager.getState();
    const port = serverManager.getPort();

    switch (state) {
      case 'RUNNING':
        statusBarItem.text = `$(book) MangaBar :${port}`;
        statusBarItem.tooltip = `MangaBar Server Running on port ${port}. Click to toggle reader (Ctrl+Alt+M).`;
        statusBarItem.backgroundColor = undefined;
        break;
      case 'STARTING':
        statusBarItem.text = `$(sync~spin) MangaBar`;
        statusBarItem.tooltip = 'MangaBar Server Starting...';
        statusBarItem.backgroundColor = undefined;
        break;
      case 'ERROR':
        statusBarItem.text = `$(warning) MangaBar Error`;
        statusBarItem.tooltip = 'MangaBar Server encountered an error. Click to restart.';
        statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
        break;
      case 'STOPPED':
      default:
        statusBarItem.text = `$(book) MangaBar`;
        statusBarItem.tooltip = 'MangaBar Server Stopped. Click to start & open.';
        statusBarItem.backgroundColor = undefined;
        break;
    }
    statusBarItem.show();
  };

  serverManager.onDidChangeState(() => {
    updateStatusBar();
  });
  updateStatusBar();

  // Primary MangaBar Commands
  context.subscriptions.push(
    vscode.commands.registerCommand('mangabar.toggleReader', async () => {
      if (!serverManager) return;
      if (serverManager.getState() === 'STOPPED') {
        vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'MangaBar: Starting Server...',
            cancellable: false,
          },
          async () => {
            await serverManager.startServer();
          }
        );
      }
      await ReaderPanel.toggle(context.extensionUri, serverManager);
    }),

    vscode.commands.registerCommand('mangabar.toggleSidebar', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.mangabar-sidebar');
    }),

    vscode.commands.registerCommand('mangabar.toggleSideBarLocation', async () => {
      const currentLocation = configManager.getSideBarLocation();
      const newLocation = currentLocation === 'left' ? 'right' : 'left';
      await configManager.setSideBarLocation(newLocation);

      // Ensure the target side bar is visible
      if (newLocation === 'right') {
        try {
          await vscode.commands.executeCommand('workbench.action.toggleAuxiliaryBar');
        } catch {}
      }

      if (newLocation === 'right') {
        vscode.window.showInformationMessage(
          'MangaBar moved to Right Side Bar. If it did not move, drag the book icon in the Activity Bar to the right panel.',
          'Got it'
        );
      } else {
        vscode.window.showInformationMessage(
          'MangaBar moved to Left Activity Bar. If it did not move, drag the book icon to the left Activity Bar.',
          'Got it'
        );
      }
    }),

    vscode.commands.registerCommand('mangabar.openReader', async () => {
      if (!serverManager) return;
      await ReaderPanel.createOrShow(context.extensionUri, serverManager);
    }),

    vscode.commands.registerCommand('mangabar.startServer', async () => {
      if (!serverManager) return;
      await serverManager.startServer();
    }),

    vscode.commands.registerCommand('mangabar.stopServer', async () => {
      if (!serverManager) return;
      await serverManager.stopServer();
    }),

    vscode.commands.registerCommand('mangabar.reloadView', () => {
      sidebarProvider.reloadView();
      if (ReaderPanel.currentPanel) {
        ReaderPanel.currentPanel.reload();
      }
      vscode.window.setStatusBarMessage('$(refresh) MangaBar views reloaded', 2000);
    }),

    vscode.commands.registerCommand('mangabar.restartServer', async () => {
      if (!serverManager) return;
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'MangaBar: Restarting Server...',
          cancellable: false,
        },
        async (progress) => {
          if (!serverManager) return;
          progress.report({ message: 'Releasing locks & terminating process...' });
          const success = await serverManager.restartServer();
          sidebarProvider.reloadView();
          if (ReaderPanel.currentPanel) {
            ReaderPanel.currentPanel.reload();
          }
          if (success) {
            vscode.window.showInformationMessage('MangaBar Server restarted successfully.');
          }
        }
      );
    }),

    vscode.commands.registerCommand('mangabar.openWebBrowser', async () => {
      if (!serverManager) return;
      if (serverManager.getState() !== 'RUNNING') {
        vscode.window.showInformationMessage('Start MangaBar before opening its reader in your browser.');
        return;
      }
      await vscode.env.openExternal(vscode.Uri.parse(serverManager.getServerUrl()));
    }),

    vscode.commands.registerCommand('mangabar.configureStorage', async () => {
      const selectedFolder = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: 'Select Storage Folder for MangaBar',
      });

      if (selectedFolder && selectedFolder.length > 0) {
        const folderPath = selectedFolder[0].fsPath;
        await configManager.setCustomDataDirectory(folderPath);
        vscode.window.showInformationMessage(`MangaBar storage directory set to: ${folderPath}`);
        if (serverManager && serverManager.getState() === 'RUNNING') {
          const restart = await vscode.window.showInformationMessage(
            'Restart server now to apply new storage folder?',
            'Restart',
            'Later'
          );
          if (restart === 'Restart') {
            await serverManager.restartServer();
          }
        }
      }
    }),

    vscode.commands.registerCommand('mangabar.configureSleepTimeout', async () => {
      const current = configManager.getIdleSleepTimeoutMinutes();
      const input = await vscode.window.showInputBox({
        title: 'MangaBar: Configure Auto-Sleep Timeout',
        prompt: 'Enter minutes of idle inactivity before server sleeps to save RAM (0 to disable). Server will never sleep while Reader tab or Sidebar is open.',
        value: current.toString(),
        validateInput: (val) => {
          const num = parseInt(val, 10);
          if (isNaN(num) || num < 0) {
            return 'Please enter a valid non-negative number (e.g. 5, 10, 15, or 0 to keep server running continuously).';
          }
          return null;
        },
      });

      if (input !== undefined) {
        const minutes = parseInt(input, 10);
        await configManager.setIdleSleepTimeoutMinutes(minutes);
        if (serverManager) {
          serverManager.resetIdleTimer();
        }
        if (minutes === 0) {
          vscode.window.showInformationMessage('MangaBar: Auto-sleep disabled. Server will remain running while IDE is open.');
        } else {
          vscode.window.showInformationMessage(`MangaBar: Auto-sleep timeout set to ${minutes} minutes of inactivity.`);
        }
      }
    })
  );


}

export async function deactivate() {
  if (serverManager) {
    await serverManager.stopServer();
    serverManager.dispose();
  }
}
