import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { Icon } from "./Icon";
import {
  createDownloader,
  planBatch,
  runBatch,
  type BatchFile,
  type BatchPlan,
  type BatchStatus,
} from "./batch";
import { engineOf, type ModelId } from "./model-catalog";
import { ensureModel } from "./models";

type Phase = "model" | "running" | "done" | "cancelled";

const finished = new Set<BatchStatus["kind"]>(["saved", "skipped", "failed"]);

function statusLabel(status: BatchStatus, phase: Phase) {
  switch (status.kind) {
    case "queued":
      return phase === "cancelled" ? "Not processed" : "Queued";
    case "checking":
      return "Checking…";
    case "waiting":
      return "Waiting";
    case "processing":
      return "Removing background…";
    case "saved":
      return "Downloaded";
    case "skipped":
      return `Skipped · ${status.message}`;
    case "failed":
      return `Failed · ${status.message}`;
  }
}

const formatBytes = (bytes: number) =>
  bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
    : `${Math.round(bytes / 1024 ** 2)} MB`;

export function BatchPanel(props: {
  files: BatchFile[];
  /** Files in the selection that weren't supported images. */
  ignored: number;
  model: ModelId;
  onClose: () => void;
  onBusy: (busy: boolean) => void;
  onModelsChanged: () => void;
}) {
  const statuses: BatchStatus[] = props.files.map(() => ({ kind: "queued" }));
  const rows = props.files.map((entry, index) => {
    const [status, setStatus] = createSignal<BatchStatus>({ kind: "queued" });
    return {
      path: entry.path,
      status,
      setStatus: (next: BatchStatus) => {
        statuses[index] = next;
        setStatus(next);
      },
    };
  });
  const [phase, setPhase] = createSignal<Phase>("model");
  const [modelProgress, setModelProgress] = createSignal<number | null>(null);
  const [plan, setPlan] = createSignal<BatchPlan | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const download = createDownloader();
  let active: AbortController | null = null;

  const counts = createMemo(() => {
    const total = { saved: 0, skipped: 0, failed: 0, processing: 0, done: 0 };
    for (const row of rows) {
      const kind = row.status().kind;
      if (kind === "saved" || kind === "skipped" || kind === "failed")
        total[kind]++;
      if (kind === "processing") total.processing++;
      if (finished.has(kind)) total.done++;
    }
    return total;
  });
  const running = createMemo(
    () => phase() === "model" || phase() === "running",
  );
  const summary = createMemo(() => {
    const { saved, skipped, failed, processing } = counts();
    const extra = [
      failed ? `${failed} failed` : "",
      skipped ? `${skipped} skipped` : "",
    ]
      .filter(Boolean)
      .join(", ");
    switch (phase()) {
      case "model":
        return modelProgress() === null
          ? "Getting the background remover ready…"
          : `Downloading the model · ${modelProgress()}%`;
      case "running":
        return `${saved} of ${rows.length} downloaded${processing ? ` · ${processing} in progress` : ""}${extra ? ` · ${extra}` : ""}`;
      case "done":
        return `Finished · ${saved} downloaded${extra ? `, ${extra}` : ""}`;
      case "cancelled":
        return `Cancelled · ${saved} downloaded${extra ? `, ${extra}` : ""}`;
    }
  });

  async function run(indices: number[]) {
    if (active || !indices.length) return;
    const controller = new AbortController();
    active = controller;
    for (const index of indices) rows[index]?.setStatus({ kind: "queued" });
    setError(null);
    setPhase("model");
    props.onBusy(true);
    try {
      const manifest = await ensureModel(
        props.model,
        controller.signal,
        setModelProgress,
      );
      setModelProgress(null);
      props.onModelsChanged();
      const modelBytes =
        manifest[`/models/${props.model}`]?.size ?? 180 * 1024 ** 2;
      const nextPlan = planBatch(modelBytes, undefined, engineOf(props.model));
      setPlan(nextPlan);
      setPhase("running");
      await runBatch({
        files: props.files,
        indices,
        model: props.model,
        modelBytes,
        plan: nextPlan,
        signal: controller.signal,
        onStatus: (index, status) => rows[index]?.setStatus(status),
        save: download,
      });
      setPhase("done");
    } catch (failure) {
      setModelProgress(null);
      // Unfinished images return to the queue so they can be resumed.
      statuses.forEach((status, index) => {
        if (!finished.has(status.kind))
          rows[index]?.setStatus({ kind: "queued" });
      });
      setPhase("cancelled");
      if (!controller.signal.aborted)
        setError(
          failure instanceof Error
            ? failure.message
            : "The batch stopped unexpectedly. Please try again.",
        );
    } finally {
      active = null;
      props.onBusy(false);
      props.onModelsChanged();
    }
  }

  const pending = () =>
    statuses.flatMap((status, index) =>
      status.kind === "queued" ? [index] : [],
    );
  const failedRows = () =>
    statuses.flatMap((status, index) =>
      status.kind === "failed" ? [index] : [],
    );

  onSettled(() => {
    void run(rows.map((_, index) => index));
    return () => {
      active?.abort();
      props.onBusy(false);
    };
  });

  return (
    <div class="batch-panel">
      <div class="batch-header">
        <div>
          <h2>
            {rows.length} images
            <Show when={props.ignored}>
              <span class="batch-ignored">
                {" "}
                · {props.ignored} other {props.ignored === 1 ? "file" : "files"}{" "}
                ignored
              </span>
            </Show>
          </h2>
          <p role="status" aria-live="polite">
            {summary()}
          </p>
        </div>
        <button
          class="icon-button"
          onClick={() => (running() ? active?.abort() : props.onClose())}
          aria-label={running() ? "Cancel batch" : "Close batch"}
          title={running() ? "Cancel batch" : "Close batch"}
        >
          <Icon name="close" />
        </button>
      </div>
      <progress
        class="batch-progress"
        max={rows.length}
        value={counts().done}
        aria-label="Batch progress"
      />
      <p class="batch-note">
        Each cutout downloads as soon as it’s ready, then leaves memory. If your
        browser asks, allow multiple downloads.
        <Show when={plan()}>
          {(current) => (
            <>
              {" "}
              Processing up to {current().workers} at a time within about{" "}
              {formatBytes(current().budget)} of memory.
            </>
          )}
        </Show>
      </p>
      <Show when={error()}>
        <p class="batch-error" role="alert">
          {error()}
        </p>
      </Show>
      <ol class="batch-list" aria-label="Images in this batch">
        <For each={rows}>
          {(row) => (
            <li class="batch-row" data-status={row.status().kind}>
              <span class="batch-name" title={row.path}>
                {row.path}
              </span>
              <span class="batch-state">
                <Show
                  when={row.status().kind === "saved"}
                  fallback={
                    <Show
                      when={
                        row.status().kind === "processing" ||
                        row.status().kind === "checking"
                      }
                    >
                      <span class="spinner spinner--small" />
                    </Show>
                  }
                >
                  <Icon name="check" />
                </Show>
                {statusLabel(row.status(), phase())}
              </span>
            </li>
          )}
        </For>
      </ol>
      <div class="batch-actions">
        <Show
          when={!running()}
          fallback={
            <button
              class="button button--secondary"
              onClick={() => active?.abort()}
            >
              Cancel
            </button>
          }
        >
          <Show when={counts().failed}>
            <button
              class="button button--secondary"
              onClick={() => void run(failedRows())}
            >
              Retry failed
            </button>
          </Show>
          <Show when={phase() === "cancelled" && rows.length > counts().done}>
            <button
              class="button button--secondary"
              onClick={() => void run(pending())}
            >
              Resume
            </button>
          </Show>
          <button class="button button--primary" onClick={props.onClose}>
            Done
          </button>
        </Show>
      </div>
    </div>
  );
}
