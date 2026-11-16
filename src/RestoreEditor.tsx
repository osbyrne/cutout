import { createMemo, createSignal, onSettled, Show } from "solid-js";
import { Icon } from "./Icon";
import type { ImageSource } from "./image";

type Point = { x: number; y: number };
type Stroke = { radius: number; points: Point[] };

// Clip a round brush segment so only pixels from the original are restored.
function restoreSegment(
  context: CanvasRenderingContext2D,
  original: ImageBitmap,
  from: Point,
  to: Point,
  radius: number,
) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  context.save();
  context.beginPath();
  context.arc(from.x, from.y, radius, angle + Math.PI / 2, angle - Math.PI / 2);
  context.arc(to.x, to.y, radius, angle - Math.PI / 2, angle + Math.PI / 2);
  context.closePath();
  context.clip();
  context.drawImage(original, 0, 0);
  context.restore();
}

export function RestoreEditor(props: {
  source: ImageSource;
  image: Blob;
  url: string;
  compare: boolean;
  onResultView: () => void;
  onChange: (image: Blob | null) => void;
  onBusy: (busy: boolean) => void;
  onError: (message: string) => void;
}) {
  const [enabled, setEnabled] = createSignal(false);
  const [brushSize, setBrushSize] = createSignal(32);
  const [showOriginal, setShowOriginal] = createSignal(true);
  const [ready, setReady] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [drawing, setDrawing] = createSignal(false);
  const [strokeCount, setStrokeCount] = createSignal(0);
  const [cursor, setCursor] = createSignal<Point | null>(null);
  const [split, setSplit] = createSignal(50);
  const painting = createMemo(() => enabled() && !props.compare);
  let canvas!: HTMLCanvasElement;
  let context: CanvasRenderingContext2D | null = null;
  let original: ImageBitmap | null = null;
  let cutout: ImageBitmap | null = null;
  let strokes: Stroke[] = [];
  let active: { pointerId: number; stroke: Stroke } | null = null;
  let disposed = false;

  function redraw() {
    if (!context || !cutout || !original) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(cutout, 0, 0);
    for (const stroke of strokes) {
      let previous = stroke.points[0];
      if (!previous) continue;
      for (const point of stroke.points) {
        restoreSegment(context, original, previous, point, stroke.radius);
        previous = point;
      }
    }
  }

  function save(previous: Stroke[]) {
    setSaving(true);
    props.onBusy(true);
    const finish = (image: Blob | null) => {
      if (disposed) return;
      if (image) props.onChange(image);
      else {
        strokes = previous;
        redraw();
        props.onError("The brush edit couldn’t be saved. Please try again.");
      }
      setStrokeCount(strokes.length);
      setSaving(false);
      props.onBusy(false);
    };
    try {
      canvas.toBlob(finish, "image/png");
    } catch {
      finish(null);
    }
  }

  function position(event: PointerEvent) {
    const bounds = canvas.getBoundingClientRect();
    const scale = Math.min(
      bounds.width / canvas.width,
      bounds.height / canvas.height,
    );
    const left = (bounds.width - canvas.width * scale) / 2;
    const top = (bounds.height - canvas.height * scale) / 2;
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    setCursor(event.pointerType === "touch" ? null : { x, y });
    return { point: { x: (x - left) / scale, y: (y - top) / scale }, scale };
  }

  function startStroke(event: PointerEvent) {
    if (!painting() || !ready() || saving() || active || event.button !== 0)
      return;
    const { point, scale } = position(event);
    if (
      point.x < 0 ||
      point.y < 0 ||
      point.x > canvas.width ||
      point.y > canvas.height
    )
      return;
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    const stroke = { radius: brushSize() / (2 * scale), points: [point] };
    active = { pointerId: event.pointerId, stroke };
    setDrawing(true);
    props.onBusy(true);
    if (context && original)
      restoreSegment(context, original, point, point, stroke.radius);
  }

  function moveStroke(event: PointerEvent) {
    if (active && active.pointerId !== event.pointerId) return;
    const { point } = position(event);
    if (!active || !context || !original) return;
    const previous = active.stroke.points.at(-1);
    if (!previous) return;
    active.stroke.points.push(point);
    restoreSegment(context, original, previous, point, active.stroke.radius);
  }

  function finishStroke(event: PointerEvent) {
    if (!active || active.pointerId !== event.pointerId) return;
    moveStroke(event);
    const previous = strokes;
    strokes = [...strokes, active.stroke];
    active = null;
    setDrawing(false);
    setCursor(null);
    save(previous);
  }

  function cancelStroke(event: PointerEvent) {
    if (!active || active.pointerId !== event.pointerId) return;
    active = null;
    setDrawing(false);
    setCursor(null);
    redraw();
    props.onBusy(false);
  }

  function undo() {
    if (!strokes.length || active || saving()) return;
    const previous = strokes;
    strokes = strokes.slice(0, -1);
    redraw();
    if (strokes.length) save(previous);
    else {
      setStrokeCount(0);
      props.onChange(null);
    }
  }

  onSettled(() => {
    void Promise.allSettled([
      createImageBitmap(props.source.file),
      createImageBitmap(props.image),
    ]).then(([source, result]) => {
      if (
        disposed ||
        source.status === "rejected" ||
        result.status === "rejected"
      ) {
        if (source.status === "fulfilled") source.value.close();
        if (result.status === "fulfilled") result.value.close();
        if (!disposed)
          props.onError(
            "The restore brush couldn’t open this image. You can still copy or download the result.",
          );
        return;
      }
      original = source.value;
      cutout = result.value;
      canvas.width = cutout.width;
      canvas.height = cutout.height;
      context = canvas.getContext("2d");
      if (!context) {
        props.onError(
          "The restore brush isn’t available in this browser. You can still copy or download the result.",
        );
        return;
      }
      redraw();
      setReady(true);
    });
    return () => {
      disposed = true;
      original?.close();
      cutout?.close();
      // Release the full-resolution drawing buffer when another image is opened.
      canvas.width = canvas.height = 0;
    };
  });

  return (
    <>
      <div
        class="image-stage checkerboard"
      >
        <Show when={painting() && showOriginal()}>
          <img class="restore-original" src={props.source.url} alt="" />
        </Show>
        <img
          class="result-image"
          src={props.url}
          alt="Your image with its background removed"
          style={{ visibility: painting() ? "hidden" : undefined }}
        />
        <canvas
          ref={canvas}
          class="restore-canvas"
          role="img"
          aria-label="Image restoration canvas"
          style={{ display: painting() ? undefined : "none" }}
          onPointerDown={startStroke}
          onPointerMove={moveStroke}
          onPointerUp={finishStroke}
          onPointerCancel={cancelStroke}
          onLostPointerCapture={cancelStroke}
          onPointerLeave={() => {
            if (!active) setCursor(null);
          }}
        />
        <Show when={painting() && cursor()}>
          {(point) => (
            <span
              class="brush-cursor"
              aria-hidden="true"
              style={{
                left: `${point().x}px`,
                top: `${point().y}px`,
                width: `${brushSize()}px`,
                height: `${brushSize()}px`,
              }}
            />
          )}
        </Show>
        <Show when={props.compare}>
          <img
            class="compare-original"
            src={props.source.url}
            alt="Original image for comparison"
            style={{ "clip-path": `inset(0 ${100 - split()}% 0 0)` }}
          />
          <div class="comparison-line" style={{ left: `${split()}%` }}>
            <span>
              <Icon name="chevrons" />
            </span>
          </div>
          <span class="comparison-label original-label">Original</span>
          <span class="comparison-label result-label">Cutout</span>
          <input
            class="comparison-slider"
            type="range"
            min="0"
            max="100"
            value={split()}
            aria-label="Before and after comparison"
            aria-valuetext={`${split()}% original image`}
            onInput={(event) => setSplit(event.currentTarget.valueAsNumber)}
          />
        </Show>
      </div>
      <div
        class="brush-controls"
        role="group"
        aria-label="Restore removed areas"
      >
        <button
          class="brush-button"
          aria-pressed={painting() ? "true" : "false"}
          disabled={!ready() || saving() || drawing()}
          onClick={() => {
            setEnabled(!painting());
            props.onResultView();
            setCursor(null);
          }}
        >
          <Icon name="brush" /> Restore
        </button>
        <Show when={painting()}>
          <label class="brush-size">
            Size
            <input
              type="range"
              min="4"
              max="80"
              value={brushSize()}
              aria-label="Brush size"
              aria-valuetext={`${brushSize()} pixels`}
              onInput={(event) =>
                setBrushSize(event.currentTarget.valueAsNumber)
              }
            />
          </label>
          <label class="original-toggle">
            <input
              type="checkbox"
              checked={showOriginal()}
              onChange={(event) => setShowOriginal(event.currentTarget.checked)}
            />{" "}
            Show original
          </label>
        </Show>
        <Show when={painting() || strokeCount() > 0}>
          <button
            class="brush-button"
            disabled={!strokeCount() || saving() || drawing()}
            onClick={undo}
          >
            <Icon name="undo" /> Undo
          </button>
        </Show>
        <span class="sr-only" role="status">
          {saving()
            ? "Saving brush edit…"
            : painting()
              ? "Paint over removed areas to restore them."
              : ""}
        </span>
      </div>
    </>
  );
}
