import { type RefObject, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

const OVERSCAN = 440;
const WINDOW_THRESHOLD = 120;

export class RowHeights {
  readonly positions = new Map<string, number>();
  private readonly sizes: Float64Array;
  private readonly sums: Float64Array;

  constructor(readonly keys: string[], measured: Map<string, number>, estimate: (index: number) => number) {
    this.sizes = new Float64Array(keys.length);
    this.sums = new Float64Array(keys.length + 1);
    keys.forEach((key, index) => {
      this.positions.set(key, index);
      const height = measured.get(key) ?? estimate(index);
      this.sizes[index] = height;
      const position = index + 1;
      this.sums[position]! += height;
      const parent = position + (position & -position);
      if (parent < this.sums.length) this.sums[parent]! += this.sums[position]!;
    });
  }

  top(index: number) {
    let height = 0;
    for (let position = index; position > 0; position -= position & -position) height += this.sums[position]!;
    return height;
  }

  rowAt(top: number) {
    let index = 0;
    for (let step = 2 ** Math.floor(Math.log2(this.keys.length || 1)); step > 0; step >>= 1) {
      const next = index + step;
      if (next < this.sums.length && this.sums[next]! <= top) {
        top -= this.sums[next]!;
        index = next;
      }
    }
    return Math.min(index, Math.max(0, this.keys.length - 1));
  }

  measure(index: number, measured: number) {
    const change = Math.max(1, measured) - this.sizes[index]!;
    if (Math.abs(change) < 0.5) return false;
    this.sizes[index]! += change;
    for (let position = index + 1; position < this.sums.length; position += position & -position) this.sums[position]! += change;
    return true;
  }
}

export function useTimelineWindow(
  rows: { keys: string[]; estimate: (index: number) => number },
  floor: number,
  scroller: RefObject<HTMLDivElement | null>,
  content: RefObject<HTMLDivElement | null>,
) {
  const origin = useRef<HTMLDivElement>(null);
  const [reader, setReader] = useState<string>();
  const [height, setHeight] = useState(800);
  const [measurements, setMeasurements] = useState(0);
  const cache = useRef(new Map<string, number>());
  const layout = useMemo(() => new RowHeights(rows.keys, cache.current, rows.estimate), [rows]);
  const count = rows.keys.length;
  const virtual = count - floor > WINDOW_THRESHOLD;
  const view = Math.max(floor, reader ? layout.positions.get(reader) ?? floor : Math.max(floor, count - 24));
  const start = virtual ? Math.max(floor, layout.rowAt(layout.top(view) - OVERSCAN)) : floor;
  const end = virtual ? Math.min(count, Math.max(view + 1, layout.rowAt(layout.top(view) + height + OVERSCAN) + 1)) : count;

  const reveal = useCallback((key: string) => setReader(key), []);

  const update = (element: HTMLDivElement) => {
    if (!origin.current || count === 0) return;
    const local = element.getBoundingClientRect().top - origin.current.getBoundingClientRect().top;
    const row = Math.max(floor, layout.rowAt(layout.top(floor) + Math.max(0, local)));
    reveal(rows.keys[row]!);
  };

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measureViewport = () => {
      if (!document.hidden && element.clientHeight > 0) setHeight(element.clientHeight);
    };
    const observer = new ResizeObserver(measureViewport);
    observer.observe(element);
    document.addEventListener("visibilitychange", measureViewport);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", measureViewport);
    };
  }, [scroller]);

  useLayoutEffect(() => {
    const root = content.current;
    if (!root) return;
    const observer = new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const key = (entry.target as HTMLElement).dataset.rowId;
        const index = key === undefined ? undefined : layout.positions.get(key);
        if (index === undefined || !key) continue;
        const size = entry.borderBoxSize[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
        if (size <= 0 || !layout.measure(index, size)) continue;
        cache.current.set(key, size);
        changed = true;
      }
      if (changed && virtual) setMeasurements((revision) => revision + 1);
    });
    for (const child of root.children) {
      if ((child as HTMLElement).dataset.rowId) observer.observe(child);
    }
    return () => observer.disconnect();
  }, [content, layout, start, end, virtual]);

  return {
    origin, start, end, measurements, update, reveal,
    top: virtual ? layout.top(start) - layout.top(floor) : 0,
    bottom: virtual ? layout.top(count) - layout.top(end) : 0,
  };
}
