// Web worker: runs Python (Pyodide) and Django. Started by shell.js as a module worker.

let bridge;
let pyodide;
let pristineDb;

const progress = (text) => postMessage({ type: "progress", text });

const ready = (async () => {
  const info = await (
    await fetch("./build-info.json", { cache: "no-store" })
  ).json();

  progress("Downloading Python");
  const { loadPyodide } = await import(`${info.pyodide}pyodide.mjs`);
  pyodide = await loadPyodide({ indexURL: info.pyodide });

  progress("Installing Django and Django REST framework");
  await pyodide.loadPackage("micropip");
  try {
    pyodide.runPython("import sqlite3");
  } catch {
    await pyodide.loadPackage("sqlite3"); // unvendored from the standard library in some Pyodide releases
  }
  // Wheels built with the site (packages not from PyPI) are listed by their path relative to the site.
  const requirements = info.requirements.map((requirement) =>
    requirement.endsWith(".whl")
      ? new URL(requirement, location.href).href
      : requirement,
  );
  await pyodide.pyimport("micropip").install(requirements);

  progress("Loading the playground");
  const [app, db] = await Promise.all([
    fetchBytes(info.app),
    fetchBytes(info.db),
  ]);
  pyodide.unpackArchive(app.buffer, "zip", { extractDir: "/app" });
  pristineDb = db;
  pyodide.FS.mkdirTree("/data");
  pyodide.FS.writeFile("/data/db.sqlite3", pristineDb);

  pyodide.runPython("import sys; sys.path.insert(0, '/app')");
  bridge = pyodide.pyimport("wasm_bridge"); // runs django.setup()
  return info;
})();

ready.then(
  (info) => postMessage({ type: "ready", commit: info.commit }),
  (error) => postMessage({ type: "error", text: String(error) }),
);

onmessage = async (event) => {
  const [port] = event.ports;
  try {
    await ready;
    if (event.data.type === "reset") {
      bridge.reset();
      pyodide.FS.writeFile("/data/db.sqlite3", pristineDb);
      port.postMessage({ ok: true });
    } else if (event.data.type === "request") {
      const reply = handle(event.data);
      port.postMessage(reply, [reply.body.buffer]);
    }
  } catch (error) {
    const body = new TextEncoder().encode(String(error));
    port.postMessage({
      status: 500,
      headers: [["content-type", "text/plain; charset=utf-8"]],
      body,
    });
  }
};

function handle({
  method,
  scriptName,
  path,
  query,
  headers,
  body,
  scheme,
  host,
}) {
  const pyHeaders = pyodide.toPy(headers);
  const result = bridge.handle(
    method,
    scriptName,
    path,
    query,
    pyHeaders,
    body,
    scheme,
    host,
  );
  const [headersProxy, bodyProxy] = [result.get(1), result.get(2)];
  try {
    // Copy the body out of the Python heap through the buffer protocol.
    const buffer = bodyProxy.getBuffer("u8");
    const responseBody = buffer.data.slice();
    buffer.release();
    return {
      status: result.get(0),
      headers: headersProxy.toJs(),
      body: responseBody,
    };
  } finally {
    for (const proxy of [result, headersProxy, bodyProxy, pyHeaders])
      proxy.destroy();
  }
}

async function fetchBytes(name) {
  const response = await fetch(`./${name}`);
  if (!response.ok)
    throw new Error(`Failed to download ${name}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}
