import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const EXT = "a".repeat(32);
const ORIGIN = `chrome-extension://${EXT}`;

// The real offscreen document script with an in-memory runtime. The walker records what it was asked to read.
function offscreen() {
  const listeners = [];
  const reads = [];
  const messages = [];
  const deps = [];
  const chrome = {
    runtime: {
      id: EXT,
      onMessage: { addListener: (fn) => listeners.push(fn) },
      sendMessage: async (message) => {
        messages.push(message);
        return message.type === "walk-app" ? { ok: true, data: { pending: [] } } : undefined;
      },
    },
  };
  const walker = {
    createWalker: (options) => (deps.push(options), {
      readOrderDetail: async (orderId) => { reads.push(["order-detail", orderId]); return { orderId }; },
      walkLibrary: async () => { reads.push(["walk"]); return { products: [], pages: 0 }; },
      walkPurchases: async () => { reads.push(["walk"]); return {}; },
      enrich: async () => {},
    }),
  };
  const context = vm.createContext({
    chrome,
    location: { origin: ORIGIN, href: `${ORIGIN}/offscreen.html` },
    URL,
    Blob,
    setTimeout,
    DOMParser: class {},
    VrcLibManShared: {},
    VrcLibManWalker: walker,
  });
  context.globalThis = context;
  vm.runInContext(readFileSync(new URL("../extension/offscreen.js", import.meta.url), "utf8"), context);
  const send = (message, sender) => new Promise((resolve) => {
    const kept = listeners[0]({ target: "offscreen", ...message }, sender, resolve);
    if (kept !== true) setTimeout(() => resolve(undefined), 5);
  });
  return { send, reads, messages, deps };
}

const worker = { id: EXT, url: `${ORIGIN}/background.js` };

test("the offscreen document takes orders from the extension's service worker", async () => {
  const doc = offscreen();
  assert.deepEqual(structuredClone(await doc.send({ type: "status" }, worker)), { active: null });
  assert.deepEqual(structuredClone(await doc.send({ type: "order-detail", orderId: "90000001" }, worker)), { value: { orderId: "90000001" } });
  assert.deepEqual(doc.reads, [["order-detail", "90000001"]]);
});

test("a script in a BOOTH tab cannot make the offscreen document read or fetch", async () => {
  const doc = offscreen();
  const senders = [
    // A content script: same extension ID, but it runs in a tab on booth.pm.
    { id: EXT, url: "https://booth.pm/ja/items/1234567", tab: { id: 3 }, frameId: 0 },
    { id: EXT, url: `${ORIGIN}/popup.html`, tab: { id: 3 } },
    // Not from the extension's own origin.
    { id: EXT, url: "https://accounts.booth.pm/orders" },
    { id: "b".repeat(32), url: `chrome-extension://${"b".repeat(32)}/background.js` },
  ];
  for (const sender of senders) {
    assert.equal(await doc.send({ type: "order-detail", orderId: "90000001" }, sender), undefined, JSON.stringify(sender));
    assert.equal(await doc.send({ type: "walk", job: { id: "x", kind: "library", products: [{ boothId: "1234", url: "https://evil.example/" }] } }, sender), undefined);
    assert.equal(await doc.send({ type: "status" }, sender), undefined);
  }
  assert.deepEqual(doc.reads, []);
});

test("the purchase walker's app requests go through the service worker, without any key or code", async () => {
  const doc = offscreen();
  assert.deepEqual(structuredClone(await doc.send({ type: "walk", job: { id: "job-1", kind: "purchases", app: true, token: "ABCD-2345" } }, worker)), { ok: true });
  const app = doc.deps[0].app;
  assert.equal(typeof app, "function");
  assert.deepEqual(structuredClone(await app("/purchases/pending")), { pending: [] });
  const relayed = doc.messages.find((message) => message.type === "walk-app");
  assert.deepEqual([relayed.source, relayed.type, relayed.id, relayed.path, relayed.body], ["offscreen", "walk-app", "job-1", "/purchases/pending", undefined]);
  assert.equal(JSON.stringify(doc.messages).includes("ABCD"), false);
  // A library walk has no app at all.
  const library = offscreen();
  await library.send({ type: "walk", job: { id: "job-2", kind: "library" } }, worker);
  assert.equal(library.deps[0].app, undefined);
});
