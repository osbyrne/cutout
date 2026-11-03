import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { Effect, Schema } from "effect";
import { registerSW } from "virtual:pwa-register";
import { Icon } from "./Icon";
import {
  outputFilename,
  readImage,
  removeImage,
  type ImageSource,
  type Workspace,
} from "./image";
import { ModelId, models, type Manifest } from "./model-catalog";
import {
  downloadModel,
  downloadedModels,
  readManifest,
  removeModel,
} from "./models";

const backgrounds = [
  { name: "Transparency", value: "transparent", color: "" },
  { name: "White", value: "white", color: "#ffffff" },
  { name: "Dark", value: "dark", color: "#263e36" },
  { name: "Lavender", value: "lavender", color: "#ded8f2" },
] satisfies { name: string; value: string; color: string }[];

function preferredModel(): ModelId {
  try {
    const stored = localStorage.getItem("cutout-model");
    if (Schema.is(ModelId)(stored)) return stored;
  } catch {}
  return "isnet_fp16";
}

type ModelAction =
  | { kind: "checking" }
  | { kind: "idle" }
  | { kind: "downloading"; progress: number }
  | { kind: "removing" };

export function App() {
  const [workspace, setWorkspace] = createSignal<Workspace>({ kind: "empty" });
  const [notice, setNotice] = createSignal<{
    message: string;
    kind: "info" | "error";
  } | null>(null);
  const [dragging, setDragging] = createSignal(false);
  const [view, setView] = createSignal<"result" | "compare">("result");
  const [background, setBackground] = createSignal("transparent");
  const [split, setSplit] = createSignal(50);
  const [copyStatus, setCopyStatus] = createSignal<
    "idle" | "copying" | "copied"
  >("idle");
  const [pastePending, setPastePending] = createSignal(false);
  const [samplePending, setSamplePending] = createSignal(false);
  const [updateReady, setUpdateReady] = createSignal(false);
  const [offline, setOffline] = createSignal(!navigator.onLine);
  const [selectedModel, setSelectedModel] =
    createSignal<ModelId>(preferredModel());
  const [catalog, setCatalog] = createSignal<Manifest | null>(null);
  const [savedModels, setSavedModels] = createSignal<ModelId[] | null>(null);
  const [modelAction, setModelAction] = createSignal<ModelAction>({
    kind: "checking",
  });
  const [modelError, setModelError] = createSignal<string | null>(null);
  let modelDownload: AbortController | null = null;
  let input: HTMLInputElement | undefined;
  let outputPanel: HTMLDivElement | undefined;
  let active: AbortController | null = null;
  let generation = 0;
  let dragDepth = 0;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  let updateServiceWorker:
    ((reloadPage?: boolean) => Promise<void>) | undefined;
  const ownedUrls = new Set<string>();

  const busy = createMemo(
    () => workspace().kind === "reading" || workspace().kind === "processing",
  );
  const modelBusy = createMemo(() => modelAction().kind !== "idle");
  const selectedDownloaded = createMemo(
    () => savedModels()?.includes(selectedModel()) ?? false,
  );
  const modelProgress = createMemo(() => {
    const action = modelAction();
    return action.kind === "downloading" ? action.progress : null;
  });
  const downloadedNames = createMemo(() =>
    models
      .filter((model) => savedModels()?.includes(model.id))
      .map((model) => model.name)
      .join(", "),
  );
  const result = createMemo(() => {
    const state = workspace();
    return state.kind === "ready" ? state : null;
  });
  const source = createMemo(() => {
    const state = workspace();
    return "source" in state ? state.source : null;
  });
  const progress = createMemo(() => {
    const state = workspace();
    return state.kind === "processing" ? state : null;
  });
  const failed = createMemo(() => {
    const state = workspace();
    return state.kind === "failed" ? state : null;
  });
  const previewColor = createMemo(
    () => backgrounds.find((item) => item.value === background())?.color ?? "",
  );
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform)
    ? "⌘ V"
    : "Ctrl V";

  function inform(message: string, kind: "info" | "error" = "info") {
    clearTimeout(noticeTimer);
    setNotice({ message, kind });
    noticeTimer = setTimeout(
      () => setNotice(null),
      kind === "error" ? 12_000 : 7_000,
    );
  }

  function clearImages() {
    for (const url of ownedUrls) URL.revokeObjectURL(url);
    ownedUrls.clear();
  }

  function selectModel(id: ModelId) {
    setSelectedModel(id);
    setModelError(null);
    try {
      localStorage.setItem("cutout-model", id);
    } catch {}
  }

  async function refreshModels() {
    try {
      const manifest = await readManifest();
      setCatalog(manifest);
      setSavedModels(await downloadedModels(manifest));
    } catch {
      setSavedModels(null);
      setModelError("Downloads couldn’t be checked. Reconnect and try again.");
    }
  }

  async function manageModel() {
    if (busy() || modelBusy()) return;
    const id = selectedModel();
    const removing = selectedDownloaded();
    const controller = new AbortController();
    modelDownload = controller;
    setModelError(null);
    setModelAction(
      removing ? { kind: "removing" } : { kind: "downloading", progress: 0 },
    );
    try {
      const manifest = await readManifest();
      setCatalog(manifest);
      if (removing) await removeModel(manifest, id);
      else
        await downloadModel(manifest, id, controller.signal, (progress) =>
          setModelAction({ kind: "downloading", progress }),
        );
    } catch (error) {
      if (!controller.signal.aborted)
        setModelError(
          error instanceof Error
            ? error.message
            : "The model couldn’t be updated. Please try again.",
        );
    } finally {
      await refreshModels();
      modelDownload = null;
      setModelAction({ kind: "idle" });
    }
  }

  function reset() {
    generation++;
    active?.abort();
    active = null;
    clearImages();
    setWorkspace({ kind: "empty" });
    setCopyStatus("idle");
    clearTimeout(copiedTimer);
    setView("result");
    setBackground("transparent");
  }

  function start(file: File) {
    if (modelBusy() && modelAction().kind !== "checking") {
      inform("Wait for the model update to finish, then try your image again.");
      return;
    }
    reset();
    setNotice(null);
    const job = generation;
    const controller = new AbortController();
    active = controller;
    let jobSource: ImageSource | null = null;
    const model = selectedModel();
    setWorkspace({ kind: "reading" });
    if (matchMedia("(max-width: 720px)").matches) {
      outputPanel?.scrollIntoView({
        block: "start",
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
      });
    }
    const program = Effect.gen(function* () {
      const imageSource = yield* readImage(file);
      jobSource = imageSource;
      ownedUrls.add(imageSource.url);
      setWorkspace({
        kind: "processing",
        source: imageSource,
        detail: "Getting the background remover ready…",
        progress: null,
      });
      if (
        import.meta.env.PROD &&
        "serviceWorker" in navigator &&
        !navigator.serviceWorker.controller
      ) {
        yield* Effect.tryPromise({
          try: async (signal) => {
            const ready = new Promise<void>((resolve) => {
              const finish = () => {
                navigator.serviceWorker.removeEventListener(
                  "controllerchange",
                  finish,
                );
                signal.removeEventListener("abort", finish);
                clearTimeout(timer);
                resolve();
              };
              const timer = setTimeout(finish, 5_000);
              navigator.serviceWorker.addEventListener(
                "controllerchange",
                finish,
                { once: true, signal },
              );
              signal.addEventListener("abort", finish, { once: true });
              if (navigator.serviceWorker.controller) finish();
            });
            await ready;
          },
          catch: () =>
            "Offline setup couldn’t finish. Reload the app while online and try again.",
        });
      }
      yield* Effect.tryPromise({
        try: async (signal) => {
          const manifest = await readManifest();
          setCatalog(manifest);
          await downloadModel(manifest, model, signal, (percent) => {
            if (job !== generation) return;
            setWorkspace({
              kind: "processing",
              source: imageSource,
              detail: `Loading the model · ${percent}%`,
              progress: percent,
            });
          });
          if (job === generation)
            setSavedModels(await downloadedModels(manifest));
        },
        catch: (error) =>
          error instanceof Error
            ? error.message
            : "The model couldn’t be downloaded. Check your connection and try again.",
      });
      const image = yield* removeImage(imageSource, model, (message) => {
        if (job !== generation) return;
        if (message.key.startsWith("fetch:")) {
          setWorkspace({
            kind: "processing",
            source: imageSource,
            detail: "Loading the model…",
            progress: null,
          });
        } else {
          const detail = message.key.includes("encode")
            ? "Preparing your transparent PNG…"
            : "Finding the good part…";
          setWorkspace({
            kind: "processing",
            source: imageSource,
            detail,
            progress: null,
          });
        }
      });
      if (job !== generation) return;
      const url = URL.createObjectURL(image);
      ownedUrls.add(url);
      setWorkspace({ kind: "ready", source: imageSource, image, url });
    }).pipe(
      Effect.match({
        onFailure: (message) => {
          if (job !== generation) return;
          if (jobSource)
            setWorkspace({ kind: "failed", source: jobSource, message });
          else {
            setWorkspace({ kind: "empty" });
            inform(message, "error");
          }
        },
        onSuccess: () => undefined,
      }),
    );
    void Effect.runPromise(program, { signal: controller.signal })
      .catch(() => {
        if (job === generation) {
          setWorkspace({ kind: "empty" });
          clearImages();
          inform(
            "The background remover stopped unexpectedly. Please try again.",
            "error",
          );
        }
      })
      .finally(() => {
        if (active === controller) active = null;
        void refreshModels();
      });
  }

  function accept(files: FileList | File[]) {
    const file = files[0];
    if (!file) {
      inform(
        "No picture found. Choose an image file or paste a copied picture.",
        "error",
      );
      return;
    }
    start(file);
    if (files.length > 1)
      inform("One picture at a time — working on the first image.");
  }

  async function pasteImage() {
    const requestedAt = generation;
    if (!navigator.clipboard?.read) {
      inform(
        `Press ${shortcut} anywhere on this page to paste a picture, or use Upload image.`,
      );
      return;
    }
    setPastePending(true);
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const type = item.types.find((value) =>
          ["image/png", "image/jpeg", "image/webp", "image/avif"].includes(
            value,
          ),
        );
        if (type) {
          const blob = await item.getType(type);
          if (requestedAt !== generation) return;
          start(new File([blob], `clipboard.${type.split("/")[1]}`, { type }));
          return;
        }
      }
      inform(
        "Your clipboard doesn’t contain a picture. Copy an image first, or use Upload image.",
        "error",
      );
    } catch {
      inform(
        `Clipboard access wasn’t available. Press ${shortcut} to paste directly, or use Upload image.`,
      );
    } finally {
      setPastePending(false);
    }
  }

  async function copyImage() {
    const image = result();
    if (!image || copyStatus() === "copying") return;
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
      inform(
        "This browser can’t copy pictures. Download your PNG instead.",
        "error",
      );
      return;
    }
    setCopyStatus("copying");
    try {
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": image.image }),
      ]);
      if (result()?.url !== image.url) return;
      setCopyStatus("copied");
      copiedTimer = setTimeout(() => setCopyStatus("idle"), 2500);
    } catch {
      setCopyStatus("idle");
      inform(
        "Copying wasn’t allowed by your browser. Download the PNG, or allow clipboard access and try again.",
        "error",
      );
    }
  }

  async function trySample() {
    const requestedAt = generation;
    setSamplePending(true);
    try {
      const response = await fetch("/samples/dog.jpg");
      if (!response.ok) throw new Error("Sample unavailable");
      const blob = await response.blob();
      if (requestedAt === generation)
        start(new File([blob], "good-dog.jpg", { type: "image/jpeg" }));
    } catch {
      inform(
        "The sample couldn’t be loaded. Try uploading your own image.",
        "error",
      );
    } finally {
      setSamplePending(false);
    }
  }

  onSettled(() => {
    void refreshModels().finally(() => setModelAction({ kind: "idle" }));
    const paste = (event: ClipboardEvent) => {
      const files = event.clipboardData?.files;
      if (files?.length) {
        event.preventDefault();
        accept(files);
      }
    };
    const dragEnter = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes("Files")) {
        event.preventDefault();
        dragDepth++;
        setDragging(true);
      }
    };
    const dragLeave = () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) setDragging(false);
    };
    const dragOver = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    };
    const drop = (event: DragEvent) => {
      event.preventDefault();
      dragDepth = 0;
      setDragging(false);
      if (event.dataTransfer?.files.length) accept(event.dataTransfer.files);
    };
    const online = () => setOffline(!navigator.onLine);
    const blur = () => {
      dragDepth = 0;
      setDragging(false);
    };
    document.addEventListener("paste", paste);
    window.addEventListener("dragenter", dragEnter);
    window.addEventListener("dragleave", dragLeave);
    window.addEventListener("dragover", dragOver);
    window.addEventListener("drop", drop);
    window.addEventListener("blur", blur);
    window.addEventListener("online", online);
    window.addEventListener("offline", online);
    updateServiceWorker = registerSW({
      onNeedRefresh: () => setUpdateReady(true),
      onRegisterError: () =>
        inform(
          "Offline setup couldn’t finish. Keep this tab online and reload to try again.",
        ),
    });
    return () => {
      modelDownload?.abort();
      reset();
      clearTimeout(noticeTimer);
      clearTimeout(copiedTimer);
      document.removeEventListener("paste", paste);
      window.removeEventListener("dragenter", dragEnter);
      window.removeEventListener("dragleave", dragLeave);
      window.removeEventListener("dragover", dragOver);
      window.removeEventListener("drop", drop);
      window.removeEventListener("blur", blur);
      window.removeEventListener("online", online);
      window.removeEventListener("offline", online);
    };
  });

  return (
    <>
      <a class="skip-link" href="#workspace">
        Skip to background remover
      </a>
      <main>
        <h1 class="sr-only">Background remover</h1>

        <section
          id="workspace"
          class="workspace card"
          aria-label="Background remover"
          aria-busy={busy() ? "true" : "false"}
        >
          <div class="input-panel">
            <div class="drop-area">
              <button
                class="button button--primary paste-button"
                disabled={pastePending() || modelBusy()}
                onClick={() => void pasteImage()}
              >
                <Icon name="paste" />
                {pastePending() ? "Opening clipboard…" : "Paste image"}
                <kbd>{shortcut}</kbd>
              </button>
              <div class="or-divider">
                <span />
                or
                <span />
              </div>
              <button
                class="button button--secondary upload-button"
                disabled={modelBusy()}
                onClick={() => input?.click()}
              >
                <Icon name="upload" />
                Upload image
              </button>
              <input
                ref={(element) => {
                  input = element;
                }}
                class="sr-only"
                type="file"
                accept="image/jpeg,image/png,image/webp,image/avif"
                aria-label="Upload an image"
                onChange={(event) => {
                  const files = event.currentTarget.files;
                  if (files?.length) accept(files);
                  event.currentTarget.value = "";
                }}
              />
              <small>JPG, PNG, WebP or AVIF · Up to 20 MB / 16 MP</small>
            </div>
          </div>

          <div
            ref={(element) => {
              outputPanel = element;
            }}
            class="output-panel"
          >
            <Show when={source() || busy()}>
              <div class="output-heading">
                <button
                  class="icon-button"
                  onClick={reset}
                  aria-label={busy() ? "Cancel processing" : "Clear image"}
                  title={busy() ? "Cancel processing" : "Clear image"}
                >
                  <Icon name="close" />
                </button>
              </div>
            </Show>
            <Show
              when={source()}
              fallback={
                <div class="sample-preview checkerboard">
                  <Show
                    when={workspace().kind === "reading"}
                    fallback={
                      <div class="sample-photo">
                        <img
                          src="/samples/dog.jpg"
                          alt="Sample photo of a pug"
                          width="800"
                          height="1000"
                        />
                      </div>
                    }
                  >
                    <div class="processing-overlay">
                      <span class="spinner" />
                      <strong>Opening your picture…</strong>
                      <button class="button button--secondary" onClick={reset}>
                        Cancel
                      </button>
                    </div>
                  </Show>
                </div>
              }
            >
              {(currentSource) => (
                <>
                  <div
                    class={`image-stage ${background() === "transparent" ? "checkerboard" : ""}`}
                    style={{ "background-color": previewColor() || undefined }}
                  >
                    <Show
                      when={result()}
                      fallback={
                        <img
                          class="source-image"
                          src={currentSource().url}
                          alt="Your original picture"
                        />
                      }
                    >
                      {(ready) => (
                        <>
                          <img
                            class="result-image"
                            src={ready().url}
                            alt="Your image with its background removed"
                          />
                          <Show when={view() === "compare"}>
                            <img
                              class="compare-original"
                              src={currentSource().url}
                              alt="Original image for comparison"
                              style={{
                                "clip-path": `inset(0 ${100 - split()}% 0 0)`,
                              }}
                            />
                            <div
                              class="comparison-line"
                              style={{ left: `${split()}%` }}
                            >
                              <span>
                                <Icon name="chevrons" />
                              </span>
                            </div>
                            <span class="comparison-label original-label">
                              Original
                            </span>
                            <span class="comparison-label result-label">
                              Cutout
                            </span>
                            <input
                              class="comparison-slider"
                              type="range"
                              min="0"
                              max="100"
                              value={split()}
                              aria-label="Before and after comparison"
                              aria-valuetext={`${split()}% original image`}
                              onInput={(event) =>
                                setSplit(event.currentTarget.valueAsNumber)
                              }
                            />
                          </Show>
                        </>
                      )}
                    </Show>
                    <Show when={progress()}>
                      {(state) => (
                        <div class="processing-overlay">
                          <span class="spinner" />
                          <strong>{state().detail}</strong>
                          <Show when={state().progress !== null}>
                            <progress
                              max="100"
                              value={state().progress ?? 0}
                              aria-label="Model download progress"
                            />
                          </Show>
                          <p>
                            The first picture downloads a model (~96 MB).
                            <br />
                            Your next one will use the cached copy.
                          </p>
                          <button
                            class="button button--secondary"
                            onClick={reset}
                          >
                            Cancel
                          </button>
                        </div>
                      )}
                    </Show>
                    <Show when={failed()}>
                      {(state) => (
                        <div
                          class="processing-overlay error-overlay"
                          role="alert"
                        >
                          <Icon name="info" />
                          <strong>Background removal failed.</strong>
                          <p>{state().message}</p>
                          <button
                            class="button button--primary"
                            onClick={() => start(state().source.file)}
                          >
                            Try again
                          </button>
                          <button
                            class="button button--tertiary"
                            onClick={reset}
                          >
                            Choose another picture
                          </button>
                        </div>
                      )}
                    </Show>
                  </div>
                  <div class="image-metadata">
                    <span title={currentSource().file.name}>
                      {currentSource().file.name}
                    </span>
                    <span>
                      {currentSource().width} × {currentSource().height}
                    </span>
                  </div>
                </>
              )}
            </Show>

            <Show
              when={result()}
              fallback={
                <div class="sample-action">
                  <button
                    class="text-button"
                    onClick={() => void trySample()}
                    disabled={samplePending() || modelBusy()}
                  >
                    {samplePending() ? "Loading…" : "Try sample"}
                    <Icon name="arrow" />
                  </button>
                </div>
              }
            >
              {(ready) => (
                <div class="result-controls">
                  <div class="preview-options">
                    <div
                      class="view-switch"
                      role="group"
                      aria-label="Preview view"
                    >
                      <button
                        aria-pressed={view() === "result" ? "true" : "false"}
                        onClick={() => setView("result")}
                      >
                        Result
                      </button>
                      <button
                        aria-pressed={view() === "compare" ? "true" : "false"}
                        onClick={() => setView("compare")}
                      >
                        Compare
                      </button>
                    </div>
                    <div
                      class="swatches"
                      role="group"
                      aria-label="Preview background"
                    >
                      <For each={backgrounds}>
                        {(item) => (
                          <button
                            class={`swatch ${item.value === "transparent" ? "checkerboard" : ""}`}
                            style={{
                              "background-color": item.color || undefined,
                            }}
                            aria-label={`${item.name} preview background`}
                            aria-pressed={
                              background() === item.value ? "true" : "false"
                            }
                            title={`${item.name} (preview only)`}
                            onClick={() => setBackground(item.value)}
                          />
                        )}
                      </For>
                    </div>
                  </div>
                  <div class="export-actions">
                    <button
                      class="button button--primary"
                      onClick={() => void copyImage()}
                      disabled={copyStatus() === "copying"}
                    >
                      <Icon
                        name={copyStatus() === "copied" ? "check" : "copy"}
                      />
                      {copyStatus() === "copied"
                        ? "Copied!"
                        : copyStatus() === "copying"
                          ? "Copying…"
                          : "Copy image"}
                    </button>
                    <a
                      class="button button--secondary"
                      href={ready().url}
                      download={outputFilename(ready().source.file.name)}
                    >
                      <Icon name="download" />
                      Download PNG
                    </a>
                  </div>
                </div>
              )}
            </Show>
          </div>
        </section>

        <section
          class="model-menu"
          aria-labelledby="model-heading"
          aria-busy={modelBusy() ? "true" : "false"}
        >
          <div class="model-summary">
            <h2 id="model-heading">Model</h2>
            <p role="status">
              {modelAction().kind === "checking"
                ? "Checking downloads…"
                : savedModels() === null
                  ? "Downloads unavailable"
                  : downloadedNames()
                    ? `Downloaded on this device: ${downloadedNames()}`
                    : "No model downloaded"}
            </p>
          </div>
          <div class="model-controls">
            <label class="sr-only" for="model-select">
              Background removal model
            </label>
            <select
              id="model-select"
              value={selectedModel()}
              disabled={busy() || modelBusy()}
              onChange={(event) => {
                const id = event.currentTarget.value;
                if (Schema.is(ModelId)(id)) selectModel(id);
              }}
            >
              <For each={models}>
                {(model) => {
                  const size = () => catalog()?.[`/models/${model.id}`]?.size;
                  return (
                    <option value={model.id}>
                      {model.name} · {model.description}
                      {size()
                        ? ` · ${Math.round((size() ?? 0) / 1_000_000)} MB`
                        : ""}
                      {savedModels()?.includes(model.id) ? " · Downloaded" : ""}
                    </option>
                  );
                }}
              </For>
            </select>
            <button
              class="button button--secondary"
              disabled={busy() || modelBusy()}
              onClick={() => void manageModel()}
            >
              {modelAction().kind === "removing"
                ? "Removing…"
                : modelProgress() !== null
                  ? `Downloading · ${modelProgress()}%`
                  : selectedDownloaded()
                    ? "Remove model"
                    : downloadedNames()
                      ? "Download and replace"
                      : "Download model"}
            </button>
          </div>
          <Show when={modelProgress() !== null}>
            <div class="model-download-progress">
              <progress
                value={modelProgress() ?? 0}
                max="100"
                aria-label="Model download"
              />
              <button
                class="text-button"
                onClick={() => modelDownload?.abort()}
              >
                Cancel download
              </button>
            </div>
          </Show>
          <Show when={modelError()}>
            <p class="model-error" role="alert">
              {modelError()}
            </p>
          </Show>
        </section>
      </main>

      <Show when={notice()}>
        {(item) => (
          <div
            class={`toast ${item().kind === "error" ? "toast-error" : ""}`}
            role={item().kind === "error" ? "alert" : "status"}
          >
            <Icon name="info" />
            <span>{item().message}</span>
            <button
              class="icon-button"
              aria-label="Dismiss notification"
              onClick={() => setNotice(null)}
            >
              <Icon name="close" />
            </button>
          </div>
        )}
      </Show>
      <Show when={offline()}>
        <div class="offline-indicator" role="status">
          <span class="live-dot" />
          You’re offline · cached models work here
        </div>
      </Show>
      <Show when={updateReady()}>
        <div class="update-banner" role="status">
          <span>An update is available. Save your result before updating.</span>
          <button
            class="button button--primary"
            disabled={busy() || modelBusy()}
            onClick={() => void updateServiceWorker?.(true)}
          >
            Update app
          </button>
          <button
            class="icon-button"
            onClick={() => setUpdateReady(false)}
            aria-label="Dismiss update"
          >
            <Icon name="close" />
          </button>
        </div>
      </Show>
      <Show when={dragging()}>
        <div class="drag-overlay" aria-hidden="true">
          <Icon name="upload" />
          <strong>Drop an image here</strong>
        </div>
      </Show>
      <div class="sr-only" role="status" aria-live="polite">
        {workspace().kind === "ready"
          ? "Background removed. Your transparent image is ready to copy or download."
          : workspace().kind === "processing"
            ? "Removing background. Please wait."
            : ""}
      </div>
    </>
  );
}
