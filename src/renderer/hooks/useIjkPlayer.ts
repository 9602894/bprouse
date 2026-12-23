// src/renderer/hooks/useIjkPlayer.ts
import { useEffect, useRef, useCallback } from 'react';

export function useIjkPlayer(url: string) {
  const containerRef = useRef<HTMLDivElement>(null);
  const createdRef = useRef(false);

  const create = useCallback(async () => {
    const el = containerRef.current;
    if (!el || createdRef.current) return;

    const rect = el.getBoundingClientRect();
    await window.electronAPI.player.ijk.create({
      url,
      bounds: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    });
    createdRef.current = true;
  }, [url]);

  useEffect(() => {
    create();
    return () => {
      window.electronAPI.player.ijk.destroy();
      createdRef.current = false;
    };
  }, [create]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const observer = new ResizeObserver(() => {
      if (!createdRef.current) return;
      const rect = el.getBoundingClientRect();
      window.electronAPI.player.ijk.updateBounds({
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      });
    });

    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const command = useCallback((cmd: string) => {
    window.electronAPI.player.ijk.command(cmd);
  }, []);

  return { containerRef, command };
}
