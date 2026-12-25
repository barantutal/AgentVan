export const LIGHTBOX_MIN_SCALE = 0.25;
export const LIGHTBOX_MAX_SCALE = 8;
export const LIGHTBOX_FIT_RATIO = 0.9;

export interface Point {
  x: number;
  y: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Computes the scale factor that fits an image within 90% of the available stage
 * without upscaling small originals past 100%.
 */
export function computeFitScale(
  stage: ViewportSize,
  image: ViewportSize,
  fitRatio = LIGHTBOX_FIT_RATIO,
): number {
  if (stage.width <= 0 || stage.height <= 0 || image.width <= 0 || image.height <= 0) {
    return 1;
  }
  const availW = stage.width * fitRatio;
  const availH = stage.height * fitRatio;
  return clamp(Math.min(1, availW / image.width, availH / image.height), LIGHTBOX_MIN_SCALE, 1);
}

/**
 * Computes the maximum pan offset so the user can pan across the entire zoomed image
 * without losing it off-screen.
 */
export function clampPan(
  pan: Point,
  stage: ViewportSize,
  image: ViewportSize,
  scale: number,
): Point {
  const scaledW = image.width * scale;
  const scaledH = image.height * scale;
  const maxX = Math.max(0, (scaledW - stage.width) / 2 + 40);
  const maxY = Math.max(0, (scaledH - stage.height) / 2 + 40);
  if (scaledW <= stage.width && scaledH <= stage.height) {
    return { x: 0, y: 0 };
  }
  return {
    x: scaledW <= stage.width ? 0 : clamp(pan.x, -maxX, maxX),
    y: scaledH <= stage.height ? 0 : clamp(pan.y, -maxY, maxY),
  };
}

export function stepZoom(currentScale: number, direction: 'in' | 'out', factor = 1.25): number {
  const next = direction === 'in' ? currentScale * factor : currentScale / factor;
  return clamp(Number(next.toFixed(4)), LIGHTBOX_MIN_SCALE, LIGHTBOX_MAX_SCALE);
}

export function pinchScale(initialScale: number, startDistance: number, currentDistance: number): number {
  if (startDistance <= 0 || currentDistance <= 0) return initialScale;
  return clamp(
    Number((initialScale * (currentDistance / startDistance)).toFixed(4)),
    LIGHTBOX_MIN_SCALE,
    LIGHTBOX_MAX_SCALE,
  );
}

export function touchDistance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function isDeliberateBackdropClick(
  downOnBackdrop: boolean,
  upOnBackdrop: boolean,
  downPoint: Point | null,
  upPoint: Point | null,
  thresholdPx = 6,
): boolean {
  if (!downOnBackdrop || !upOnBackdrop || !downPoint || !upPoint) return false;
  return Math.hypot(upPoint.x - downPoint.x, upPoint.y - downPoint.y) <= thresholdPx;
}
