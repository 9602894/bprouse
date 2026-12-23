// src/main/ipc/playerIjkIpc.ts
import { ipcMain, BrowserWindow } from 'electron';
import { IjkPlayerController } from '../player/IjkPlayerController';
import type { Bounds } from '../player/ijkNative';

let controller: IjkPlayerController | null = null;

export function registerIjkPlayerIpc(): void {
  ipcMain.handle(
    'player:ijk:create',
    async (
      event,
      options: { url: string; bounds: Bounds }
    ) => {
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window) throw new Error('No BrowserWindow found');

      controller?.stop();

      controller = new IjkPlayerController({
        url: options.url,
        window,
        bounds: options.bounds,
      });
      controller.start();
      return true;
    }
  );

  ipcMain.handle('player:ijk:command', async (_event, cmd: string) => {
    controller?.command(cmd);
    return true;
  });

  ipcMain.handle(
    'player:ijk:updateBounds',
    async (_event, bounds: Bounds) => {
      controller?.updateBounds(bounds);
      return true;
    }
  );

  ipcMain.handle('player:ijk:destroy', async () => {
    controller?.stop();
    controller = null;
    return true;
  });
}
