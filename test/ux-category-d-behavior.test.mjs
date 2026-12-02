import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

// カテゴリ D のレビューで挙がった動作（元に戻す・通知の待ち行列・失敗の帯・フォルダ欄）を、文字列ではなく振る舞いで確かめる。

function installDom(url = "http://localhost:1420/") {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  window.location = new URL(url);
  for (const name of [
    "window",
    "document",
    "location",
    "HTMLElement",
    "HTMLInputElement",
    "Element",
    "Node",
    "Event",
    "CustomEvent",
    "EventTarget",
    "FocusEvent",
    "MouseEvent",
    "KeyboardEvent",
    "PointerEvent",
    "MutationObserver",
  ]) {
    if (window[name] !== undefined) {
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
    }
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "test" } });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

test("Category D behaviour: undo, notice queue, resolved failures and folder fields", async (t) => {
  const window = installDom();
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 15));
  const freshRoot = () => {
    document.body.innerHTML = '<div id="root"></div>';
    return createRoot(document.getElementById("root"));
  };
  const reactProps = (el) => el[Object.keys(el).find((key) => key.startsWith("__reactProps$"))];

  try {
    const notice = await server.ssrLoadModule("/src/notice.ts");
    await server.ssrLoadModule("/src/preview/api.ts");
    const { api } = await server.ssrLoadModule("/src/api.ts");

    await t.test("動作 2: 素体の「元に戻す」は最新の対応表から素体だけを差し替える", async () => {
      const { restoreAvatarBody } = await server.ssrLoadModule("/src/components/KnowledgeEditor.tsx");
      // × で外したあとに別名とメモを足して保存した状態。
      const latest = {
        id: "plum",
        displayName: "プラム",
        baseBody: null,
        aliases: ["ぷらむ", "Plum"],
        notes: "あとで足したメモ",
        isBuiltin: false,
        owned: true,
      };
      const saved = [];
      const store = {
        knowledge: async () => ({ avatars: [latest], baseBodies: [] }),
        saveAvatar: async (avatar) => {
          saved.push(avatar);
          return avatar.id;
        },
      };
      await restoreAvatarBody(store, "plum", "body-a", "プラム");
      assert.deepEqual(saved, [
        { id: "plum", displayName: "プラム", baseBody: "body-a", aliases: ["ぷらむ", "Plum"], notes: "あとで足したメモ" },
      ]);

      // 対応表から消えていたら、古い値で作り直さずに失敗を返す。
      await assert.rejects(
        restoreAvatarBody({ ...store, knowledge: async () => ({ avatars: [], baseBodies: [] }) }, "plum", "body-a", "プラム"),
        /元に戻せませんでした/,
      );
      assert.equal(saved.length, 1);
    });

    await t.test("動作 3・4: 猶予の切れた操作ボタン付き通知は出し直さず、同じ文言は積まない", () => {
      const undo = (id, at) => {
        const entry = { id, message: `外しました ${id}`, action: { label: "元に戻す", run: () => {} } };
        return { ...entry, expiresAt: notice.noticeExpiry(entry, at) };
      };
      // 7 秒の猶予のうちなら、後の通知が消えたあとに出し直し、残りだけ数える。
      let slot = notice.enqueueNotice({ current: null, queue: [] }, undo(1, 0), 0);
      slot = notice.enqueueNotice(slot, { id: 2, message: "別の通知" }, 1000);
      assert.equal(slot.queue.length, 1);
      const back = notice.advanceBanner(slot, 2, 4000);
      assert.equal(back.current?.id, 1);
      assert.equal(notice.noticeInitialRemaining(back.current, 4000), 3000);
      // 猶予を過ぎてから（または残りが 1.5 秒を切ってから）は出さない。
      assert.equal(notice.advanceBanner(slot, 2, 7000).current, null);
      assert.equal(notice.advanceBanner(slot, 2, 5600).current, null);
      assert.equal(notice.liveQueueCount(slot.queue, 7000), 0);
      // 猶予を過ぎた表示中の通知は、次の通知が来ても待たせない。
      const stale = notice.enqueueNotice({ current: undo(3, 0), queue: [] }, { id: 4, message: "次" }, 8000);
      assert.deepEqual(stale.queue, []);
      // 常駐通知（persist）は期限を持たず、これまでどおり待たせる。
      const persist = { id: 5, message: "設定を開いてください", action: { label: "設定を開く", run: () => {} }, persist: true };
      assert.equal(notice.noticeExpiry(persist, 0), undefined);
      let kept = notice.enqueueNotice({ current: null, queue: [] }, persist, 0);
      kept = notice.enqueueNotice(kept, { id: 6, message: "次" }, 60_000);
      assert.equal(notice.advanceBanner(kept, 6, 10 * 60_000).current?.id, 5);

      // 同じ文言の常駐通知を 3 回出しても 1 件だけ。
      let dup = { current: null, queue: [] };
      for (const id of [10, 11, 12]) dup = notice.enqueueNotice(dup, { ...persist, id }, 0);
      assert.equal(dup.current.id, 12);
      assert.deepEqual(dup.queue, []);
      dup = notice.enqueueNotice(dup, { id: 13, message: "別の常駐通知", persist: true }, 0);
      dup = notice.enqueueNotice(dup, { ...persist, id: 14 }, 0);
      assert.deepEqual(dup.queue.map((item) => item.id), [13], "the older copy is dropped from the queue");
    });

    await t.test("動作 5: ダウンロードを「再試行」して成功したら、そのファイルの失敗の帯を片付ける", async () => {
      const { useBanners } = await server.ssrLoadModule("/src/useBanners.ts");
      const { useDownloadBoard } = await server.ssrLoadModule("/src/useDownloads.tsx");
      const original = { ...api };
      const root = freshRoot();
      let banners;
      let downloads;
      let attempts = 0;
      api.settings = async () => ({ ...(await original.settings()), builtinBrowser: true, routeDownloads: true, libraryFolder: "C:/Lib" });
      api.downloadBoothFile = async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("foo.zip: 通信に失敗しました");
        return "C:/Lib/1/foo.zip";
      };
      function Harness() {
        banners = useBanners();
        downloads = useDownloadBoard({ notify: banners.notify, fail: banners.fail, resolveFailure: banners.resolveFailure, refresh: () => {} });
        return null;
      }
      try {
        await act(async () => root.render(createElement(Harness)));
        const target = { boothId: "1", variation: "", filename: "foo.zip", title: "見本" };
        await act(async () => banners.fail("関係のない失敗"));
        await act(async () => {
          downloads.start(target);
          await tick();
        });
        assert.equal(banners.error?.message, "foo.zip: 通信に失敗しました");
        assert.equal(banners.errorQueueCount, 1);
        await act(async () => {
          downloads.start(target);
          await tick();
        });
        assert.equal(attempts, 2);
        assert.equal(banners.notice?.message, "foo.zip をライブラリに移しました");
        assert.equal(banners.error?.message, "関係のない失敗", "only the failure of the retried file is cleared");
        assert.equal(banners.errorQueueCount, 0);
      } finally {
        Object.assign(api, original);
        await act(async () => root.unmount());
      }
    });

    await t.test("動作 6: フォルダの手入力の途中で「選ぶ」を押しても途中のパスで確定しない", async () => {
      window.location = new URL("http://localhost:1420/#/settings");
      const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
      const { SettingsPage } = await server.ssrLoadModule("/src/pages/SettingsPage.tsx");
      const { AppUpdaterProvider } = await server.ssrLoadModule("/src/useAppUpdater.ts");
      const original = { ...api };
      const root = freshRoot();
      const stored = { ...(await original.settings()), libraryFolder: "C:/Lib", remoteLibraryFolder: "Z:/Remote", remoteAutoSync: false };
      const patches = [];
      const scanned = [];
      api.settings = async () => ({ ...stored });
      api.updateSettings = async (patch) => {
        patches.push(patch);
        Object.assign(stored, patch);
        return { ...stored };
      };
      api.scanLibrary = async (folder) => {
        scanned.push(folder);
        return { indexed: 0, linked: 0, truncated: false };
      };
      const shell = {
        revision: 0,
        refresh() {},
        notify() {},
        fail() {},
        builtinBrowser: false,
        refreshAccount() {},
        workInProgress: false,
        searchQuery: "",
        setSearchQuery() {},
      };
      try {
        await act(async () => {
          root.render(createElement(AppUpdaterProvider, null, createElement(ShellProvider, { value: shell }, createElement(SettingsPage))));
          await tick();
        });
        for (let i = 0; i < 40 && !document.querySelector("#settings-library-folder input"); i++) await act(tick);

        for (const [rowId, typed, saved] of [
          ["#settings-library-folder", "C:/Li", "C:/Lib"],
          ["#settings-remote-library", "Z:/Rem", "Z:/Remote"],
        ]) {
          const input = document.querySelector(`${rowId} input`);
          await act(async () => reactProps(input).onChange({ target: { value: typed } }));
          const choose = [...document.querySelectorAll(`${rowId} button`)].find((b) => b.textContent === "選ぶ");
          const commit = [...document.querySelectorAll(`${rowId} button`)].find((b) => b.textContent === "確定");
          assert.ok(commit, "the commit button uses the same word as the help text");
          // 押した時点でフォーカスを奪わない（入力欄の blur で途中のパスを確定させない）。
          let prevented = false;
          reactProps(choose).onMouseDown({ preventDefault: () => (prevented = true) });
          assert.equal(prevented, true);
          await act(async () => {
            reactProps(choose).onClick();
            await tick();
          });
          // 下書きは捨てられ、フォルダ選択の窓でフォーカスが外れても保存済みの値のまま。
          assert.equal(document.querySelector(`${rowId} input`).value, saved);
          await act(async () => {
            reactProps(document.querySelector(`${rowId} input`)).onBlur({ target: { value: document.querySelector(`${rowId} input`).value } });
            await tick();
          });
        }
        assert.deepEqual(patches, [], "no half-typed folder was saved");
        assert.deepEqual(scanned, [], "no scan started on a half-typed folder");
        assert.match(document.querySelector("#settings-library-folder").textContent, /ほかへ移ると確定/);
      } finally {
        Object.assign(api, original);
        await act(async () => root.unmount());
      }
    });
  } finally {
    await server.close();
  }
});
