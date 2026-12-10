// Page shell: starts Django in a web worker, relays requests from the service worker to it,
// and shows the app in an iframe with an address bar.

const DEFAULT_PATH = "/api/v1/";
const tabId = crypto.randomUUID().split("-")[0];
const appPrefix = new URL(`app/${tabId}`, location.href).pathname;

const frame = document.getElementById("app");
const status = document.getElementById("status");
const statusStep = document.getElementById("status-step");
const address = document.getElementById("address");
const pathInput = document.getElementById("path");
const resetButton = document.getElementById("reset");

const worker = new Worker("./worker.js", { type: "module" });
const workerReady = new Promise((resolve, reject) => {
  worker.addEventListener("message", ({ data }) => {
    if (data.type === "progress") statusStep.textContent = data.text;
    if (data.type === "ready") resolve();
    if (data.type === "error") reject(new Error(data.text));
  });
});

function callWorker(message, transfer = []) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = (event) => resolve(event.data);
    worker.postMessage(message, [channel.port2, ...transfer]);
  });
}

// The service worker asks every open playground tab; answer only for this tab's Django instance.
navigator.serviceWorker.addEventListener("message", async (event) => {
  const [port] = event.ports;
  if (!port || event.data?.type !== "request") return;
  if (event.data.tabId !== tabId) {
    port.postMessage({ handled: false });
    return;
  }
  const reply = await callWorker(
    event.data,
    event.data.body ? [event.data.body.buffer] : [],
  );
  port.postMessage({ handled: true, ...reply }, [reply.body.buffer]);
});
navigator.serviceWorker.startMessages();

function currentPath() {
  try {
    const { pathname, search } = frame.contentWindow.location;
    return pathname.startsWith(appPrefix)
      ? pathname.slice(appPrefix.length) + search
      : null;
  } catch {
    return null; // navigated to another site
  }
}

function open(path) {
  frame.src = appPrefix + (path.startsWith("/") ? path : `/${path}`);
}

// Mirror the iframe location in the address bar and in the page URL, so links can be shared.
frame.addEventListener("load", () => {
  const path = currentPath();
  if (path === null) return;
  pathInput.value = path;
  history.replaceState(null, "", `#${path}`);
});

address.addEventListener("submit", (event) => {
  event.preventDefault();
  open(pathInput.value.trim() || DEFAULT_PATH);
});

resetButton.addEventListener("click", async () => {
  resetButton.disabled = true;
  await callWorker({ type: "reset" });
  open(currentPath() ?? DEFAULT_PATH);
  resetButton.disabled = false;
});

async function start() {
  if (!("serviceWorker" in navigator)) {
    throw new Error(
      "This browser doesn't support service workers, or they are disabled (private browsing?).",
    );
  }
  await navigator.serviceWorker.register("./sw.js");
  await navigator.serviceWorker.ready;
  await workerReady;

  for (const control of [
    pathInput,
    address.querySelector("button"),
    resetButton,
  ])
    control.disabled = false;
  status.hidden = true;
  frame.hidden = false;
  open(decodeURIComponent(location.hash.slice(1)) || DEFAULT_PATH);
}

start().catch((error) => {
  status.classList.add("failed");
  statusStep.textContent = `Couldn't start: ${error.message}`;
});
