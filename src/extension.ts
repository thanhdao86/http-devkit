import * as vscode from 'vscode';
import { type ConnectRequest, Controller } from './Controller';

const showError = (e: unknown) => void vscode.window.showErrorMessage(`HTTP DevKit: ${(e as Error).message}`);

let controller: Controller | undefined;

export function activate(ctx: vscode.ExtensionContext) {
  controller = new Controller(ctx);
  ctx.subscriptions.push(
    controller,
    vscode.commands.registerCommand('devproxy.open', () => controller!.open()),
    vscode.commands.registerCommand('devproxy.start', () => controller!.startProxy()),
    vscode.commands.registerCommand('devproxy.stop', () => controller!.stopProxy()),
    vscode.commands.registerCommand('devproxy.exportCa', () => controller!.exportCa()),
    vscode.commands.registerCommand('devproxy.toggleScreen', () => controller!.toggleScreen()),
    vscode.commands.registerCommand('devproxy.clearAllDeviceProxies', () => controller!.clearAllDeviceProxies()),
    vscode.commands.registerCommand('devproxy.connectDevice', (args?: ConnectRequest) =>
      (args?.serial ? controller!.connectWith(args) : controller!.connectDevicePrompt()).catch(showError),
    ),
    vscode.commands.registerCommand('devproxy.launchChrome', async () => {
      const url = await vscode.window.showInputBox({
        title: 'HTTP DevKit: open Chrome through the proxy',
        prompt: 'URL to open (optional)',
        placeHolder: 'https://example.com',
      });
      if (url !== undefined) await controller!.launchChrome(url).catch(showError);
    }),
    vscode.window.registerUriHandler({ handleUri: (uri) => controller!.handleUri(uri).catch(showError) }),
  );
}

/** Always restore the devices' proxy setting, otherwise they lose network access. */
export async function deactivate() {
  await controller?.shutdown();
  controller = undefined;
}
