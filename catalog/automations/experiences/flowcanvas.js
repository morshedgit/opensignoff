(function () {
  "use strict";

  var style = document.createElement("style");
  style.textContent = [
    "* { box-sizing: border-box; }",
    "html, body { margin: 0; padding: 0; width: 100%; height: 100%; font-family: var(--os-font-body); color: var(--os-text); background: var(--os-canvas); overflow: hidden; user-select: none; }",
    ".shell { display: flex; flex-direction: column; width: 100%; height: 680px; border: 1px solid var(--os-border); border-radius: var(--os-radius); background: var(--os-canvas); overflow: hidden; }",
    ".toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 14px; border-bottom: 1px solid var(--os-border); background: var(--os-surface); z-index: 5; flex-wrap: wrap; }",
    ".tb-left { display: flex; align-items: center; gap: 10px; min-width: 0; }",
    ".tb-title { font-family: var(--os-font-heading); font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }",
    ".pill { padding: 2px 9px; border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid var(--os-border); background: var(--os-canvas); color: var(--os-muted); }",
    ".pill.on { border-color: var(--os-success); color: var(--os-success); }",
    ".pill.wait { border-color: var(--os-warning); color: var(--os-warning); }",
    ".tb-stats { display: flex; gap: 12px; font-size: 11px; color: var(--os-muted); font-variant-numeric: tabular-nums; }",
    ".tb-stats b { color: var(--os-text); margin-right: 3px; }",
    ".tb-right { display: flex; align-items: center; gap: 6px; }",
    ".btn { padding: 5px 9px; border-radius: var(--os-radius-small); border: 1px solid var(--os-border); background: var(--os-canvas); color: var(--os-text); font-size: 11px; font-weight: 500; font-family: inherit; cursor: pointer; }",
    ".btn:hover { border-color: var(--os-accent); color: var(--os-accent); }",
    ".viewport { position: relative; flex: 1; overflow: hidden; cursor: grab; background-image: radial-gradient(var(--os-border-strong) 1px, transparent 1px); background-size: 22px 22px; }",
    ".viewport.panning { cursor: grabbing; }",
    ".stage { position: absolute; left: 0; top: 0; transform-origin: 0 0; width: 2400px; height: 1800px; }",
    ".edges { position: absolute; left: 0; top: 0; width: 2400px; height: 1800px; pointer-events: none; overflow: visible; }",
    ".edge-path { fill: none; stroke: var(--os-border-strong); stroke-width: 2; stroke-linecap: round; }",
    ".edge-path.yes { stroke: var(--os-success); }",
    ".edge-path.no { stroke: var(--os-muted); stroke-dasharray: 5 4; }",
    ".edge-label { position: absolute; transform: translate(-50%, -50%); padding: 2px 8px; border-radius: 999px; font-size: 10px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; border: 1px solid var(--os-border); background: var(--os-canvas); color: var(--os-muted); pointer-events: none; }",
    ".edge-label.yes { border-color: var(--os-success); color: var(--os-success); }",
    ".edge-label.no { border-color: var(--os-border-strong); color: var(--os-muted); }",
    ".node { position: absolute; width: 268px; border-radius: var(--os-radius-small); border: 1px solid var(--os-border-strong); background: var(--os-surface); box-shadow: 0 6px 20px rgba(0,0,0,0.22); cursor: grab; transition: box-shadow 120ms ease, border-color 120ms ease; }",
    ".node:hover { border-color: var(--os-accent); }",
    ".node.dragging { cursor: grabbing; box-shadow: 0 14px 36px rgba(0,0,0,0.38); border-color: var(--os-accent); z-index: 20; }",
    ".node.end { width: 120px; text-align: center; border-radius: 999px; }",
    ".node-bar { height: 3px; border-radius: var(--os-radius-small) var(--os-radius-small) 0 0; background: var(--os-border-strong); }",
    ".node.trig .node-bar { background: var(--os-accent); }",
    ".node.send .node-bar { background: var(--os-text); }",
    ".node.wait .node-bar { background: var(--os-warning); }",
    ".node.cond .node-bar { background: var(--os-success); }",
    ".node-body { padding: 11px 13px 12px; display: flex; flex-direction: column; gap: 5px; }",
    ".node.end .node-body { padding: 8px 14px; align-items: center; }",
    ".node-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }",
    ".node-kind { display: inline-flex; align-items: center; gap: 5px; font-family: var(--os-font-mono); font-size: 10px; font-weight: 600; letter-spacing: 0.1em; text-transform: uppercase; color: var(--os-muted); }",
    ".node.trig .node-kind { color: var(--os-accent); }",
    ".node.cond .node-kind { color: var(--os-success); }",
    ".node.wait .node-kind { color: var(--os-warning); }",
    ".node-kind svg { width: 13px; height: 13px; flex-shrink: 0; }",
    ".node-link { padding: 2px 7px; border-radius: 6px; border: 1px solid var(--os-border); background: var(--os-canvas); color: var(--os-accent); font-size: 10px; font-weight: 600; font-family: inherit; cursor: pointer; }",
    ".node-link:hover { border-color: var(--os-accent); }",
    ".node-title { font-family: var(--os-font-heading); font-size: 14px; font-weight: 600; line-height: 1.25; color: var(--os-text); word-break: break-word; }",
    ".node-sub { font-size: 11px; line-height: 1.4; color: var(--os-muted); }",
    ".port { position: absolute; left: 50%; width: 10px; height: 10px; margin-left: -5px; border-radius: 999px; border: 2px solid var(--os-border-strong); background: var(--os-canvas); }",
    ".port.in { top: -5px; }",
    ".port.out { bottom: -5px; }",
    ".node.trig .port.out { border-color: var(--os-accent); }",
    ".hint { position: absolute; left: 12px; bottom: 10px; font-size: 11px; color: var(--os-muted); background: var(--os-surface); border: 1px solid var(--os-border); border-radius: 6px; padding: 4px 8px; pointer-events: none; }"
  ].join("\n");
  document.head.appendChild(style);

  var NS = "http://www.w3.org/2000/svg";
  function mkSvgIcon(paths) {
    var s = document.createElementNS(NS, "svg");
    s.setAttribute("viewBox", "0 0 24 24");
    s.setAttribute("fill", "none");
    s.setAttribute("stroke", "currentColor");
    s.setAttribute("stroke-width", "2");
    s.setAttribute("stroke-linecap", "round");
    s.setAttribute("stroke-linejoin", "round");
    paths.forEach(function (d) {
      var p = document.createElementNS(NS, "path");
      p.setAttribute("d", d);
      s.appendChild(p);
    });
    return s;
  }

  var ICONS = {
    trig: ["M13 2 3 14h9l-1 8 10-12h-9l1-8z"],
    send: ["M4 4h16v16H4z", "m4 6 8 7 8-7"],
    wait: ["M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z", "M12 6v6l4 2"],
    cond: ["M6 3v12", "M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M18 9a9 9 0 0 1-9 9"],
    end: ["M20 6 9 17l-5-5"]
  };

  var shell = document.createElement("div");
  shell.className = "shell";
  var toolbar = document.createElement("div");
  toolbar.className = "toolbar";
  var tbLeft = document.createElement("div");
  tbLeft.className = "tb-left";
  var tbTitle = document.createElement("span");
  tbTitle.className = "tb-title";
  var tbPill = document.createElement("span");
  tbPill.className = "pill";
  var tbStats = document.createElement("div");
  tbStats.className = "tb-stats";
  tbLeft.appendChild(tbTitle);
  tbLeft.appendChild(tbPill);
  tbLeft.appendChild(tbStats);

  var tbRight = document.createElement("div");
  tbRight.className = "tb-right";

  function mkBtn(text, onClick) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "btn";
    b.textContent = text;
    b.addEventListener("click", onClick);
    return b;
  }

  var viewport = document.createElement("div");
  viewport.className = "viewport";
  var stage = document.createElement("div");
  stage.className = "stage";
  var svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", "edges");
  var defs = document.createElementNS(NS, "defs");

  function mkMarker(id, colorVar) {
    var m = document.createElementNS(NS, "marker");
    m.setAttribute("id", id);
    m.setAttribute("viewBox", "0 0 10 10");
    m.setAttribute("refX", "8");
    m.setAttribute("refY", "5");
    m.setAttribute("markerWidth", "6");
    m.setAttribute("markerHeight", "6");
    m.setAttribute("orient", "auto-start-reverse");
    var path = document.createElementNS(NS, "path");
    path.setAttribute("d", "M 0 1 L 10 5 L 0 9 z");
    path.setAttribute("fill", colorVar);
    m.appendChild(path);
    return m;
  }
  defs.appendChild(mkMarker("arr-def", "var(--os-border-strong)"));
  defs.appendChild(mkMarker("arr-yes", "var(--os-success)"));
  defs.appendChild(mkMarker("arr-no", "var(--os-muted)"));
  svg.appendChild(defs);

  var edgeGroup = document.createElementNS(NS, "g");
  svg.appendChild(edgeGroup);

  var labelsLayer = document.createElement("div");
  var nodesLayer = document.createElement("div");
  stage.appendChild(svg);
  stage.appendChild(labelsLayer);
  stage.appendChild(nodesLayer);
  viewport.appendChild(stage);

  var hint = document.createElement("div");
  hint.className = "hint";
  hint.textContent = "Drag any node to arrange · Drag background to pan · Scroll to zoom";
  viewport.appendChild(hint);

  shell.appendChild(toolbar);
  shell.appendChild(viewport);
  document.body.appendChild(shell);

  var view = { x: 0, y: 0, scale: 1 };
  var nodes = [];
  var nodeMap = {};
  var edges = [];

  function applyTransform() {
    stage.style.transform = "translate(" + view.x + "px, " + view.y + "px) scale(" + view.scale + ")";
  }

  function zoomBy(factor) {
    var next = Math.max(0.45, Math.min(1.6, view.scale * factor));
    var rect = viewport.getBoundingClientRect();
    var cx = rect.width / 2;
    var cy = rect.height / 2;
    view.x = cx - ((cx - view.x) / view.scale) * next;
    view.y = cy - ((cy - view.y) / view.scale) * next;
    view.scale = next;
    applyTransform();
  }

  function fitView() {
    if (!nodes.length) return;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    nodes.forEach(function (n) {
      var w = n.el ? n.el.offsetWidth : (n.type === "end" ? 120 : 268);
      var h = n.el ? n.el.offsetHeight : 88;
      if (n.x < minX) minX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.x + w > maxX) maxX = n.x + w;
      if (n.y + h > maxY) maxY = n.y + h;
    });
    var rect = viewport.getBoundingClientRect();
    var pad = 48;
    var gw = Math.max(1, maxX - minX);
    var gh = Math.max(1, maxY - minY);
    var sc = Math.min(1, (rect.width - pad * 2) / gw, (rect.height - pad * 2) / gh);
    view.scale = Math.max(0.5, sc);
    view.x = (rect.width - gw * view.scale) / 2 - minX * view.scale;
    view.y = Math.max(24, (rect.height - gh * view.scale) / 2 - minY * view.scale);
    applyTransform();
  }

  function layoutGraph() {
    var childrenOf = {};
    edges.forEach(function (e) {
      if (!childrenOf[e.from]) childrenOf[e.from] = [];
      childrenOf[e.from].push(e.to);
    });

    var depthOf = {};
    var orderAtDepth = {};
    var visited = {};
    var queue = [{ id: "__trigger__", d: 0 }];
    while (queue.length) {
      var cur = queue.shift();
      if (visited[cur.id]) continue;
      visited[cur.id] = true;
      depthOf[cur.id] = cur.d;
      if (!orderAtDepth[cur.d]) orderAtDepth[cur.d] = [];
      orderAtDepth[cur.d].push(cur.id);
      (childrenOf[cur.id] || []).forEach(function (cid) {
        if (!visited[cid]) queue.push({ id: cid, d: cur.d + 1 });
      });
    }
    nodes.forEach(function (n) {
      if (!visited[n.id]) {
        var d = Object.keys(orderAtDepth).length;
        depthOf[n.id] = d;
        if (!orderAtDepth[d]) orderAtDepth[d] = [];
        orderAtDepth[d].push(n.id);
      }
    });

    var centerX = 620;
    var gapX = 330;
    var gapY = 148;
    Object.keys(orderAtDepth).forEach(function (dk) {
      var row = orderAtDepth[dk];
      var d = Number(dk);
      var totalW = (row.length - 1) * gapX;
      row.forEach(function (id, idx) {
        var n = nodeMap[id];
        if (!n) return;
        var w = n.type === "end" ? 120 : 268;
        n.x = Math.round(centerX - totalW / 2 + idx * gapX - w / 2);
        n.y = Math.round(44 + d * gapY);
        if (n.el) {
          n.el.style.left = n.x + "px";
          n.el.style.top = n.y + "px";
        }
      });
    });
    renderEdges();
    window.requestAnimationFrame(fitView);
  }

  function renderEdges() {
    while (edgeGroup.firstChild) edgeGroup.removeChild(edgeGroup.firstChild);
    while (labelsLayer.firstChild) labelsLayer.removeChild(labelsLayer.firstChild);

    edges.forEach(function (e) {
      var a = nodeMap[e.from];
      var b = nodeMap[e.to];
      if (!a || !b || !a.el || !b.el) return;

      var x1 = a.x + a.el.offsetWidth / 2;
      var y1 = a.y + a.el.offsetHeight;
      var x2 = b.x + b.el.offsetWidth / 2;
      var y2 = b.y;

      var dy = Math.max(44, Math.abs(y2 - y1) * 0.55);
      var d = "M " + x1 + " " + y1 + " C " + x1 + " " + (y1 + dy) + ", " + x2 + " " + (y2 - dy) + ", " + x2 + " " + y2;

      var path = document.createElementNS(NS, "path");
      path.setAttribute("d", d);
      path.setAttribute("class", "edge-path" + (e.kind ? " " + e.kind : ""));
      path.setAttribute("marker-end", e.kind === "yes" ? "url(#arr-yes)" : e.kind === "no" ? "url(#arr-no)" : "url(#arr-def)");
      edgeGroup.appendChild(path);

      if (e.label) {
        var mx = (x1 + x2) / 2;
        var my = (y1 + y2) / 2;
        var lbl = document.createElement("div");
        lbl.className = "edge-label" + (e.kind ? " " + e.kind : "");
        lbl.textContent = e.label;
        lbl.style.left = mx + "px";
        lbl.style.top = my + "px";
        labelsLayer.appendChild(lbl);
      }
    });
  }

  function buildNodeEl(n) {
    var el = document.createElement("div");
    el.className = "node " + n.type;
    el.style.left = n.x + "px";
    el.style.top = n.y + "px";

    if (n.type !== "trig") {
      var pIn = document.createElement("div");
      pIn.className = "port in";
      el.appendChild(pIn);
    }
    if (n.type !== "end") {
      var pOut = document.createElement("div");
      pOut.className = "port out";
      el.appendChild(pOut);
    }

    if (n.type !== "end") {
      var bar = document.createElement("div");
      bar.className = "node-bar";
      el.appendChild(bar);
    }

    var body = document.createElement("div");
    body.className = "node-body";

    if (n.type === "end") {
      var ek = document.createElement("span");
      ek.className = "node-kind";
      ek.appendChild(mkSvgIcon(ICONS.end));
      ek.appendChild(document.createTextNode("End"));
      body.appendChild(ek);
    } else {
      var top = document.createElement("div");
      top.className = "node-top";
      var kd = document.createElement("span");
      kd.className = "node-kind";
      kd.appendChild(mkSvgIcon(ICONS[n.type] || ICONS.send));
      kd.appendChild(document.createTextNode(n.kindLabel));
      top.appendChild(kd);

      if (n.target) {
        var link = document.createElement("button");
        link.type = "button";
        link.className = "node-link";
        link.textContent = (n.target.hint || "Open") + " ↗";
        link.addEventListener("pointerdown", function (ev) { ev.stopPropagation(); });
        link.addEventListener("click", function (ev) {
          ev.stopPropagation();
          window.opensignoff.open({ kind: n.target.kind, id: n.target.id });
        });
        top.appendChild(link);
      }

      var title = document.createElement("div");
      title.className = "node-title";
      title.textContent = n.title;

      body.appendChild(top);
      body.appendChild(title);
      if (n.sub) {
        var sub = document.createElement("div");
        sub.className = "node-sub";
        sub.textContent = n.sub;
        body.appendChild(sub);
      }
    }

    el.appendChild(body);

    el.addEventListener("pointerdown", function (ev) {
      if (ev.button !== 0) return;
      ev.stopPropagation();
      el.setPointerCapture(ev.pointerId);
      el.classList.add("dragging");
      var startX = ev.clientX;
      var startY = ev.clientY;
      var origX = n.x;
      var origY = n.y;

      function onMove(mv) {
        n.x = Math.round(origX + (mv.clientX - startX) / view.scale);
        n.y = Math.round(origY + (mv.clientY - startY) / view.scale);
        el.style.left = n.x + "px";
        el.style.top = n.y + "px";
        renderEdges();
      }
      function onUp() {
        el.classList.remove("dragging");
        el.removeEventListener("pointermove", onMove);
        el.removeEventListener("pointerup", onUp);
        el.removeEventListener("pointercancel", onUp);
      }
      el.addEventListener("pointermove", onMove);
      el.addEventListener("pointerup", onUp);
      el.addEventListener("pointercancel", onUp);
    });

    n.el = el;
    return el;
  }

  // Pan on viewport background
  viewport.addEventListener("pointerdown", function (ev) {
    if (ev.button !== 0) return;
    viewport.setPointerCapture(ev.pointerId);
    viewport.classList.add("panning");
    var startX = ev.clientX;
    var startY = ev.clientY;
    var origX = view.x;
    var origY = view.y;
    function onMove(mv) {
      view.x = origX + (mv.clientX - startX);
      view.y = origY + (mv.clientY - startY);
      applyTransform();
    }
    function onUp() {
      viewport.classList.remove("panning");
      viewport.removeEventListener("pointermove", onMove);
      viewport.removeEventListener("pointerup", onUp);
      viewport.removeEventListener("pointercancel", onUp);
    }
    viewport.addEventListener("pointermove", onMove);
    viewport.addEventListener("pointerup", onUp);
    viewport.addEventListener("pointercancel", onUp);
  });

  // Wheel zoom
  viewport.addEventListener("wheel", function (ev) {
    ev.preventDefault();
    var factor = ev.deltaY < 0 ? 1.08 : 0.92;
    zoomBy(factor);
  }, { passive: false });

  tbRight.appendChild(mkBtn("-", function () { zoomBy(0.85); }));
  tbRight.appendChild(mkBtn("+", function () { zoomBy(1.18); }));
  tbRight.appendChild(mkBtn("Fit", fitView));
  tbRight.appendChild(mkBtn("Reset layout", layoutGraph));
  toolbar.appendChild(tbLeft);
  toolbar.appendChild(tbRight);

  async function init() {
    var ctx = await window.opensignoff.ready();
    if (!ctx || !ctx.id) {
      window.opensignoff.fail("No automation selected.");
      return;
    }
    var g = await window.opensignoff.action("flowGraph", { id: ctx.id });

    tbTitle.textContent = g.name || "Automation";
    tbPill.className = "pill" + (g.state === "active" ? " on" : g.state === "pending" ? " wait" : "");
    tbPill.textContent = g.stateLabel || "Off";
    while (tbStats.firstChild) tbStats.removeChild(tbStats.firstChild);
    [
      [g.stats && g.stats.sent, "sent"],
      [g.stats && g.stats.delivered, "delivered"],
      [g.stats && g.stats.clicked, "clicked"]
    ].forEach(function (pair) {
      var sp = document.createElement("span");
      var b = document.createElement("b");
      b.textContent = String(pair[0] || 0);
      sp.appendChild(b);
      sp.appendChild(document.createTextNode(pair[1]));
      tbStats.appendChild(sp);
    });

    nodes = [];
    nodeMap = {};
    edges = [];
    while (nodesLayer.firstChild) nodesLayer.removeChild(nodesLayer.firstChild);

    var trigNode = {
      id: "__trigger__",
      type: "trig",
      kindLabel: "Trigger",
      title: (g.trigger && g.trigger.title) || "Trigger",
      sub: (g.trigger && g.trigger.sub) || "",
      target: (g.trigger && g.trigger.target) || null,
      x: 0,
      y: 0
    };
    nodes.push(trigNode);
    nodeMap[trigNode.id] = trigNode;

    var steps = Array.isArray(g.steps) ? g.steps : [];
    if (steps.length) edges.push({ from: "__trigger__", to: steps[0].id });

    steps.forEach(function (st) {
      var type = st.type === "if" ? "cond" : (st.type === "send" || st.type === "wait" || st.type === "end" || st.type === "loop" ? st.type : "send");
      var kindLabel = type === "send" ? "Send email" : type === "wait" ? "Wait" : type === "cond" ? "If / Branch" : type === "loop" ? "Repeat" : "End";
      var n = {
        id: st.id,
        type: type,
        kindLabel: kindLabel,
        title: st.title || kindLabel,
        sub: st.sub || "",
        target: st.target || null,
        x: 0,
        y: 0
      };
      nodes.push(n);
      nodeMap[n.id] = n;

      if (st.type === "if") {
        if (st.then) edges.push({ from: st.id, to: st.then, label: "Yes", kind: "yes" });
        if (st.else) edges.push({ from: st.id, to: st.else, label: "No", kind: "no" });
      } else if (st.next) {
        edges.push({ from: st.id, to: st.next });
      }
    });

    nodes.forEach(function (n) { nodesLayer.appendChild(buildNodeEl(n)); });
    window.opensignoff.resize(700);
    window.requestAnimationFrame(layoutGraph);
  }

  init().catch(function (err) {
    window.opensignoff.fail(err && err.message ? err.message : String(err));
  });
})();
