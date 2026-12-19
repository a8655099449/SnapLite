import React, { useEffect, useState } from 'react';
import {
  Copy,
  Download,
  EyeOff,
  MousePointerClick,
  Trash2,
  X,
} from 'lucide-react';
import type { AppSettings, PinItem } from '../types/snaplite';
import { computePinResizeByHandle, type ResizeHandle } from '../utils/geometry';

const PIN_RESIZE_ZONES: Array<{
  id: ResizeHandle;
  label: string;
  cursor: string;
  className: string;
  isCorner?: boolean;
}> = [
  { id: 'n', label: '上边缘', cursor: 'cursor-ns-resize', className: 'inset-x-2.5 top-0 h-2' },
  { id: 's', label: '下边缘', cursor: 'cursor-ns-resize', className: 'inset-x-2.5 bottom-0 h-2' },
  { id: 'w', label: '左边缘', cursor: 'cursor-ew-resize', className: 'inset-y-2.5 left-0 w-2' },
  { id: 'e', label: '右边缘', cursor: 'cursor-ew-resize', className: 'inset-y-2.5 right-0 w-2' },
  { id: 'nw', label: '左上角', cursor: 'cursor-nwse-resize', className: 'left-0 top-0 h-3 w-3', isCorner: true },
  { id: 'ne', label: '右上角', cursor: 'cursor-nesw-resize', className: 'right-0 top-0 h-3 w-3', isCorner: true },
  { id: 'sw', label: '左下角', cursor: 'cursor-nesw-resize', className: 'bottom-0 left-0 h-3 w-3', isCorner: true },
  { id: 'se', label: '右下角', cursor: 'cursor-nwse-resize', className: 'bottom-0 right-0 h-3 w-3', isCorner: true },
];

interface PinLayerProps {
  pins: PinItem[];
  pinsHidden: boolean;
  settings: AppSettings;
  onUpdatePin: (
    pinId: string,
    patch: Partial<Pick<PinItem, 'rect' | 'scale' | 'opacity' | 'clickThrough'>>
  ) => void;
  onClosePin: (pinId: string) => void;
  onCloseAllPins: () => void;
  onCopyPin: (pin: PinItem) => void;
  onSavePin: (pin: PinItem) => void;
}

interface ContextMenuState {
  pinId: string;
  x: number;
  y: number;
}

export const PinLayer: React.FC<PinLayerProps> = ({
  pins,
  pinsHidden,
  settings,
  onUpdatePin,
  onClosePin,
  onCloseAllPins,
  onCopyPin,
  onSavePin,
}) => {
  const [dragging, setDragging] = useState<{
    pinId: string;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);
  const [resizing, setResizing] = useState<{
    pinId: string;
    handle: ResizeHandle;
    startMouseX: number;
    startMouseY: number;
    startPosX: number;
    startPosY: number;
    startScale: number;
  } | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [focusedPinId, setFocusedPinId] = useState<string | null>(null);

  useEffect(() => {
    if (!dragging) return;
    const onMove = (e: MouseEvent) => {
      const target = pins.find((p) => p.pinId === dragging.pinId);
      if (!target) return;
      const nx = Math.round(dragging.origX + (e.clientX - dragging.startX));
      const ny = Math.round(dragging.origY + (e.clientY - dragging.startY));
      onUpdatePin(dragging.pinId, {
        rect: {
          ...target.rect,
          x: nx,
          y: ny,
        },
      });
    };
    const onUp = () => setDragging(null);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [dragging, pins, onUpdatePin]);

  useEffect(() => {
    if (!resizing) return;
    const onMove = (e: MouseEvent) => {
      const target = pins.find((p) => p.pinId === resizing.pinId);
      if (!target) return;
      const next = computePinResizeByHandle({
        startPos: { x: resizing.startPosX, y: resizing.startPosY },
        startScale: resizing.startScale,
        naturalSize: { width: target.naturalWidth, height: target.naturalHeight },
        handle: resizing.handle,
        dx: e.clientX - resizing.startMouseX,
        dy: e.clientY - resizing.startMouseY,
      });
      onUpdatePin(resizing.pinId, {
        scale: next.scale,
        rect: {
          x: next.x,
          y: next.y,
          width: next.width,
          height: next.height,
        },
      });
    };
    const onUp = () => setResizing(null);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [resizing, pins, onUpdatePin]);

  useEffect(() => {
    if (!menu) return;
    const closeMenu = () => setMenu(null);
    window.addEventListener('mousedown', closeMenu);
    return () => window.removeEventListener('mousedown', closeMenu);
  }, [menu]);

  if (pinsHidden || pins.length === 0) {
    return null;
  }

  const activeMenuPin = menu ? pins.find((p) => p.pinId === menu.pinId) ?? null : null;

  return (
    <>
      {pins.map((pin, index) => {
        const displayW = Math.max(48, Math.round(pin.naturalWidth * pin.scale));
        const displayH = Math.max(36, Math.round(pin.naturalHeight * pin.scale));
        const isFocused = focusedPinId === pin.pinId;

        return (
          <div
            key={pin.pinId}
            role="region"
            aria-label={`屏幕贴图 ${pin.title}`}
            data-testid={`pin-window-${index}`}
            onMouseDown={(e) => {
              if (pin.clickThrough) return;
              setFocusedPinId(pin.pinId);
              if (e.button === 0) {
                e.stopPropagation();
                setMenu(null);
                setDragging({
                  pinId: pin.pinId,
                  startX: e.clientX,
                  startY: e.clientY,
                  origX: pin.rect.x,
                  origY: pin.rect.y,
                });
              }
            }}
            onContextMenu={(e) => {
              if (pin.clickThrough) return;
              e.preventDefault();
              e.stopPropagation();
              setFocusedPinId(pin.pinId);
              const mx = Math.min(e.clientX, window.innerWidth - 228);
              const my = Math.min(e.clientY, window.innerHeight - 290);
              setMenu({ pinId: pin.pinId, x: Math.max(8, mx), y: Math.max(8, my) });
            }}
            onDoubleClick={(e) => {
              if (pin.clickThrough) return;
              e.stopPropagation();
              if (settings.pinDoubleClickAction === 'close') {
                onClosePin(pin.pinId);
              } else if (settings.pinDoubleClickAction === 'resetScale') {
                onUpdatePin(pin.pinId, { scale: 1, opacity: 1 });
              }
            }}
            onWheel={(e) => {
              if (pin.clickThrough) return;
              e.preventDefault();
              e.stopPropagation();
              const delta = e.deltaY < 0 ? 1 : -1;
              if (e.ctrlKey || e.metaKey) {
                // Ctrl + 滚轮调节透明度
                const nextOpacity = Math.max(
                  0.15,
                  Math.min(1, Number((pin.opacity + delta * 0.08).toFixed(2)))
                );
                onUpdatePin(pin.pinId, { opacity: nextOpacity });
              } else {
                // 滚轮无级缩放
                const nextScale = Math.max(
                  0.2,
                  Math.min(4, Number((pin.scale + delta * 0.1).toFixed(2)))
                );
                onUpdatePin(pin.pinId, { scale: nextScale });
              }
            }}
            style={{
              left: pin.rect.x,
              top: pin.rect.y,
              width: displayW,
              height: displayH,
              opacity: pin.opacity,
              zIndex: isFocused ? 34 : 30,
            }}
            className={`group fixed select-none overflow-hidden rounded-sm transition-shadow ${
              pin.clickThrough ? 'pointer-events-none ring-1 ring-amber-400/70' : 'cursor-grab active:cursor-grabbing'
            } ${
              isFocused
                ? 'ring-2 ring-sky-500'
                : 'ring-1 ring-slate-900/20 dark:ring-white/20'
            } ${settings.pinDefaultShadow ? 'shadow-2xl' : ''}`}
          >
            <img
              src={pin.dataUrl}
              alt={pin.title}
              referrerPolicy="no-referrer"
              draggable={false}
              className="h-full w-full object-fill"
            />

            {/* 悬停微角标：展示缩放比例与透明度，并提供一键关闭按钮 */}
            {!pin.clickThrough && (
              <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between bg-gradient-to-b from-slate-950/75 to-transparent px-2 py-1 opacity-0 transition-opacity group-hover:opacity-100">
                <span className="font-mono text-[10px] tabular-nums text-slate-100">
                  {Math.round(pin.scale * 100)}% · 透明度 {Math.round(pin.opacity * 100)}%
                </span>
                <button
                  type="button"
                  aria-label={`关闭贴图 ${pin.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onClosePin(pin.pinId);
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  className="pointer-events-auto flex h-5 w-5 items-center justify-center rounded bg-slate-900/80 text-slate-200 hover:bg-rose-500 hover:text-white"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            )}

            {/* 四边 + 四角 8 方向拖拽缩放热区（与原生 Win32 贴图窗一致） */}
            {!pin.clickThrough &&
              PIN_RESIZE_ZONES.map((zone) => (
                <div
                  key={zone.id}
                  role="slider"
                  aria-label={`拖拽调整贴图尺寸 ${zone.label}`}
                  aria-valuenow={Math.round(pin.scale * 100)}
                  tabIndex={-1}
                  data-testid={`pin-${index}-resize-${zone.id}`}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onMouseDown={(e) => {
                    if (e.button !== 0) return;
                    e.preventDefault();
                    e.stopPropagation();
                    setFocusedPinId(pin.pinId);
                    setMenu(null);
                    setResizing({
                      pinId: pin.pinId,
                      handle: zone.id,
                      startMouseX: e.clientX,
                      startMouseY: e.clientY,
                      startPosX: pin.rect.x,
                      startPosY: pin.rect.y,
                      startScale: pin.scale,
                    });
                  }}
                  className={`absolute z-20 ${zone.cursor} ${zone.className}`}
                >
                  {zone.isCorner && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none block h-full w-full opacity-0 transition-opacity group-hover:opacity-100"
                    >
                      <span className="block h-2 w-2 rounded-xs border border-sky-500 bg-white/95 shadow-xs" />
                    </span>
                  )}
                </div>
              ))}
          </div>
        );
      })}

      {/* 贴图右键上下文菜单 */}
      {menu && activeMenuPin && (
        <div
          role="menu"
          aria-label="贴图右键操作菜单"
          data-testid="pin-context-menu"
          onMouseDown={(e) => e.stopPropagation()}
          style={{ left: menu.x, top: menu.y }}
          className="fixed z-50 w-56 rounded-lg border border-slate-200 bg-white/98 p-1.5 text-xs text-slate-700 shadow-2xl backdrop-blur-md dark:border-slate-700 dark:bg-slate-900/98 dark:text-slate-200"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onCopyPin(activeMenuPin);
              setMenu(null);
            }}
            className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <span className="flex items-center gap-2">
              <Copy className="h-3.5 w-3.5 text-slate-400" />
              <span>复制贴图图像</span>
            </span>
            <span className="font-mono text-[10px] text-slate-400">Ctrl+C</span>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onSavePin(activeMenuPin);
              setMenu(null);
            }}
            className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <span className="flex items-center gap-2">
              <Download className="h-3.5 w-3.5 text-slate-400" />
              <span>另存为图片...</span>
            </span>
            <span className="font-mono text-[10px] text-slate-400">Ctrl+S</span>
          </button>

          <div className="my-1 h-px bg-slate-200 dark:bg-slate-800" />

          {/* 快速缩放档位 */}
          <div className="px-2.5 py-1">
            <div className="mb-1 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
              <span>缩放比例</span>
              <span className="font-mono tabular-nums">
                {Math.round(activeMenuPin.scale * 100)}%
              </span>
            </div>
            <div className="grid grid-cols-3 gap-1">
              {[0.5, 1, 1.5].map((sc) => (
                <button
                  key={sc}
                  type="button"
                  onClick={() => onUpdatePin(activeMenuPin.pinId, { scale: sc })}
                  className={`rounded py-1 font-mono text-[11px] tabular-nums transition-colors ${
                    Math.abs(activeMenuPin.scale - sc) < 0.03
                      ? 'bg-sky-500 text-white'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                  }`}
                >
                  {Math.round(sc * 100)}%
                </button>
              ))}
            </div>
          </div>

          {/* 透明度滑块 */}
          <div className="px-2.5 py-1.5">
            <label className="mb-1 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
              <span>不透明度</span>
              <span className="font-mono tabular-nums">
                {Math.round(activeMenuPin.opacity * 100)}%
              </span>
            </label>
            <input
              type="range"
              aria-label="贴图不透明度"
              min={15}
              max={100}
              value={Math.round(activeMenuPin.opacity * 100)}
              onChange={(e) =>
                onUpdatePin(activeMenuPin.pinId, {
                  opacity: Number(e.target.value) / 100,
                })
              }
              className="h-1.5 w-full accent-sky-500"
            />
          </div>

          {/* 鼠标点击穿透开关 */}
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={activeMenuPin.clickThrough}
            onClick={() => {
              onUpdatePin(activeMenuPin.pinId, {
                clickThrough: !activeMenuPin.clickThrough,
              });
              setMenu(null);
            }}
            className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <span className="flex items-center gap-2">
              <MousePointerClick className="h-3.5 w-3.5 text-amber-500" />
              <span>鼠标点击穿透</span>
            </span>
            <span className="font-mono text-[10px] text-slate-400">
              {activeMenuPin.clickThrough ? '已开启' : '关闭'}
            </span>
          </button>

          <div className="my-1 h-px bg-slate-200 dark:bg-slate-800" />

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onClosePin(activeMenuPin.pinId);
              setMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
          >
            <EyeOff className="h-3.5 w-3.5" />
            <span>关闭此贴图</span>
          </button>

          {pins.length > 1 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onCloseAllPins();
                setMenu(null);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>关闭全部贴图 ({pins.length})</span>
            </button>
          )}
        </div>
      )}
    </>
  );
};
