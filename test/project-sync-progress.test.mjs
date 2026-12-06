import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

async function withModule(path, run) {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    await run(await server.ssrLoadModule(path));
  } finally {
    await server.close();
  }
}

const makeEvent = (overrides = {}) => ({
  operation: "onboard",
  project: "C:\\Users\\alice\\Unity\\MyAvatar",
  stage: "copy",
  message: "コピー中",
  current: 1,
  total: 2,
  bytes_done: null,
  bytes_total: null,
  percent: 45,
  background: false,
  done: false,
  error: null,
  label: "「MyAvatar」を取り込み中",
  detail: "コピー中 · 1 / 2 (45%)",
  ...overrides,
});

test("projectSyncProgress normalizes keys, separates foreground/background, and clears on done", async () => {
  await withModule("/src/projectSyncProgress.ts", (m) => {
    assert.equal(
      m.normalizeProgressPath("C:\\Users\\Alice\\MyProj\\"),
      "c:/users/alice/myproj",
    );
    assert.equal(m.normalizeProgressPath("C:\\"), "c:/");

    const fg = makeEvent();
    const bg = makeEvent({
      operation: "sync",
      stage: "push",
      background: true,
      percent: 80,
      label: "「MyAvatar」を同期中",
      detail: "送信中 (80%)",
    });

    let map = m.applyProjectSyncProgress({}, fg);
    map = m.applyProjectSyncProgress(map, bg);

    const row = m.progressForRow(
      map,
      "c:/users/alice/unity/myavatar/",
      "c:/users/alice/unity/myavatar",
    );
    assert.equal(row.foreground?.percent, 45);
    assert.equal(row.background?.percent, 80);

    assert.equal(
      m.progressForOperation(map, "onboard", "C:\\Users\\alice\\Unity\\MyAvatar")?.percent,
      45,
    );
    assert.equal(m.progressForOperation(map, "sync")?.percent, undefined);

    map = m.applyProjectSyncProgress(map, makeEvent({ done: true, percent: 100 }));
    const afterDone = m.progressForRow(map, "C:\\Users\\alice\\Unity\\MyAvatar");
    assert.equal(afterDone.foreground, null);
    assert.equal(afterDone.background?.percent, 80);
  });
});

test("progressTrackProps derives determinate percent, item ratio, or indeterminate fallback", async () => {
  await withModule("/src/projectSyncProgress.ts", (m) => {
    assert.deepEqual(m.progressTrackProps(null, "待機中"), {
      current: 0,
      total: 0,
      label: "待機中",
    });

    assert.deepEqual(
      m.progressTrackProps(makeEvent({ percent: 62.6, detail: "受信中 (63%)" }), "実行中"),
      {
        current: 63,
        total: 100,
        label: "「MyAvatar」を取り込み中 — 受信中 (63%)",
      },
    );

    assert.deepEqual(
      m.progressTrackProps(makeEvent({ percent: null, current: 3, total: 8, detail: "3 / 8" }), "実行中"),
      {
        current: 3,
        total: 8,
        label: "「MyAvatar」を取り込み中 — 3 / 8",
      },
    );

    assert.deepEqual(
      m.progressTrackProps(makeEvent({ percent: null, total: null, detail: "" }), "準備中"),
      {
        current: 0,
        total: 0,
        label: "「MyAvatar」を取り込み中",
      },
    );

    const seeded = m.seedProjectSyncProgress([
      makeEvent({ operation: "clone", project: "/tmp/ProjOne", percent: 25 }),
      makeEvent({ operation: "onboard", project: "/tmp/ProjTwo", done: true }),
    ]);
    assert.equal(Object.keys(seeded).length, 1);
    assert.equal(m.progressForOperation(seeded, "clone")?.percent, 25);
  });
});
