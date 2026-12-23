// src/main/player/ijkNative.ts
import koffi from 'koffi';
import { BrowserWindow } from 'electron';

const user32 = koffi.load('user32.dll');

const SetParent = user32.func('void* SetParent(void* hWndChild, void* hWndNewParent)');
const SetWindowLongPtrA = user32.func('int64 SetWindowLongPtrA(void* hWnd, int nIndex, int64 dwNewLong)');
const SetWindowPos = user32.func('bool SetWindowPos(void* hWnd, void* hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags)');
const FindWindowA = user32.func('void* FindWindowA(string lpClassName, string lpWindowName)');
const PostMessageA = user32.func('bool PostMessageA(void* hWnd, uint Msg, void* wParam, void* lParam)');

const GWL_STYLE = -16;
const WS_CAPTION = 0x00C00000;
const WS_THICKFRAME = 0x00040000;
const WS_SYSMENU = 0x00080000;
const WS_CHILD = 0x40000000;
const WS_VISIBLE = 0x10000000;
const SWP_NOZORDER = 0x0004;
const SWP_NOACTIVATE = 0x0010;
const SWP_SHOWWINDOW = 0x0040;

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 将 ijkplayer 窗口嵌入 Electron 窗口，并去掉标题栏/边框 */
export function embedIjkWindow(
  ijkHwnd: Buffer,
  electronWindow: BrowserWindow,
  bounds: Bounds
): void {
  const electronHwnd = electronWindow.getNativeWindowHandle();

  SetParent(ijkHwnd, electronHwnd);

  let style = SetWindowLongPtrA(ijkHwnd, GWL_STYLE, 0) as number;
  style &= ~(WS_CAPTION | WS_THICKFRAME | WS_SYSMENU);
  style |= WS_CHILD | WS_VISIBLE;
  SetWindowLongPtrA(ijkHwnd, GWL_STYLE, style);

  SetWindowPos(
    ijkHwnd,
    null,
    bounds.x,
    bounds.y,
    bounds.width,
    bounds.height,
    SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW
  );
}

/** 仅更新位置和尺寸，用于窗口缩放或容器变化 */
export function updateIjkBounds(ijkHwnd: Buffer, bounds: Bounds): void {
  SetWindowPos(
    ijkHwnd,
    null,
    bounds.x,
    bounds.y,
    bounds.width,
    bounds.height,
    SWP_NOZORDER | SWP_NOACTIVATE
  );
}

/** 通过键盘消息控制 winplayer.exe（空格=暂停，方向键=快进/音量） */
export function sendIjkKey(ijkHwnd: Buffer, key: string): void {
  const keyMap: Record<string, number> = {
    space: 0x20,
    left: 0x25,
    right: 0x27,
    up: 0x26,
    down: 0x28,
    enter: 0x0d,
    escape: 0x1b,
  };
  const vk = keyMap[key.toLowerCase()];
  if (!vk) return;

  PostMessageA(ijkHwnd, 0x0100, vk, 0); // WM_KEYDOWN
  PostMessageA(ijkHwnd, 0x0101, vk, 0); // WM_KEYUP
}

/** 按窗口标题查找 ijkplayer 句柄（winplayer.exe 的窗口标题需实测确认） */
export function findIjkWindowByTitle(title: string): Buffer | null {
  const hwnd = FindWindowA(null, title);
  return (hwnd as Buffer) || null;
}
