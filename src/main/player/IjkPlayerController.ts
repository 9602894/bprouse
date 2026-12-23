// src/main/player/IjkPlayerController.ts
import { spawn, ChildProcess } from 'node:child_process';
import path from 'node:path';
import { BrowserWindow } from 'electron';
import {
  embedIjkWindow,
  updateIjkBounds,
  sendIjkKey,
  findIjkWindowByTitle,
  type Bounds,
} from './ijkNative';

export interface IjkPlayerOptions {
  url: string;
  window: BrowserWindow;
  bounds: Bounds;
  extraArgs?: string[];
}

export class IjkPlayerController {
  private process: ChildProcess | null = null;
  private ijkHwnd: Buffer | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private window: BrowserWindow;

  constructor(private options: IjkPlayerOptions) {
    this.window = options.window;
  }

  start(): void {
    const exePath = this.resolveExecutable();
    const args = [this.options.url, ...(this.options.extraArgs || [])];

    this.process = spawn(exePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.process.stdout?.on('data', (d) => console.log('[ijk]', d.toString()));
    this.process.stderr?.on('data', (d) => console.error('[ijk]', d.toString()));
    this.process.on('exit', (code) => {
      console.log('[ijk] exited', code);
      this.ijkHwnd = null;
    });

    // 轮询等待 winplayer 窗口出现（通常 100~500ms）
    this.pollTimer = setInterval(() => {
      const hwnd = findIjkWindowByTitle('ijkplayer');
      if (hwnd) {
        this.ijkHwnd = hwnd;
        embedIjkWindow(hwnd, this.window, this.options.bounds);
        this.stopPolling();
      }
    }, 100);
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private resolveExecutable(): string {
    return path.join(process.resourcesPath, 'ijkplayer', 'winplayer.exe');
  }

  updateBounds(bounds: Bounds): void {
    if (this.ijkHwnd) {
      updateIjkBounds(this.ijkHwnd, bounds);
    }
  }

  command(cmd: string): void {
    if (!this.ijkHwnd) return;

    switch (cmd) {
      case 'toggle':
      case 'play':
      case 'pause':
        sendIjkKey(this.ijkHwnd, 'space');
        break;
      case 'seekForward':
        sendIjkKey(this.ijkHwnd, 'right');
        break;
      case 'seekBackward':
        sendIjkKey(this.ijkHwnd, 'left');
        break;
      case 'volumeUp':
        sendIjkKey(this.ijkHwnd, 'up');
        break;
      case 'volumeDown':
        sendIjkKey(this.ijkHwnd, 'down');
        break;
    }
  }

  stop(): void {
    this.stopPolling();
    if (this.process) {
      this.process.kill();
      this.process = null;
    }
    this.ijkHwnd = null;
  }
}
