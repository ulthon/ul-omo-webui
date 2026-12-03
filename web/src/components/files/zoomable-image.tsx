// 可缩放旋转图片（2026-12-03 预览弹框）：不引第三方库，CSS transform 自实现。
// 交互（灯箱类通用做法）：
//   - 滚轮围绕指针缩放；触控板捏合在浏览器里是 Ctrl+滚轮事件，一并接管（页面不整页缩放）
//   - 鼠标拖动平移；双击在 1x / 2x 间切换（围绕指针）
//   - 手机档：双指捏合（围绕中点）、单指拖动、双击切换；容器 touch-action: none 阻止浏览器手势
//   - 工具条：放大 / 当前比例 / 缩小 / 1:1 / 左转 / 右转 / 复位；快捷键 + - 0 r R
//   - 缩放倍率 0.5x–8x（相对"适配窗口"的基准），切换图片由调用方 key 重挂载复位
// 数学：图片绝对居中于容器（left/top 50% + translate(-50%,-50%)），transform-origin 取中心，
// 再叠 translate(px,py) rotate(rot) scale(s)；围绕指针缩放时按 I' = P - (P - I)·k 调整平移，
// 均匀缩放与旋转可交换，公式对任意旋转角成立。
import { useCallback, useEffect, useRef, useState } from "react";
import { Minus, Plus, RotateCcw, RotateCw, Maximize, RefreshCw } from "lucide-react";
import { useT } from "@/i18n/i18n";

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 8;

export function ZoomableImage({
  src,
  alt,
  onLoaded,
  onError,
  testId = "file-quick-preview-image",
}: {
  src: string;
  alt: string;
  /** 加载成功（naturalWidth > 0）时回调一次，供调用方记诊断 */
  onLoaded?: () => void;
  onError?: () => void;
  testId?: string;
}) {
  const t = useT();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [view, setView] = useState({ zoom: 1, px: 0, py: 0, rot: 0 });
  const [dragging, setDragging] = useState(false);
  const [pinching, setPinching] = useState(false);
  // 原生监听里要读最新状态：提交后同步到 ref（渲染期不读 ref）
  const viewRef = useRef(view);
  const boxRef = useRef(box);
  const naturalRef = useRef(natural);
  const pinchRef = useRef<{ dist: number; zoom: number; cx: number; cy: number } | null>(null);
  const pointerRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const lastTapRef = useRef<{ t: number; x: number; y: number } | null>(null);
  useEffect(() => {
    viewRef.current = view;
    boxRef.current = box;
    naturalRef.current = natural;
  });

  // 容器尺寸（ResizeObserver；无实现环境退回挂载时读一次）
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => setBox({ w: el.clientWidth, h: el.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /** 适配窗口的基准比例：不超过 1（小图不放大），随容器与自然尺寸变化；容器未量到时为 1 */
  const fit = natural && natural.w > 0 && natural.h > 0 && box.w > 0 && box.h > 0 ? Math.min(box.w / natural.w, box.h / natural.h, 1) : 1;
  const scale = fit * view.zoom;

  /** 围绕容器内某点缩放到 zoom，保持该点下的图像内容不动 */
  const zoomAround = useCallback((zoom: number, cx: number, cy: number) => {
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
    setView((v) => {
      const k = z / v.zoom;
      const bx = boxRef.current.w / 2;
      const by = boxRef.current.h / 2;
      return { ...v, zoom: z, px: (cx - bx) * (1 - k) + v.px * k, py: (cy - by) * (1 - k) + v.py * k };
    });
  }, []);

  const zoomBy = useCallback(
    (factor: number) => {
      const b = boxRef.current;
      zoomAround(viewRef.current.zoom * factor, b.w / 2, b.h / 2);
    },
    [zoomAround],
  );
  const reset = () => setView({ zoom: 1, px: 0, py: 0, rot: 0 });
  const rotate = (dir: 1 | -1) => setView((v) => ({ ...v, rot: v.rot + dir * 90 }));

  // 原生非被动 wheel：React 的 onWheel 是被动监听，preventDefault 无效
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      // 触控板捏合（ctrlKey）deltaY 小、幅度大；滚轮 deltaY 大、幅度小
      const factor = Math.exp(-e.deltaY * (e.ctrlKey || e.metaKey ? 0.01 : 0.0015));
      zoomAround(viewRef.current.zoom * factor, e.clientX - rect.left, e.clientY - rect.top);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAround]);

  // 双指捏合（touch 事件；pointer 事件不提供两点距离）
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const dist = (a: Touch, b: Touch) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 2) return;
      const [a, b] = Array.from(e.touches);
      const rect = el.getBoundingClientRect();
      pinchRef.current = { dist: dist(a, b), zoom: viewRef.current.zoom, cx: (a.clientX + b.clientX) / 2 - rect.left, cy: (a.clientY + b.clientY) / 2 - rect.top };
      pointerRef.current = null;
      setPinching(true);
    };
    const onMove = (e: TouchEvent) => {
      const p = pinchRef.current;
      if (!p || e.touches.length !== 2) return;
      e.preventDefault();
      const [a, b] = Array.from(e.touches);
      zoomAround(p.zoom * (dist(a, b) / Math.max(1, p.dist)), p.cx, p.cy);
    };
    const onEnd = () => {
      pinchRef.current = null;
      setPinching(false);
    };
    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", onEnd);
    el.addEventListener("touchcancel", onEnd);
    return () => {
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", onEnd);
      el.removeEventListener("touchcancel", onEnd);
    };
  }, [zoomAround]);

  // 快捷键 + - 0 r R（同一时刻只有一个缩放图在模态里）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === "+" || e.key === "=") zoomBy(1.25);
      else if (e.key === "-" || e.key === "_") zoomBy(0.8);
      else if (e.key === "0") reset();
      else if (e.key === "r") rotate(1);
      else if (e.key === "R") rotate(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoomBy]);

  const localPoint = (clientX: number, clientY: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    return rect ? { x: clientX - rect.left, y: clientY - rect.top } : { x: 0, y: 0 };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (pinchRef.current !== null) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pointerRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
    setDragging(true);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const p = pointerRef.current;
    if (!p || p.id !== e.pointerId) return;
    setView((v) => ({ ...v, px: v.px + (e.clientX - p.x), py: v.py + (e.clientY - p.y) }));
    pointerRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const p = pointerRef.current;
    if (!p || p.id !== e.pointerId) return;
    pointerRef.current = null;
    setDragging(false);
    if (e.pointerType !== "mouse") {
      // 双击（触屏）：300ms 内同一点附近再次抬起 → 1x / 2x 切换
      const now = performance.now();
      const last = lastTapRef.current;
      const pt = localPoint(e.clientX, e.clientY);
      if (last && now - last.t < 300 && Math.hypot(pt.x - last.x, pt.y - last.y) < 24) {
        lastTapRef.current = null;
        zoomAround(viewRef.current.zoom > 1.01 ? 1 : 2, pt.x, pt.y);
      } else {
        lastTapRef.current = { t: now, x: pt.x, y: pt.y };
      }
    }
  };
  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const pt = localPoint(e.clientX, e.clientY);
    zoomAround(viewRef.current.zoom > 1.01 ? 1 : 2, pt.x, pt.y);
  };

  const BTN =
    "flex size-8 items-center justify-center rounded-md bg-background/85 text-foreground shadow-sm ring-1 ring-black/10 backdrop-blur transition-colors hover:bg-background";
  const pct = Math.round(scale * 100);

  return (
    <div className="relative flex h-full min-h-0 flex-1 flex-col">
      <div
        ref={containerRef}
        className="relative min-h-40 flex-1 select-none overflow-hidden touch-none"
        style={{ cursor: dragging ? "grabbing" : "grab" }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={onDoubleClick}
        data-testid={`${testId}-viewport`}
      >
        <img
          src={src}
          alt={alt}
          draggable={false}
          data-testid={testId}
          onLoad={(e) => {
            setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight });
            onLoaded?.();
          }}
          onError={() => onError?.()}
          className="pointer-events-none absolute left-1/2 top-1/2 max-w-none"
          style={{
            transform: `translate(calc(-50% + ${view.px}px), calc(-50% + ${view.py}px)) rotate(${view.rot}deg) scale(${scale})`,
            transformOrigin: "center center",
            transition: dragging || pinching ? "none" : "transform 80ms ease-out",
            visibility: natural !== null ? "visible" : "hidden",
          }}
        />
      </div>
      <div
        role="toolbar"
        aria-label={t("filePath.preview.zoomToolbar")}
        data-testid={`${testId}-toolbar`}
        className="pointer-events-auto absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-lg border bg-background/90 p-1 shadow-md backdrop-blur"
      >
        <button type="button" className={BTN} onClick={() => zoomBy(0.8)} aria-label={t("filePath.preview.zoomOut")} title={t("filePath.preview.zoomOut")} data-track="file-preview.zoom" data-track-detail="out">
          <Minus className="size-4" />
        </button>
        <span className="min-w-12 text-center font-mono text-xs tabular-nums" data-testid={`${testId}-zoom-pct`}>{pct}%</span>
        <button type="button" className={BTN} onClick={() => zoomBy(1.25)} aria-label={t("filePath.preview.zoomIn")} title={t("filePath.preview.zoomIn")} data-track="file-preview.zoom" data-track-detail="in">
          <Plus className="size-4" />
        </button>
        <button type="button" className={BTN} onClick={() => zoomAround(1 / fit, box.w / 2, box.h / 2)} aria-label={t("filePath.preview.zoomActual")} title={t("filePath.preview.zoomActual")} data-track="file-preview.zoom" data-track-detail="actual">
          <Maximize className="size-4" />
        </button>
        <button type="button" className={BTN} onClick={() => rotate(-1)} aria-label={t("filePath.preview.rotateLeft")} title={t("filePath.preview.rotateLeft")} data-track="file-preview.zoom" data-track-detail="rotate-left">
          <RotateCcw className="size-4" />
        </button>
        <button type="button" className={BTN} onClick={() => rotate(1)} aria-label={t("filePath.preview.rotateRight")} title={t("filePath.preview.rotateRight")} data-track="file-preview.zoom" data-track-detail="rotate-right">
          <RotateCw className="size-4" />
        </button>
        <button type="button" className={BTN} onClick={reset} aria-label={t("filePath.preview.zoomReset")} title={t("filePath.preview.zoomReset")} data-track="file-preview.zoom" data-track-detail="reset">
          <RefreshCw className="size-4" />
        </button>
      </div>
    </div>
  );
}
