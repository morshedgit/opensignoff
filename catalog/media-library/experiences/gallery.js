(function () {
  "use strict";

  var style = document.createElement("style");
  style.textContent = [
    "* { box-sizing: border-box; }",
    "body { margin: 0; padding: 12px; font-family: var(--os-font-body, system-ui, sans-serif); color: var(--os-text, #f4f4f5); background: transparent; }",
    ".bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 14px; }",
    ".search { flex: 1 1 200px; padding: 7px 10px; border-radius: var(--os-radius-small, 8px); border: 1px solid var(--os-border, #26262c); background: var(--os-surface, #141418); color: var(--os-text, #f4f4f5); font-size: 13px; }",
    ".pills { display: flex; gap: 6px; }",
    ".pill { padding: 6px 10px; border-radius: var(--os-radius-small, 8px); border: 1px solid var(--os-border, #26262c); background: var(--os-surface, #141418); color: var(--os-muted, #9a9aa4); font-size: 12px; cursor: pointer; }",
    ".pill.on { border-color: var(--os-accent, #38d4f0); color: var(--os-text, #f4f4f5); }",
    ".count { font-size: 12px; color: var(--os-muted, #9a9aa4); font-variant-numeric: tabular-nums; }",
    ".grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 12px; }",
    ".card { border: 1px solid var(--os-border, #26262c); border-radius: var(--os-radius-small, 8px); background: var(--os-surface, #141418); overflow: hidden; cursor: pointer; display: flex; flex-direction: column; transition: border-color 120ms ease; }",
    ".card:hover { border-color: var(--os-accent, #38d4f0); }",
    ".thumb { height: 130px; background: var(--os-canvas, #0e0e11); display: flex; align-items: center; justify-content: center; overflow: hidden; }",
    ".thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }",
    ".ext { font-family: var(--os-font-mono, monospace); font-size: 12px; color: var(--os-muted, #9a9aa4); text-transform: uppercase; }",
    ".meta { padding: 8px 10px; }",
    ".name { font-size: 12px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }",
    ".sub { font-size: 11px; color: var(--os-muted, #9a9aa4); margin-top: 2px; font-variant-numeric: tabular-nums; }",
    ".empty { padding: 36px 16px; text-align: center; color: var(--os-muted, #9a9aa4); border: 1px dashed var(--os-border, #26262c); border-radius: var(--os-radius-small, 8px); font-size: 13px; }",
    ".lb { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.84); display: none; flex-direction: column; padding: 16px; z-index: 20; }",
    ".lb.open { display: flex; }",
    ".lb-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }",
    ".lb-title { font-size: 14px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
    ".lb-acts { display: flex; gap: 6px; }",
    ".btn { padding: 6px 10px; border-radius: var(--os-radius-small, 8px); border: 1px solid var(--os-border, #26262c); background: var(--os-surface, #141418); color: var(--os-text, #f4f4f5); font-size: 12px; cursor: pointer; }",
    ".lb-stage { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; overflow: auto; }",
    ".lb-stage img { max-width: 100%; max-height: 100%; border-radius: 6px; transition: transform 150ms ease; }",
    ".lb-stage img.zoom { max-width: none; max-height: none; cursor: zoom-out; }",
    ".lb-foot { margin-top: 10px; font-size: 12px; color: var(--os-muted, #9a9aa4); display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; }"
  ].join("\n");
  document.head.appendChild(style);

  function fmtSize(n) {
    if (typeof n !== "number") return "";
    return n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
  }

  function fileText(f) {
    if (!f) return "";
    if (typeof f.name === "string") return f.name;
    if (f.name && typeof f.name.text === "string") return f.name.text;
    return f.id || "file";
  }

  var state = { files: [], query: "", filter: "all", idx: -1, zoom: false };

  var root = document.createElement("div");
  var bar = document.createElement("div");
  bar.className = "bar";

  var search = document.createElement("input");
  search.className = "search";
  search.type = "search";
  search.placeholder = "Filter files by name...";

  var pills = document.createElement("div");
  pills.className = "pills";
  var filterDefs = [
    ["all", "All"],
    ["image", "Images"],
    ["other", "Other"]
  ];
  var pillEls = {};
  filterDefs.forEach(function (pair) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "pill" + (pair[0] === "all" ? " on" : "");
    b.textContent = pair[1];
    b.addEventListener("click", function () {
      state.filter = pair[0];
      Object.keys(pillEls).forEach(function (k) {
        pillEls[k].className = "pill" + (k === state.filter ? " on" : "");
      });
      render();
    });
    pillEls[pair[0]] = b;
    pills.appendChild(b);
  });

  var countEl = document.createElement("span");
  countEl.className = "count";

  bar.appendChild(search);
  bar.appendChild(pills);
  bar.appendChild(countEl);

  var grid = document.createElement("div");
  grid.className = "grid";

  var lb = document.createElement("div");
  lb.className = "lb";
  var lbTop = document.createElement("div");
  lbTop.className = "lb-top";
  var lbTitle = document.createElement("div");
  lbTitle.className = "lb-title";
  var lbActs = document.createElement("div");
  lbActs.className = "lb-acts";

  function mkBtn(label, fn) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "btn";
    b.textContent = label;
    b.addEventListener("click", fn);
    return b;
  }

  var lbStage = document.createElement("div");
  lbStage.className = "lb-stage";
  var lbFoot = document.createElement("div");
  lbFoot.className = "lb-foot";

  lbActs.appendChild(mkBtn("Prev", function () { step(-1); }));
  lbActs.appendChild(mkBtn("Next", function () { step(1); }));
  lbActs.appendChild(mkBtn("Zoom", function () { state.zoom = !state.zoom; renderLb(); }));
  lbActs.appendChild(mkBtn("Open details", function () {
    var list = filtered();
    if (list[state.idx]) window.opensignoff.open({ file: list[state.idx].id });
  }));
  lbActs.appendChild(mkBtn("Close", closeLb));

  lbTop.appendChild(lbTitle);
  lbTop.appendChild(lbActs);
  lb.appendChild(lbTop);
  lb.appendChild(lbStage);
  lb.appendChild(lbFoot);

  root.appendChild(bar);
  root.appendChild(grid);
  document.body.appendChild(root);
  document.body.appendChild(lb);

  function filtered() {
    var q = state.query.trim().toLowerCase();
    return state.files.filter(function (f) {
      var isImg = typeof f.contentType === "string" && f.contentType.indexOf("image/") === 0;
      if (state.filter === "image" && !isImg) return false;
      if (state.filter === "other" && isImg) return false;
      if (q && fileText(f).toLowerCase().indexOf(q) === -1) return false;
      return true;
    });
  }

  function openLb(i) {
    state.idx = i;
    state.zoom = false;
    lb.className = "lb open";
    renderLb();
  }

  function closeLb() {
    state.idx = -1;
    lb.className = "lb";
  }

  function step(delta) {
    var list = filtered();
    if (!list.length) return;
    state.idx = (state.idx + delta + list.length) % list.length;
    state.zoom = false;
    renderLb();
  }

  function renderLb() {
    var list = filtered();
    var f = list[state.idx];
    if (!f) { closeLb(); return; }
    lbTitle.textContent = fileText(f);
    while (lbStage.firstChild) lbStage.removeChild(lbStage.firstChild);
    var isImg = typeof f.contentType === "string" && f.contentType.indexOf("image/") === 0;
    if (isImg && f.previewUrl) {
      var img = document.createElement("img");
      img.src = f.previewUrl;
      img.alt = fileText(f);
      if (state.zoom) img.className = "zoom";
      img.addEventListener("click", function () { state.zoom = !state.zoom; renderLb(); });
      lbStage.appendChild(img);
    } else {
      var box = document.createElement("div");
      box.className = "ext";
      box.textContent = f.contentType || "file";
      lbStage.appendChild(box);
    }
    lbFoot.textContent = "";
    var left = document.createElement("span");
    left.textContent = (f.contentType || "") + " · " + fmtSize(f.size) + " · " + (state.idx + 1) + " / " + list.length;
    var right = document.createElement("span");
    right.textContent = f.publicPath || "";
    lbFoot.appendChild(left);
    lbFoot.appendChild(right);
  }

  function render() {
    var list = filtered();
    countEl.textContent = list.length + " file" + (list.length === 1 ? "" : "s");
    while (grid.firstChild) grid.removeChild(grid.firstChild);
    if (!list.length) {
      var empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = state.files.length ? "No files match your filter." : "No files in Media yet.";
      grid.appendChild(empty);
      resizeSoon();
      return;
    }
    list.forEach(function (f, i) {
      var card = document.createElement("div");
      card.className = "card";
      card.addEventListener("click", function () { openLb(i); });

      var thumb = document.createElement("div");
      thumb.className = "thumb";
      var isImg = typeof f.contentType === "string" && f.contentType.indexOf("image/") === 0;
      if (isImg && f.previewUrl) {
        var img = document.createElement("img");
        img.src = f.previewUrl;
        img.alt = fileText(f);
        img.loading = "lazy";
        thumb.appendChild(img);
      } else {
        var ext = document.createElement("span");
        ext.className = "ext";
        ext.textContent = (f.contentType || "file").split("/").pop();
        thumb.appendChild(ext);
      }

      var meta = document.createElement("div");
      meta.className = "meta";
      var nm = document.createElement("div");
      nm.className = "name";
      nm.textContent = fileText(f);
      var sub = document.createElement("div");
      sub.className = "sub";
      sub.textContent = fmtSize(f.size);
      meta.appendChild(nm);
      meta.appendChild(sub);

      card.appendChild(thumb);
      card.appendChild(meta);
      grid.appendChild(card);
    });
    resizeSoon();
  }

  function resizeSoon() {
    window.requestAnimationFrame(function () {
      var h = Math.max(420, Math.min(1800, document.documentElement.scrollHeight + 24));
      window.opensignoff.resize(h);
    });
  }

  search.addEventListener("input", function () {
    state.query = search.value;
    render();
  });

  document.addEventListener("keydown", function (ev) {
    if (state.idx < 0) return;
    if (ev.key === "Escape") closeLb();
    else if (ev.key === "ArrowLeft") step(-1);
    else if (ev.key === "ArrowRight") step(1);
  });

  async function init() {
    await window.opensignoff.ready();
    var all = [];
    var after = undefined;
    for (var i = 0; i < 10; i++) {
      var res = await window.opensignoff.call("MEDIA.list", [after ? { after: after, limit: 100 } : { limit: 100 }]);
      if (res && Array.isArray(res.files)) all = all.concat(res.files);
      if (!res || !res.next) break;
      after = res.next;
    }
    state.files = all;
    render();
  }

  init().catch(function (err) {
    window.opensignoff.fail(err && err.message ? err.message : String(err));
  });
})();
