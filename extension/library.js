// サイドパネルのライブラリ。アバターとジャンルで、アプリに登録済みの商品を並べる。
// 並べ方と分け方（どの商品がどのアバター・どのジャンルに出るか）はアプリが決めて返す。
// ここが持つのは、選択・絞り込み・描画と、見ているページのアバターを先頭に出すことだけ。
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  root.VrcLibManLibrary = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  const PAGE = 30;
  const THUMB_PARALLEL = 4;
  const THUMB_KEEP = 600;
  const KINDS = [
    { scope: "kind:asset", label: "すべて", count: "assetCount", icon: "grid" },
    { scope: "kind:world", label: "ワールド", count: "worldCount", icon: "globe" },
  ];

  function fold(text) {
    return String(text || "").normalize("NFKC").toLowerCase();
  }

  // 見ているページの商品に対応するアバターを、ページが返した順で先頭に出す。ほかは元の並びのまま。
  function orderAvatars(avatars, pageIds) {
    const list = Array.isArray(avatars) ? avatars : [];
    const front = (pageIds || []).map((id) => list.find((avatar) => avatar.id === id)).filter(Boolean);
    const seen = new Set(front.map((avatar) => avatar.id));
    return [
      ...front.map((avatar) => ({ ...avatar, onPage: true })),
      ...list.filter((avatar) => !seen.has(avatar.id)).map((avatar) => ({ ...avatar, onPage: false })),
    ];
  }

  // 空白で区切った語をすべて含む商品だけを残す（名前とショップ）。空になった見出しは落とす。
  function filterSections(sections, text) {
    const terms = fold(text).split(/\s+/).filter(Boolean);
    if (terms.length === 0) return sections || [];
    return (sections || [])
      .map((section) => ({
        ...section,
        items: section.items.filter((item) => {
          const hay = fold(`${item.title} ${item.shop}`);
          return terms.every((term) => hay.includes(term));
        }),
      }))
      .filter((section) => section.items.length > 0);
  }

  // 最初に選ぶ範囲。保存した選択が今も有効ならそれ、無ければ先頭のアバター、アバターが無ければ「すべて」。
  function defaultScope(avatars, saved) {
    const list = Array.isArray(avatars) ? avatars : [];
    if (KINDS.some((kind) => kind.scope === saved)) return saved;
    if (typeof saved === "string" && saved.startsWith("avatar:") && list.some((avatar) => `avatar:${avatar.id}` === saved)) return saved;
    return list.length ? `avatar:${list[0].id}` : KINDS[0].scope;
  }

  // 保存済みのサムネイルを、アプリから認証付きで 1 件ずつ受け取る。BOOTH の画像サーバーへは通信しない。
  // getToken は Bearer に載せる値（受信口を確かめたあとの接続鍵）を返す。空なら送らない。
  function createThumbs(getToken, onFailed) {
    const shared = root.VrcLibManShared;
    const cache = new Map();
    const ready = new Map();
    const missing = new Set();
    const queue = [];
    let active = 0;

    async function fetchOne(id) {
      const token = await getToken();
      if (!token) return { url: null, retryable: true };
      let response;
      try {
        response = await fetch(`${shared.LOCAL_BASE}/library/thumb`, {
          method: "POST",
          credentials: "omit",
          signal: AbortSignal.timeout(15000),
          headers: shared.localHeaders(token, chrome.runtime.getManifest().version, true),
          body: JSON.stringify({ id }),
        });
      } catch {
        onFailed?.();
        return { url: null, retryable: true };
      }
      if (!response.ok) {
        // 404（サムネイルの無い商品）などは確かめた相手の答えなので、確かめ直さない。401 だけ確かめ直す。
        if (response.status === 401) onFailed?.();
        return { url: null, retryable: response.status !== 404 };
      }
      const blob = await response.blob().catch(() => null);
      const url = blob && /^image\/(jpeg|png|webp|gif)$/.test(blob.type) ? URL.createObjectURL(blob) : null;
      return { url, retryable: !url };
    }

    function pump() {
      while (active < THUMB_PARALLEL && queue.length) {
        const run = queue.shift();
        active += 1;
        run().finally(() => {
          active -= 1;
          pump();
        });
      }
    }

    function forget(entry, id) {
      ready.delete(id);
      missing.delete(id);
      entry.then((url) => url && URL.revokeObjectURL(url));
    }

    function peek(id) {
      return ready.get(id) || null;
    }

    function clearMissing() {
      for (const id of missing) cache.delete(id);
      missing.clear();
    }

    function load(id) {
      if (ready.has(id)) return Promise.resolve(ready.get(id));
      if (missing.has(id)) return Promise.resolve(null);
      if (!cache.has(id)) {
        const entry = new Promise((resolve) => {
          queue.push(() =>
            fetchOne(id)
              .catch(() => ({ url: null, retryable: true }))
              .then(({ url, retryable }) => {
                if (cache.get(id) !== entry) {
                  if (url) URL.revokeObjectURL(url);
                  resolve(null);
                  return;
                }
                if (url) {
                  ready.set(id, url);
                  resolve(url);
                  return;
                }
                if (retryable) cache.delete(id);
                else missing.add(id);
                resolve(null);
              })
          );
          pump();
        });
        cache.set(id, entry);
        // 古いものから手放す。表示済みの画像は消えない。
        while (cache.size > THUMB_KEEP) {
          const [oldest, evicted] = cache.entries().next().value;
          cache.delete(oldest);
          forget(evicted, oldest);
        }
      }
      return cache.get(id);
    }

    function clear() {
      for (const [id, entry] of cache.entries()) forget(entry, id);
      cache.clear();
      ready.clear();
      missing.clear();
      queue.length = 0;
    }

    return { load, peek, clearMissing, clear };
  }

  // getSavedScope は一覧を読むたびに呼ぶ。作るときにはまだ保存値を読み込んでいないため。
  function create({ send, getToken, onThumbFailed, openItem, onScope, getSavedScope, openLibrary }) {
    const shared = root.VrcLibManShared;
    const ui = root.VrcLibManUi;
    const { h } = ui;
    const thumbs = createThumbs(getToken, onThumbFailed);
    const state = {
      reachable: false,
      avatars: null,
      counts: { assetCount: 0, worldCount: 0 },
      scope: "",
      sections: null,
      loading: false,
      error: "",
      filter: "",
      open: new Map(),
      shown: new Map(),
      follow: true,
      pageProduct: "",
      pageIds: [],
    };
    let generation = 0;

    const refreshButton = h("button", { class: "iconbtn", type: "button", "aria-label": "ライブラリを読み直す", title: "ライブラリを読み直す", on: { click: () => refresh() } }, ui.icon("refresh"));
    // アバターは横に並べて流し、「すべて」「ワールド」は右端に固定する。左右に続きがあるときはフェードと送りボタンを出す。
    const avatarRail = h("div", { class: "rail-scroll", role: "group", "aria-label": "アバター" });
    const scrollStep = (dir) => {
      const distance = Math.max(128, Math.round(avatarRail.clientWidth * 0.7)) * dir;
      if (typeof avatarRail.scrollBy === "function") avatarRail.scrollBy({ left: distance, behavior: "smooth" });
      else avatarRail.scrollLeft += distance;
    };
    const prevButton = h("button", {
      class: "rail-nav rail-prev",
      type: "button",
      text: "‹",
      "aria-label": "前のアバターへ",
      title: "前のアバターへ",
      hidden: true,
      on: { click: () => scrollStep(-1) },
    });
    const nextButton = h("button", {
      class: "rail-nav rail-next",
      type: "button",
      text: "›",
      "aria-label": "次のアバターへ",
      title: "次のアバターへ",
      hidden: true,
      on: { click: () => scrollStep(1) },
    });
    const railTrack = h("div", { class: "rail-track" }, prevButton, avatarRail, nextButton);
    const kindRail = h("div", { class: "rail-fixed", role: "group", "aria-label": "アバター以外" });
    const rail = h("div", { class: "rail" }, railTrack, kindRail);
    // 縦のホイールでも横へ流せるようにする。流せないときはページのスクロールに任せる。
    avatarRail.addEventListener("wheel", (event) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const before = avatarRail.scrollLeft;
      avatarRail.scrollLeft += event.deltaY;
      if (avatarRail.scrollLeft !== before) event.preventDefault();
    }, { passive: false });
    // 左右に続きがあるときだけ、端を薄くして送りボタンを出す。
    const markOverflow = () => {
      const hasPrev = avatarRail.scrollLeft > 1;
      const hasMore = avatarRail.scrollWidth - avatarRail.clientWidth - avatarRail.scrollLeft > 1;
      rail.classList.toggle("has-prev", hasPrev);
      rail.classList.toggle("has-more", hasMore);
      prevButton.hidden = !hasPrev;
      nextButton.hidden = !hasMore;
    };
    avatarRail.addEventListener("scroll", markOverflow, { passive: true });
    new ResizeObserver(markOverflow).observe(avatarRail);
    const filterInput = h("input", {
      class: "field",
      type: "search",
      placeholder: "名前・ショップで絞り込む",
      "aria-label": "名前・ショップで絞り込む",
      autocomplete: "off",
      spellcheck: false,
      on: {
        input: (event) => {
          state.filter = event.target.value;
          renderList();
        },
      },
    });
    const tools = h("div", { class: "tools" }, filterInput, refreshButton);
    const list = h("div", { class: "sections" });
    const node = h("section", { class: "lib", "aria-label": "ライブラリ" }, rail, tools, list);

    const watcher = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        watcher.unobserve(entry.target);
        showThumb(entry.target);
      }
    }, { rootMargin: "200px" });

    function thumbImage(url) {
      return h("img", { src: url, alt: "", decoding: "async" });
    }

    async function showThumb(holder) {
      const url = await thumbs.load(holder.dataset.thumb);
      if (url && holder.isConnected) holder.replaceChildren(thumbImage(url));
    }

    function thumb(id, has, name = "thumb", fallback = "") {
      if (has && id) {
        const readyUrl = thumbs.peek(id);
        if (readyUrl) return h("span", { class: name, "aria-hidden": "true" }, thumbImage(readyUrl));
      }
      const holder = h("span", { class: name, "aria-hidden": "true", text: fallback || undefined });
      if (has && id) {
        holder.dataset.thumb = id;
        watcher.observe(holder);
      }
      return holder;
    }

    function cell(scope, face, name, meta, onPage) {
      return h("button", {
        class: "av",
        type: "button",
        "aria-pressed": state.scope === scope ? "true" : "false",
        title: name,
        on: { click: () => select(scope, true) },
      },
        face,
        h("span", { class: "av-name", text: name }),
        h("span", { class: onPage ? "av-meta av-page" : "av-meta num", text: meta }),
      );
    }

    function renderRail() {
      const pageIds = state.follow ? state.pageIds : [];
      avatarRail.replaceChildren(...orderAvatars(state.avatars, pageIds).map((avatar) => {
        // 画像の無いアバターや読み込み前・失敗時は、名前の最初の 1 文字を顔の代わりにする。
        const initial = [...String(avatar.displayName || "")][0] || "";
        const face = thumb(avatar.thumbnailId, Boolean(avatar.thumbnailId), "face", initial);
        return cell(`avatar:${avatar.id}`, face, avatar.displayName, avatar.onPage ? "このページ" : String(avatar.itemCount), avatar.onPage);
      }));
      kindRail.replaceChildren(...KINDS.map((kind) => cell(
        kind.scope,
        h("span", { class: "face", "aria-hidden": "true" }, ui.icon(kind.icon)),
        kind.label,
        String(state.counts[kind.count] || 0),
        false,
      )));
      avatarRail.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
      markOverflow();
    }

    function tile(item) {
      const tags = [
        item.isAdult ? "R-18" : "",
        item.viaBaseBody ? "共通素体" : "",
        item.unpublished ? "非公開" : "",
      ].filter(Boolean);
      const url = shared.itemUrl(item.boothId);
      const open = (event) => {
        event.preventDefault();
        openItem(url, event);
      };
      const picture = thumb(item.boothId, item.hasThumbnail);
      return h("a", {
        class: "tile",
        href: url,
        title: [item.title, item.shop].filter(Boolean).join("\n"),
        on: {
          click: open,
          auxclick: (event) => {
            if (event.button === 1) open(event);
          },
        },
      },
        h("span", { class: "tile-picture" }, picture, tags.length ? h("span", { class: "tags" }, tags.map((text) => h("span", { class: "tag", text }))) : null),
        h("b", { text: item.title }),
        item.shop ? h("span", { class: "tile-shop", text: item.shop }) : null,
      );
    }

    function fill(body, section, key) {
      const shown = state.shown.get(key) || PAGE;
      const rest = section.items.length - shown;
      const nodes = [h("div", { class: "grid" }, section.items.slice(0, shown).map(tile))];
      if (rest > 0) {
        nodes.push(h("button", {
          class: "btn secondary small more num",
          type: "button",
          text: `さらに表示（残り ${rest} 件）`,
          on: {
            click: () => {
              state.shown.set(key, shown + PAGE);
              fill(body, section, key);
            },
          },
        }));
      }
      body.replaceChildren(...nodes);
    }

    function note(text, tone) {
      return h("p", { class: tone ? `note ${tone}` : "note", role: "status", text });
    }

    function renderList() {
      const usable = state.reachable && !state.error;
      // 読み直すボタンは、失敗したときと空のときにも要る。絞り込み文字が残っている間は入力欄を隠さない。
      tools.hidden = !state.reachable;
      filterInput.hidden = !usable || (!state.sections?.length && !state.filter);
      rail.hidden = !usable || !state.avatars;
      if (!state.reachable) {
        list.replaceChildren(note("アプリを起動すると、登録済みの商品がここに並びます。"));
        return;
      }
      if (state.error) {
        list.replaceChildren(note(state.error, "warn"));
        return;
      }
      if (!state.sections) {
        list.replaceChildren(note("読み込んでいます…"));
        return;
      }
      if (state.sections.length === 0) {
        const empty = state.scope.startsWith("avatar:")
          ? "このアバター向けの商品は、まだ登録されていません。"
          : "まだ商品がありません。購入ライブラリを開いて「すべて読み込む」を押すと、ここに並びます。";
        list.replaceChildren(h("div", { class: "empty-state" },
          note(empty),
          openLibrary ? h("button", { class: "btn secondary small", type: "button", text: "購入ライブラリを開く", on: { click: openLibrary } }) : null,
        ));
        return;
      }
      const filtering = fold(state.filter).trim() !== "";
      const sections = filterSections(state.sections, state.filter);
      if (sections.length === 0) {
        list.replaceChildren(h("div", { class: "empty-state" },
          note("絞り込みに合う商品がありません。"),
          h("button", {
            class: "btn secondary small",
            type: "button",
            text: "絞り込みを外す",
            on: {
              click: () => {
                state.filter = "";
                filterInput.value = "";
                renderList();
              },
            },
          }),
        ));
        return;
      }
      // アバターの一覧は開いて、件数の多い「すべて」「ワールド」は見出しだけで出す。
      const openByDefault = state.scope.startsWith("avatar:");
      list.replaceChildren(...sections.map((section) => {
        const key = `${state.scope}/${section.key}`;
        const open = filtering || (state.open.has(key) ? state.open.get(key) : openByDefault);
        const body = h("div", { class: "genre-body" });
        const details = h("details", { class: "genre", open },
          h("summary", null, h("span", { class: "genre-name", text: section.label }), h("span", { class: "num genre-count", text: String(section.items.length) })),
          body,
        );
        if (open) fill(body, section, key);
        details.addEventListener("toggle", () => {
          if (!filtering) state.open.set(key, details.open);
          if (details.open && body.childElementCount === 0) fill(body, section, key);
        });
        return details;
      }));
    }

    async function loadItems() {
      const mine = ++generation;
      const scope = state.scope;
      state.loading = true;
      const result = await send(scope.startsWith("avatar:")
        ? { type: "library-items", avatar: scope.slice("avatar:".length) }
        : { type: "library-items", kind: scope.slice("kind:".length) });
      if (mine !== generation) return;
      state.loading = false;
      if (result?.error || !Array.isArray(result?.sections)) {
        state.sections = null;
        state.error = result?.error || "ライブラリを読み込めませんでした";
      } else {
        state.sections = result.sections;
        state.error = "";
      }
      renderList();
    }

    function select(scope, byUser) {
      if (byUser) onScope(scope);
      if (scope === state.scope) return;
      state.scope = scope;
      state.sections = null;
      // 本人がアバターや一覧を切り替えたときだけ、古い絞り込みを外す
      // （ページを移ったときの自動の切り替えでは、打っている途中の文字を消さない）。
      if (byUser) {
        state.filter = "";
        filterInput.value = "";
      }
      renderRail();
      renderList();
      if (state.reachable && state.avatars) loadItems();
    }

    // アバターの並びと、今選んでいる範囲の一覧を読み直す。
    async function refresh() {
      if (!state.reachable) return;
      thumbs.clearMissing();
      const mine = ++generation;
      const result = await send({ type: "library-avatars" });
      if (mine !== generation) return;
      if (result?.error || !Array.isArray(result?.avatars)) {
        state.avatars = null;
        state.sections = null;
        state.error = result?.error || "ライブラリを読み込めませんでした";
        renderRail();
        renderList();
        return;
      }
      state.avatars = result.avatars;
      state.counts = { assetCount: Number(result.assetCount) || 0, worldCount: Number(result.worldCount) || 0 };
      state.error = "";
      state.scope = defaultScope(state.avatars, state.scope || getSavedScope?.());
      renderRail();
      await loadItems();
    }

    function setReachable(reachable) {
      if (reachable === state.reachable) return;
      state.reachable = reachable;
      if (!reachable) {
        // 古い一覧を今の状態として残さない。
        generation += 1;
        state.avatars = null;
        state.sections = null;
        state.error = "";
        thumbs.clear();
        renderRail();
        renderList();
        return;
      }
      renderList();
      refresh();
    }

    // 見ているページの商品と、その商品に対応する所持アバター。商品が変わったときだけ自動で選ぶ。
    function setPage({ productId, avatarIds }) {
      const ids = Array.isArray(avatarIds) ? avatarIds : [];
      const changed = productId !== state.pageProduct;
      const sameIds = ids.length === state.pageIds.length && ids.every((id, index) => id === state.pageIds[index]);
      state.pageProduct = productId;
      state.pageIds = ids;
      if (state.follow && changed && productId && ids.length) select(`avatar:${ids[0]}`, false);
      if (!sameIds) renderRail();
    }

    function setFollow(follow) {
      if (follow === state.follow) return;
      state.follow = follow;
      renderRail();
    }

    renderRail();
    renderList();
    return { node, refresh, setReachable, setPage, setFollow, state };
  }

  return { PAGE, KINDS, fold, orderAvatars, filterSections, defaultScope, create };
});
