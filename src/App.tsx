import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { registerSW } from "virtual:pwa-register";
import { Icon } from "./Icon";
import { BatchPanel } from "./BatchPanel";
import { RestoreEditor } from "./RestoreEditor";
import { filesFromEntries, type BatchFile } from "./batch";
import {
  asSupportedImage,
  outputFilename,
  readImage,
  removeImage,
  type ImageSource,
  type Workspace,
} from "./image";
import {
  engineOf,
  fallbackModel,
  ModelId,
  models,
  webgpuModel,
  type Manifest,
} from "./model-catalog";
import {
  downloadModel,
  downloadedModels,
  downloadedModelsEffect,
  ensureModelEffect,
  readManifest,
  removeModel,
} from "./models";
import { supportsWebGpuModel } from "./webgpu";

/** The model the user chose earlier, if any. */
function storedModel(): ModelId | null {
  try {
    const stored = localStorage.getItem("cutout-model");
    if (Schema.is(ModelId)(stored)) return stored;
  } catch {}
  return null;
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
  const [edited, setEdited] = createSignal<{ image: Blob; url: string } | null>(
    null,
  );
  const [editingBusy, setEditingBusy] = createSignal(false);
  const [copyStatus, setCopyStatus] = createSignal<
    "idle" | "copying" | "copied"
  >("idle");
  const [pastePending, setPastePending] = createSignal(false);
  const [samplePending, setSamplePending] = createSignal(false);
  const [updateReady, setUpdateReady] = createSignal(false);
  const [offline, setOffline] = createSignal(!navigator.onLine);
  const stored = storedModel();
  const [selectedModel, setSelectedModel] = createSignal<ModelId>(
    stored ?? fallbackModel,
  );
  const [webgpuSupported, setWebgpuSupported] = createSignal<boolean | null>(
    null,
  );
  const [catalog, setCatalog] = createSignal<Manifest | null>(null);
  const [savedModels, setSavedModels] = createSignal<ModelId[] | null>(null);
  const [modelAction, setModelAction] = createSignal<ModelAction>({
    kind: "checking",
  });
  const [modelError, setModelError] = createSignal<string | null>(null);
  const [batch, setBatch] = createSignal<{
    files: BatchFile[];
    ignored: number;
  } | null>(null);
  const [batchBusy, setBatchBusy] = createSignal(false);
  let modelDownload: AbortController | null = null;
  let input: HTMLInputElement | undefined;
  let folderInput: HTMLInputElement | undefined;
  let active: AbortController | null = null;
  let generation = 0;
  let dragDepth = 0;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  let updateServiceWorker:
    ((reloadPage?: boolean) => Promise<void>) | undefined;
  const ownedUrls = new Set<string>();

  let disposed = false;
  let modelChosen = false;
  let pendingStartup: (() => void) | null = null;
  /**
   * BiRefNet is the default where the browser can run it on WebGPU. A model
   * the user chose stays selected, unless this browser can't run it.
   */
  const modelChoice = supportsWebGpuModel().then((supported) => {
    if (disposed) return;
    setWebgpuSupported(supported);
    if (supported && !stored) setSelectedModel(webgpuModel);
    else if (!supported && engineOf(selectedModel()) === "webgpu")
      setSelectedModel(fallbackModel);
    modelChosen = true;
    const queued = pendingStartup;
    pendingStartup = null;
    queued?.();
  });

  const busy = createMemo(
    () =>
      batchBusy() ||
      workspace().kind === "reading" ||
      workspace().kind === "processing",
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
  const modelSizeLabel = createMemo(() => {
    const size = catalog()?.[`/models/${selectedModel()}`]?.size;
    return size ? `${Math.round(size / 1_000_000)} MB` : null;
  });
  const result = createMemo(() => {
    const state = workspace();
    return state.kind === "ready" ? state : null;
  });
  const source = createMemo(() => {
    const state = workspace();
    return "source" in state ? state.source : null;
  });
  const exportImage = createMemo(() => edited() ?? result());
  const progress = createMemo(() => {
    const state = workspace();
    return state.kind === "processing" ? state : null;
  });
  const failed = createMemo(() => {
    const state = workspace();
    return state.kind === "failed" ? state : null;
  });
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

  async function manageModel(action: "download" | "delete") {
    if (busy() || modelBusy()) return;
    const id = selectedModel();
    const removing = action === "delete";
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
    setBatch(null);
    setEdited(null);
    setEditingBusy(false);
    setWorkspace({ kind: "empty" });
    setCopyStatus("idle");
    clearTimeout(copiedTimer);
    setView("result");
  }

  function updateEditedImage(image: Blob | null) {
    const previous = edited();
    if (previous) {
      URL.revokeObjectURL(previous.url);
      ownedUrls.delete(previous.url);
    }
    if (image) {
      const url = URL.createObjectURL(image);
      ownedUrls.add(url);
      setEdited({ image, url });
    } else setEdited(null);
    clearTimeout(copiedTimer);
    setCopyStatus("idle");
  }

  function start(file: File) {
    if (!modelChosen) {
      pendingStartup = () => start(file);
      return;
    }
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
      const manifest = yield* ensureModelEffect(model, (percent) => {
        if (job !== generation) return;
        setWorkspace({
          kind: "processing",
          source: imageSource,
          detail: `Downloading the model · ${percent}%`,
          progress: percent,
        });
      });
      setCatalog(manifest);
      if (job === generation)
        setSavedModels(yield* downloadedModelsEffect(manifest));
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
            : "";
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
        onFailure: (error) => {
          if (job !== generation) return;
          if (jobSource)
            setWorkspace({
              kind: "failed",
              source: jobSource,
              message: error.message,
            });
          else {
            setWorkspace({ kind: "empty" });
            inform(error.message, "error");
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

  /**
   * One chosen file opens in the editor. Several files, or a folder, start a
   * batch that downloads each cutout as it finishes. Folders and multiple
   * selections keep only supported images.
   */
  function acceptFiles(entries: BatchFile[], folder = false) {
    if (batchBusy()) {
      inform("Wait for the current batch to finish, or cancel it first.");
      return;
    }
    if (!modelChosen) {
      pendingStartup = () => acceptFiles(entries, folder);
      return;
    }
    if (modelBusy() && modelAction().kind !== "checking") {
      inform(
        "Wait for the model update to finish, then try your images again.",
      );
      return;
    }
    const only = entries[0];
    if (!only) {
      inform(
        folder
          ? "That folder is empty. Choose a folder with JPG, PNG, WebP, or AVIF images."
          : "No picture found. Choose an image file or paste a copied picture.",
        "error",
      );
      return;
    }
    if (entries.length === 1 && !folder) {
      start(only.file);
      return;
    }
    const images = entries
      .flatMap((entry) => {
        const file = asSupportedImage(entry.file);
        return file ? [{ file, path: entry.path }] : [];
      })
      .sort((a, b) =>
        a.path.localeCompare(b.path, undefined, { numeric: true }),
      );
    const ignored = entries.length - images.length;
    const first = images[0];
    if (!first) {
      inform("No JPG, PNG, WebP, or AVIF images were found.", "error");
      return;
    }
    if (images.length === 1) {
      start(first.file);
      if (ignored)
        inform(`Ignored ${ignored} other ${ignored === 1 ? "file" : "files"}.`);
      return;
    }
    reset();
    setNotice(null);
    setBatch({ files: images, ignored });
  }

  function accept(files: FileList | File[], folder = false) {
    acceptFiles(
      Array.from(files, (file) => ({
        file,
        path: file.webkitRelativePath || file.name,
      })),
      folder,
    );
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
    const image = exportImage();
    if (!image || editingBusy() || copyStatus() === "copying") return;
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
      if (exportImage()?.url !== image.url) return;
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
    void Promise.all([refreshModels(), modelChoice]).finally(() =>
      setModelAction({ kind: "idle" }),
    );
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
      const data = event.dataTransfer;
      if (!data) return;
      // Entries must be read during the drop event, before it returns.
      const entries = Array.from(data.items).flatMap((item) => {
        const entry = item.kind === "file" ? item.webkitGetAsEntry() : null;
        return entry ? [entry] : [];
      });
      if (entries.some((entry) => entry.isDirectory)) {
        void filesFromEntries(entries)
          .then((files) => acceptFiles(files, true))
          .catch(() =>
            inform(
              "That folder couldn’t be read. Try Upload folder instead.",
              "error",
            ),
          );
      } else if (data.files.length) accept(data.files);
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
      disposed = true;
      pendingStartup = null;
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
          <Show when={batch()} keyed>
            {(current) => (
              <BatchPanel
                files={current.files}
                ignored={current.ignored}
                model={selectedModel()}
                onClose={() => setBatch(null)}
                onBusy={setBatchBusy}
                onModelsChanged={() => void refreshModels()}
              />
            )}
          </Show>
          <Show
            when={!batch() && (source() || busy())}
            fallback={
              <Show when={!batch()}>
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
                      multiple
                      accept="image/jpeg,image/png,image/webp,image/avif"
                      aria-label="Upload an image"
                      onChange={(event) => {
                        const files = event.currentTarget.files;
                        if (files?.length) accept(files);
                        event.currentTarget.value = "";
                      }}
                    />
                    <button
                      class="button button--tertiary folder-button"
                      disabled={modelBusy()}
                      onClick={() => folderInput?.click()}
                    >
                      <Icon name="folder" />
                      Upload folder
                    </button>
                    <input
                      ref={(element) => {
                        folderInput = element;
                        element.webkitdirectory = true;
                      }}
                      class="sr-only"
                      type="file"
                      multiple
                      aria-label="Upload a folder of images"
                      onChange={(event) => {
                        const files = event.currentTarget.files;
                        if (files) accept(files, true);
                        event.currentTarget.value = "";
                      }}
                    />
                    <button
                      class="text-button sample-button"
                      onClick={() => void trySample()}
                      disabled={samplePending() || modelBusy()}
                    >
                      {samplePending() ? "Loading…" : "Try sample"}
                      <Icon name="arrow" />
                    </button>
                  </div>
                </div>
              </Show>
            }
          >
            <div class="output-panel">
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
                  <div class="empty-preview checkerboard">
                    <Show when={workspace().kind === "reading"} fallback={null}>
                      <div class="processing-overlay">
                        <span class="spinner" />
                        <strong>Opening your picture…</strong>
                        <button
                          class="button button--secondary"
                          onClick={reset}
                        >
                          Cancel
                        </button>
                      </div>
                    </Show>
                  </div>
                }
              >
                {(currentSource) => (
                  <>
                    <Show
                      when={result()}
                      fallback={
                        <div class="image-stage checkerboard">
                          <img
                            class="source-image"
                            src={currentSource().url}
                            alt="Your original picture"
                          />
                          <Show when={progress()}>
                            {(state) => (
                              <div class="processing-overlay">
                                <span class="spinner" />
                                <Show when={state().detail}>
                                  <strong>{state().detail}</strong>
                                </Show>
                                <Show when={state().progress !== null}>
                                  <progress
                                    max="100"
                                    value={state().progress ?? 0}
                                    aria-label="Model download progress"
                                  />
                                </Show>
                                <Show when={state().progress !== null}>
                                  <p>
                                    Downloading the model once
                                    {modelSizeLabel()
                                      ? ` (~${modelSizeLabel()})`
                                      : ""}
                                    .<br />
                                    Next time it loads from this device.
                                  </p>
                                </Show>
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
                      }
                    >
                      {(ready) => (
                        <RestoreEditor
                          source={ready().source}
                          image={ready().image}
                          url={exportImage()?.url ?? ready().url}
                          compare={view() === "compare"}
                          onResultView={() => setView("result")}
                          onChange={updateEditedImage}
                          onBusy={setEditingBusy}
                          onError={(message) => inform(message, "error")}
                        />
                      )}
                    </Show>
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

              <Show when={result()}>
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
                          disabled={editingBusy()}
                          onClick={() => setView("result")}
                        >
                          Result
                        </button>
                        <button
                          aria-pressed={view() === "compare" ? "true" : "false"}
                          disabled={editingBusy()}
                          onClick={() => setView("compare")}
                        >
                          Compare
                        </button>
                      </div>
                    </div>
                    <div class="export-actions">
                      <button
                        class="button button--primary"
                        onClick={() => void copyImage()}
                        disabled={editingBusy() || copyStatus() === "copying"}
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
                        href={editingBusy() ? undefined : exportImage()?.url}
                        aria-disabled={editingBusy() ? "true" : undefined}
                        onClick={(event) => {
                          if (editingBusy()) event.preventDefault();
                        }}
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
          </Show>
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
                  const unavailable = () =>
                    model.engine === "webgpu" && webgpuSupported() === false;
                  return (
                    <option value={model.id} disabled={unavailable()}>
                      {model.name} · {model.description}
                      {unavailable() ? " · Needs WebGPU" : ""}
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
              onClick={() =>
                void manageModel(selectedDownloaded() ? "delete" : "download")
              }
            >
              {modelAction().kind === "removing"
                ? "Deleting…"
                : modelProgress() !== null
                  ? `Downloading · ${modelProgress()}%`
                  : selectedDownloaded()
                    ? "Delete model"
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
          <strong>Drop images or a folder here</strong>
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
