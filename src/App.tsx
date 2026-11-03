import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { Effect } from "effect";
import { registerSW } from "virtual:pwa-register";
import { Icon } from "./Icon";
import {
  outputFilename,
  readImage,
  removeImage,
  type ImageSource,
  type Workspace,
} from "./image";

type InstallPrompt = Event & { prompt: () => Promise<unknown> };
function isInstallPrompt(event: Event): event is InstallPrompt {
  return "prompt" in event && typeof event.prompt === "function";
}

const backgrounds = [
  { name: "Transparency", value: "transparent", color: "" },
  { name: "White", value: "white", color: "#ffffff" },
  { name: "Dark", value: "dark", color: "#263e36" },
  { name: "Lavender", value: "lavender", color: "#ded8f2" },
] satisfies { name: string; value: string; color: string }[];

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
  const [installed, setInstalled] = createSignal(false);
  const [updateReady, setUpdateReady] = createSignal(false);
  const [offline, setOffline] = createSignal(!navigator.onLine);
  let input: HTMLInputElement | undefined;
  let installDialog: HTMLDialogElement | undefined;
  let outputPanel: HTMLDivElement | undefined;
  let installPrompt: InstallPrompt | null = null;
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
    reset();
    setNotice(null);
    const job = generation;
    const controller = new AbortController();
    active = controller;
    let jobSource: ImageSource | null = null;
    const downloads = new Map<string, number>();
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
      const image = yield* removeImage(imageSource, (message) => {
        if (job !== generation) return;
        if (message.key.startsWith("fetch:")) {
          downloads.set(message.key, message.current);
          const bytes = [...downloads.values()].reduce(
            (sum, value) => sum + value,
            0,
          );
          setWorkspace({
            kind: "processing",
            source: imageSource,
            detail: `Loading the model · ${Math.min(100, Math.round((bytes / 99998062) * 100))}%`,
            progress: Math.min(100, (bytes / 99998062) * 100),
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

  async function install() {
    if (installPrompt) {
      try {
        await installPrompt.prompt();
        installPrompt = null;
      } catch {
        installDialog?.showModal();
      }
    } else installDialog?.showModal();
  }

  onSettled(() => {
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
    const beforeInstall = (event: Event) => {
      if (isInstallPrompt(event)) {
        event.preventDefault();
        installPrompt = event;
      }
    };
    const appInstalled = () => setInstalled(true);
    const online = () => setOffline(!navigator.onLine);
    const appMode = window.matchMedia("(display-mode: standalone)");
    setInstalled(appMode.matches);
    const modeChange = () => setInstalled(appMode.matches);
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
    window.addEventListener("beforeinstallprompt", beforeInstall);
    window.addEventListener("appinstalled", appInstalled);
    window.addEventListener("online", online);
    window.addEventListener("offline", online);
    appMode.addEventListener("change", modeChange);
    updateServiceWorker = registerSW({
      onNeedRefresh: () => setUpdateReady(true),
      onRegisterError: () =>
        inform(
          "Offline setup couldn’t finish. Keep this tab online and reload to try again.",
        ),
    });
    return () => {
      reset();
      clearTimeout(noticeTimer);
      clearTimeout(copiedTimer);
      document.removeEventListener("paste", paste);
      window.removeEventListener("dragenter", dragEnter);
      window.removeEventListener("dragleave", dragLeave);
      window.removeEventListener("dragover", dragOver);
      window.removeEventListener("drop", drop);
      window.removeEventListener("blur", blur);
      window.removeEventListener("beforeinstallprompt", beforeInstall);
      window.removeEventListener("appinstalled", appInstalled);
      window.removeEventListener("online", online);
      window.removeEventListener("offline", online);
      appMode.removeEventListener("change", modeChange);
    };
  });

  return (
    <>
      <a class="skip-link" href="#workspace">
        Skip to background remover
      </a>
      <header class="site-header">
        <a class="brand" href="/" aria-label="Cutout home">
          <span class="brand-mark">
            <Icon name="scissors" />
          </span>
          Cutout<span class="brand-dot">.</span>
        </a>
        <nav aria-label="Main navigation">
          <a class="nav-link" href="#how-it-works">
            How it works
          </a>
          <Show when={!installed()}>
            <button
              class="button button--secondary install-button"
              onClick={() => void install()}
            >
              <Icon name="download" />
              Install app
            </button>
          </Show>
        </nav>
      </header>

      <main>
        <section class="intro" aria-labelledby="headline">
          <span class="eyebrow">
            <span class="live-dot" />A little less background. A lot more
            possibility.
          </span>
          <h1 id="headline">
            Keep the{" "}
            <span class="good-part">
              good part
              <svg viewBox="0 0 330 18" aria-hidden="true">
                <path d="M4 12C88 1 218 1 325 8M31 15c99-7 205-6 265-3" />
              </svg>
            </span>
            .
          </h1>
          <p>
            Paste a picture. Lose the background.
            <br class="mobile-break" /> Take your next idea anywhere.
          </p>
        </section>

        <section
          id="workspace"
          class="workspace card"
          aria-label="Background remover"
          aria-busy={busy() ? "true" : "false"}
        >
          <div class="input-panel">
            <span class="section-label">
              <span class="step-number">01</span>Your picture, please.
            </span>
            <div class="drop-area">
              <div class="upload-illustration" aria-hidden="true">
                <span class="illustration-back" />
                <span class="illustration-front">
                  <Icon name="image" />
                  <span class="mini-sparkle">✦</span>
                </span>
                <span class="illustration-plus">+</span>
              </div>
              <h2>
                Drop the background.
                <br />
                Start with a picture.
              </h2>
              <p>
                Drag an image here, or paste one
                <br />
                straight from your clipboard.
              </p>
              <button
                class="button button--primary paste-button"
                disabled={pastePending()}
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
            <div class="privacy-note">
              <span class="privacy-icon">
                <Icon name="lock" />
              </span>
              <div>
                <strong>Your pictures stay yours.</strong>
                <p>Processed on your device. Never uploaded.</p>
              </div>
            </div>
          </div>

          <div
            ref={(element) => {
              outputPanel = element;
            }}
            class="output-panel"
          >
            <div class="output-heading">
              <span class="section-label">
                <span class="step-number">02</span>
                {result()
                  ? "Just the good part."
                  : "A little preview of the magic."}
              </span>
              <Show when={source() || busy()}>
                <button
                  class="icon-button"
                  onClick={reset}
                  aria-label={busy() ? "Cancel processing" : "Clear image"}
                  title={busy() ? "Cancel processing" : "Clear image"}
                >
                  <Icon name="close" />
                </button>
              </Show>
            </div>
            <Show
              when={source()}
              fallback={
                <div class="sample-preview checkerboard">
                  <Show
                    when={workspace().kind === "reading"}
                    fallback={
                      <>
                        <div class="sample-photo">
                          <img
                            src="/samples/dog.jpg"
                            alt="A pug waiting for its background to disappear"
                            width="800"
                            height="1000"
                          />
                          <span class="photo-tag">A very good subject.</span>
                        </div>
                        <span class="sample-sticker">
                          <Icon name="sparkle" />
                          Made for the spotlight.
                        </span>
                        <span class="sample-corner" aria-hidden="true">
                          ↗
                        </span>
                      </>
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
                          <strong>Let’s give that another go.</strong>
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
                  <span>No picture handy?</span>
                  <button
                    class="text-button"
                    onClick={() => void trySample()}
                    disabled={samplePending()}
                  >
                    {samplePending() ? "Loading…" : "Try this one"}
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
                  <p class="export-note">
                    Always exported with a transparent background.
                  </p>
                </div>
              )}
            </Show>
          </div>
        </section>

        <div class="under-workspace">
          <span>
            <Icon name="check" />
            No sign-up
          </span>
          <span>
            <Icon name="check" />
            No watermarks
          </span>
          <span>
            <Icon name="check" />
            Original dimensions
          </span>
        </div>

        <section
          class="how-section"
          id="how-it-works"
          aria-labelledby="how-heading"
        >
          <div class="how-intro">
            <span class="little-label">Less busywork. More making.</span>
            <h2 id="how-heading">
              Three steps.
              <br /> Endless possibilities.
            </h2>
            <p>
              For a presentation, a product shot,
              <br />
              or that very important dog sticker.
            </p>
          </div>
          <div class="how-steps">
            <article>
              <span class="how-icon">
                <Icon name="paste" />
              </span>
              <span class="how-step-number">01 / Bring a picture</span>
              <h3>Paste. Upload. Drop.</h3>
              <p>
                A screenshot, a photo, a saved image.
                <br />
                Start wherever your picture is.
              </p>
            </article>
            <article>
              <span class="how-icon">
                <Icon name="sparkle" />
              </span>
              <span class="how-step-number">02 / Let it do its thing</span>
              <h3>Background, gone.</h3>
              <p>
                The model finds your subject and
                <br />
                takes care of the background.
              </p>
            </article>
            <article>
              <span class="how-icon">
                <Icon name="copy" />
              </span>
              <span class="how-step-number">03 / Make it yours</span>
              <h3>Copy and carry on.</h3>
              <p>
                Paste it into your next idea, or
                <br />
                download a transparent PNG.
              </p>
            </article>
          </div>
        </section>

        <div class="app-note">
          <span class="app-note-icon">
            <Icon name="download" />
          </span>
          <p>
            <strong>A little tool. Always within reach.</strong>
            <span>
              Install Cutout and open it like an app. After your first
              successful removal, you can use it offline.
            </span>
          </p>
          <Show when={!installed()}>
            <button class="text-button" onClick={() => void install()}>
              Make yourself at home
              <Icon name="arrow" />
            </button>
          </Show>
        </div>
      </main>

      <footer>
        <a class="brand footer-brand" href="/">
          Cutout<span class="brand-dot">.</span>
        </a>
        <span>Less background. More you.</span>
        <a
          href="https://github.com/osbyrne/cutout"
          target="_blank"
          rel="noreferrer"
        >
          <Icon name="github" />
          Open source
        </a>
      </footer>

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
          <span>
            A fresh Cutout is ready. Download or copy your result before
            updating.
          </span>
          <button
            class="button button--primary"
            disabled={busy()}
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
          <strong>Drop it like it’s a background.</strong>
          <span>We’ll take it from here.</span>
        </div>
      </Show>
      <div class="sr-only" role="status" aria-live="polite">
        {workspace().kind === "ready"
          ? "Background removed. Your transparent image is ready to copy or download."
          : workspace().kind === "processing"
            ? "Removing background. Please wait."
            : ""}
      </div>

      <dialog
        ref={(element) => {
          installDialog = element;
        }}
        class="install-dialog"
        aria-labelledby="install-heading"
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
      >
        <div class="dialog-inner">
          <button
            class="icon-button dialog-close"
            aria-label="Close installation instructions"
            onClick={() => installDialog?.close()}
          >
            <Icon name="close" />
          </button>
          <span class="brand-mark">
            <Icon name="scissors" />
          </span>
          <h2 id="install-heading">Give Cutout a little home.</h2>
          <p>
            Install it from your browser, then launch it like any other app.
          </p>
          <ul>
            <li>
              <strong>iPhone or iPad</strong>
              <span>
                In Safari, open Share, then choose Add to Home Screen.
              </span>
            </li>
            <li>
              <strong>Mac with Safari</strong>
              <span>Choose File → Add to Dock.</span>
            </li>
            <li>
              <strong>Chrome or Edge</strong>
              <span>
                Use the install icon in the address bar, or open the browser
                menu and choose Install app.
              </span>
            </li>
          </ul>
          <p class="dialog-footnote">
            Run one background removal while online to cache the model for
            offline use. Your browser may clear cached data if storage runs low.
          </p>
          <button
            class="button button--primary"
            onClick={() => installDialog?.close()}
          >
            Got it
          </button>
        </div>
      </dialog>
    </>
  );
}
