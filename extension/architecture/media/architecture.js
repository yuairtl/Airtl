/* global acquireVsCodeApi, AirtlX6Canvas */
(function () {
  'use strict';

  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const post = (type, payload) => vscode.postMessage({ type, ...(payload || {}) });
  let ROOT_ID = null;

  // Above this width the three-column layout has enough room for both panels.
  // Below it the inspector floats over the canvas instead of shrinking it.
  const WIDE_LAYOUT_MIN = 1200;
  const NARROW_LAYOUT_MAX = 620;
  // The Details drawer never covers the whole canvas: this strip stays visible so
  // the collapsed Arrange entry (and its menu) can never be hidden behind it, even
  // in a ~340px webview.
  const ALIGN_VISIBLE_STRIP = 176;
  // Must match .hover-card's CSS max-height so the placement box equals what the
  // browser lays out; keep the two in sync if either changes.
  const HOVER_CARD_MAX_HEIGHT = 280;

  const state = {
    model: {
      overview: null,
      projection: null,
      hierarchy: null,
      detail: null,
      connectionDetail: null,
      checkpoints: [],
      diff: null,
      sourceNodes: null,
      project: null,
      impact: null,
      compliance: null,
      externalChange: null,
    },
    browse: {
      levelId: null,
      selection: { objectIds: [], connectionIds: [], objectId: null, connectionId: null },
      viewports: {},
      expanded: new Set(),
      pendingSelection: null,
      tab: 'details',
      panels: { left: true, right: true },
      panelsUserSet: false,
      narrowPanel: null,
      compact: false,
      splitMode: null,
    },
    gesture: {
      connectMode: false,
      connectSource: null,
      hover: null,
      hoverToken: 0,
      hoverSuspended: false,
      dropPreview: null,
      dropPoint: null,
      dropHandled: false,
      recentPlacements: [],
      suppressShapeClickUntil: 0,
      deleteInFlight: new Set(),
      running: false,
      clipboard: null,
    },
    collab: {
      lock: null,
      agentLog: [],
    },
    ui: {
      detailKey: null,
      detailDirty: false,
      detailSource: null,
      controlsSignature: '',
      expectedRevision: null,
      suggestedComplianceModule: '',
      layoutInFlight: false,
      // The transient "Entering…/Returning…" status is tied to a level the
      // user asked for; it may only be replaced once that level's authoritative
      // projection is applied. A failed navigation clears it (see 'error').
      pendingNavigation: null,
    },
    paging: {
      levelId: null,
      wasPaged: false,
      busy: false,
      error: null,
      cursor: null,
    },
  };

  let canvas = null;
  let splitLeft = null;
  let splitRight = null;
  let diffToken = 0;

  function asArray(value) {
    return Array.isArray(value) ? value : [];
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value == null || value === false) continue;
      if (key === 'className') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'html') node.innerHTML = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else if (key === 'value') node.value = value == null ? '' : value;
      else if (key === 'disabled' || key === 'checked' || key === 'draggable' || key === 'selected') node[key] = Boolean(value);
      else node.setAttribute(key, value);
    }
    for (const child of asArray(children)) {
      if (child == null) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function setStatus(text, kind) {
    const node = $('statusText');
    node.textContent = text || '';
    // The status bar truncates with an ellipsis in narrow layouts; keep the full
    // sentence reachable as a tooltip so feedback is never silently cut off.
    node.title = text || '';
    node.className = `grow ${kind === 'error' ? 'error' : kind === 'warn' ? 'warn' : 'muted'}`;
    if (kind === 'error') {
      const banner = $('banner');
      banner.className = 'banner error';
      banner.textContent = text;
      banner.classList.remove('hidden');
      clearTimeout(setStatus._bannerTimer);
      setStatus._bannerTimer = setTimeout(() => banner.classList.add('hidden'), 8000);
    }
  }

  function showBanner(text, kind, action) {
    const banner = $('banner');
    banner.className = `banner ${kind || ''}`.trim();
    banner.innerHTML = '';
    banner.appendChild(el('span', { text }));
    if (action) {
      banner.appendChild(el('button', {
        className: 'banner-action subtle',
        text: action.label,
        onclick: action.run,
      }));
    }
    banner.classList.toggle('hidden', !text);
  }

  function hideBanner() {
    $('banner').classList.add('hidden');
  }

  function mergeByIdentity(baseItems, nextItems, key) {
    const merged = [];
    const indexById = new Map();
    for (const item of [...asArray(baseItems), ...asArray(nextItems)]) {
      if (!item) continue;
      const id = item[key];
      if (id != null && indexById.has(id)) {
        merged[indexById.get(id)] = item;
        continue;
      }
      if (id != null) indexById.set(id, merged.length);
      merged.push(item);
    }
    return merged;
  }

  function mergeProjectionPage(base, page) {
    if (!base || !base.diagram || !page) return page;
    return {
      ...base,
      ...page,
      tree: mergeByIdentity(base.tree, page.tree, 'objectId'),
      boundaryPorts: mergeByIdentity(base.boundaryPorts, page.boundaryPorts, 'id'),
      diagram: {
        ...(page.diagram || {}),
        nodes: mergeByIdentity(base.diagram?.nodes, page.diagram?.nodes, 'key'),
        edges: mergeByIdentity(base.diagram?.edges, page.diagram?.edges, 'key'),
      },
      page: page.page || base.page,
    };
  }

  function pageLoadedCount(page) {
    if (!page) return 0;
    if (Number.isFinite(page.loadedTotal)) return page.loadedTotal;
    if (page.loaded && typeof page.loaded === 'object') {
      return Number(page.loaded.children || 0) + Number(page.loaded.connections || 0) + Number(page.loaded.ports || 0);
    }
    return Number(page.returned || 0);
  }

  function pageText(page, error) {
    if (!page) return 'Layer data is unavailable.';
    const total = Number(page.total || 0);
    const loaded = pageLoadedCount(page);
    const counts = page.counts || {};
    const parts = [];
    if (Number.isFinite(counts.children)) parts.push(`${counts.children} module(s)`);
    if (Number.isFinite(counts.connections)) parts.push(`${counts.connections} connection(s)`);
    if (Number.isFinite(counts.ports)) parts.push(`${counts.ports} port(s)`);
    const inventory = parts.length ? ` · ${parts.join(', ')}` : '';
    if (error) return `Loading stopped after ${loaded} of ${total} direct item(s): ${error}`;
    if (page.complete) return `All ${total} direct item(s) loaded${inventory}`;
    return `Loaded ${loaded} of ${total} direct item(s)${inventory} · ${Math.max(0, total - loaded)} remaining`;
  }

  function updatePaging(page) {
    if (!page) return;
    if (page.complete) {
      state.paging.busy = false;
      state.paging.error = null;
    }
    if (!page.complete) state.paging.wasPaged = true;
    state.paging.cursor = page.nextCursor || null;
  }

  function renderLevelPage() {
    const bar = $('levelPageBar');
    if (!bar) return;
    const page = state.model.projection?.page;
    if (!page || (!state.paging.wasPaged && page.complete)) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    $('levelPageText').textContent = pageText(page, state.paging.error);
    const more = $('loadMoreLevel');
    const retry = $('retryLevelPage');
    const exhausted = Boolean(page.complete) || !page.nextCursor;
    more.classList.toggle('hidden', exhausted || Boolean(state.paging.error));
    more.disabled = state.paging.busy;
    more.textContent = state.paging.busy ? 'Loading…' : 'Load more';
    retry.classList.toggle('hidden', !state.paging.error);
    retry.disabled = state.paging.busy;
  }

  function requestMoreProjection() {
    const page = state.model.projection?.page;
    const cursor = state.paging.cursor || page?.nextCursor;
    if (!cursor || state.paging.busy) return;
    state.paging.busy = true;
    state.paging.error = null;
    renderLevelPage();
    post('loadMoreProjection', { cursor });
  }

  function writable() {
    return Boolean(state.collab.lock && state.collab.lock.writable);
  }

  function editTarget() {
    const target = state.model.projection?.selection?.editTarget || { kind: 'confirmed' };
    return target.proposalId ? { proposalId: target.proposalId } : { kind: 'confirmed' };
  }

  function editTargetKey() {
    return editTarget().proposalId || 'confirmed';
  }

  function currentProposal() {
    const id = editTarget().proposalId;
    return state.model.overview?.proposals?.find((proposal) => proposal.id === id) || null;
  }

  function expectedRevision() {
    if (state.ui.expectedRevision) return state.ui.expectedRevision;
    const target = editTargetKey();
    const sources = state.model.projection?.sources || [];
    const source = sources.find((item) => target === 'confirmed' ? item.kind === 'confirmed' : item.key === target);
    return source?.revisionId || sources[0]?.revisionId || null;
  }

  function selectionIsEmpty() {
    return !state.browse.selection.objectId && !state.browse.selection.connectionId;
  }

  function selectedLabel() {
    const sel = state.browse.selection;
    if (sel.connectionId) {
      const edge = allEdges().find((item) => item.connectionId === sel.connectionId);
      return edge?.label || `Connection ${sel.connectionId.slice(-6)}`;
    }
    if (sel.objectId) {
      const node = allNodes().find((item) => item.objectId === sel.objectId);
      return node?.label || sel.objectId;
    }
    return '';
  }

  function allNodes() {
    const diagram = state.model.projection?.diagram;
    if (!diagram) return [];
    if (diagram.mode === 'side-by-side') return [...asArray(diagram.left?.nodes), ...asArray(diagram.right?.nodes)];
    return asArray(diagram.nodes);
  }

  // Whether a node owns an openable child design. The projection reports the
  // managed child reference (`hasChildren`) and the explicit container
  // declaration (`childDesign`); a plain node with neither never opens a level.
  function nodeHasChildDesign(node) {
    return Boolean(node && (node.hasChildren || node.childDesign));
  }

  function allEdges() {
    const diagram = state.model.projection?.diagram;
    if (!diagram) return [];
    if (diagram.mode === 'side-by-side') return [...asArray(diagram.left?.edges), ...asArray(diagram.right?.edges)];
    return asArray(diagram.edges);
  }

  function levelObjects() {
    return state.model.projection?.tree || [];
  }

  // A node typed `boundary` (or flagged external) is a context reference: a
  // module outside this level that a local connection touches. It is drawn so
  // the wire has both endpoints, but it is NOT a structural child of this level,
  // so it must never be counted, selected, deleted or entered as a module.
  function isBoundaryNode(node) {
    return Boolean(node && (node.type === 'boundary' || node.external));
  }

  function boundaryNodes() {
    return allNodes().filter(isBoundaryNode);
  }

  // In side-by-side comparison the same boundary module appears in both panes;
  // the user cares about how many distinct references are drawn, not how many
  // panes repeat them.
  function boundaryReferenceCount() {
    return new Set(boundaryNodes().map((node) => node.objectId)).size;
  }

  function structuralNodes() {
    return allNodes().filter((node) => !isBoundaryNode(node));
  }

  // Structural children come from the projection tree (the authoritative
  // structural list). An explicitly present `tree: []` means "this level owns
  // no child modules" and must be respected as-is; boundary references then
  // stay out of the count. Fall back to non-boundary diagram nodes only when
  // the projection omits `tree` altogether (older/partial payloads).
  function structuralChildren() {
    const tree = state.model.projection?.tree;
    if (Array.isArray(tree)) return tree;
    return structuralNodes();
  }

  function levelName() {
    return state.model.projection?.level?.name || 'Architecture';
  }

  // ---------------------------------------------------------------- selection

  function normalizeSelection(value) {
    const selection = value || {};
    return {
      objectIds: [...new Set(asArray(selection.objectIds).concat(selection.objectId ? [selection.objectId] : []).filter(Boolean))],
      connectionIds: [...new Set(asArray(selection.connectionIds).concat(selection.connectionId ? [selection.connectionId] : []).filter(Boolean))],
      objectId: selection.objectId || asArray(selection.objectIds)[0] || null,
      connectionId: selection.connectionId || null,
    };
  }

  function setSelection(value, options = {}) {
    hideFitNotice();
    const previous = state.browse.selection;
    const next = normalizeSelection(value);
    state.browse.selection = next;
    if (next.objectIds.length + next.connectionIds.length > 1) hideHoverCard();
    if (canvas) canvas.applySelection(next);
    if (next.objectId && canvas) requestAnimationFrame(() => canvas.ensureObjectVisible(next.objectId));
    renderTree();
    renderBreadcrumb();
    renderSelectionStatus();
    renderDshContext();
    if (options.post !== false) {
      post('selectSelection', {
        selection: next,
        levelId: state.browse.levelId,
        editTarget: editTarget(),
      });
    }
    if (!next.objectId && !next.connectionId) {
      state.model.detail = null;
      state.model.connectionDetail = null;
      state.ui.detailKey = null;
      state.ui.detailDirty = false;
      renderDetail();
      return;
    }
    if (previous.objectId === next.objectId && previous.connectionId === next.connectionId && state.model.detail) {
      renderDetail();
      return;
    }
    requestDetail();
  }

  let detailToken = 0;
  function requestDetail() {
    const sel = state.browse.selection;
    const token = ++detailToken;
    if (sel.objectId) {
      post('selectObject', { objectId: sel.objectId, selection: state.model.projection?.selection, token });
    } else if (sel.connectionId) {
      post('selectConnection', { connectionId: sel.connectionId, selection: state.model.projection?.selection, token });
    }
  }

  // ------------------------------------------------------------------- canvas

  function initCanvas() {
    canvas = new AirtlX6Canvas($('canvas'), {
      callbacks: {
        onSelection: ({ selection, source }) => {
          closeContextMenu();
          // Only a blank click cancels a pending two-click source. Selection
          // plugin churn (deselecting on mousedown) must not silently drop it.
          if (!selection && source === 'blank' && state.gesture.connectSource) {
            showConnectIdle('Wire cancelled on empty canvas. Click a source module to start again, or press Esc to return to Select.');
          }
          setSelection(selection);
        },
        onDrillDown: ({ objectId }) => enterLevel(objectId),
        onConnectClick: ({ objectId }) => handleConnectClick(objectId),
        onMoveObjects: ({ moves }) => {
          if (!moves?.length) return;
          post('moveObjects', { moves, expectedRevision: expectedRevision(), levelId: state.browse.levelId });
          setStatus(`Moving ${moves.length} object(s)…`);
        },
        onBatchGesture: ({ moves, routes }) => {
          const operations = [];
          for (const move of moves || []) {
            operations.push({ op: 'moveObject', id: move.objectId, x: move.x, y: move.y, width: move.width, height: move.height });
          }
          for (const route of routes || []) {
            operations.push({ op: 'setConnectionRoute', id: route.connectionId, route: { mode: route.mode, points: route.points } });
          }
          if (!operations.length) return;
          setStatus(`Committing ${moves?.length || 0} move(s) and ${routes?.length || 0} route(s) as one gesture…`);
          post('applyUserOperations', {
            operations,
            actionLabel: 'move selection and preserve routes',
            expectedRevision: expectedRevision(),
          });
        },
        onCreateConnection: (payload) => {
          if (!writable()) return;
          setStatus('Creating connection…');
          post('createConnection', {
            ...payload,
            levelId: state.browse.levelId,
            expectedRevision: expectedRevision(),
          });
        },
        onReconnectConnection: (payload) => {
          if (!writable()) return;
          setStatus('Reconnecting endpoint…');
          post('reconnectConnection', { ...payload, expectedRevision: expectedRevision() });
        },
        onRouteChanged: (payload) => {
          if (!writable()) return;
          setStatus('Updating route…');
          post('setConnectionRoute', { ...payload, expectedRevision: expectedRevision() });
        },
        onEditLabel: ({ objectId, value }) => {
          post('editLabel', { objectId, value, expectedRevision: expectedRevision() });
        },
        onEditConnectionLabel: ({ connectionId, value }) => {
          post('updateConnection', { id: connectionId, patch: { label: value }, expectedRevision: expectedRevision() });
        },
        onHover: (payload) => requestHover(payload),
        onHoverEnd: () => scheduleHoverHide(),
        onViewport: ({ levelId, viewport }) => {
          state.browse.viewports[levelId] = viewport;
          post('viewport', { levelId, viewport });
          const badge = $('zoomBadge');
          if (badge) badge.textContent = `${Math.round((viewport.scale || 1) * 100)}%`;
        },
        onStatus: ({ text, kind }) => setStatus(text, kind),
        onConnectRefused: (payload) => reportConnectRefusal(payload || {}),
        onConnectingChange: ({ active, sourceObjectId, reason }) => {
          $('edgeChooser').classList.add('hidden');
          if (active) {
            // Dragging a wire is a fresh gesture: drop any half-finished
            // two-click source so the release cannot connect the wrong pair.
            state.gesture.connectSource = null;
            canvas?.setConnectSource(sourceObjectId || null);
            showConnectHint('Release on a target module to connect · Esc cancels');
          } else if (reason === 'user-cancel') {
            // Escape is an explicit user choice: informational, never a warning.
            state.gesture.connectSource = null;
            canvas?.setConnectSource(null);
            if (state.gesture.connectMode) showConnectHint(connectModeHint());
            setStatus('Wire cancelled. Pick a source module again, or press Esc to return to Select.');
          } else if (reason === 'invalid-target') {
            state.gesture.connectSource = null;
            canvas?.setConnectSource(null);
            if (state.gesture.connectMode) showConnectHint(connectModeHint());
            setStatus('No connection made: the wire ended over empty canvas. Click a source module to start again.', 'warn');
          } else if (state.gesture.connectMode) {
            canvas?.setConnectSource(null);
            showConnectHint(connectModeHint());
          } else {
            canvas?.setConnectSource(null);
            hideConnectHint();
          }
        },
        onAmbiguousConnections: ({ connectionIds, labels, position }) => showEdgeChooser(connectionIds, labels, position),
        onContextMenu: (payload) => showCanvasContextMenu(payload),
      },
    });
    setCanvasWritable();
  }

  function setCanvasWritable() {
    if (!canvas) return;
    canvas.setWritable(writable());
    canvas.setConnectMode(state.gesture.connectMode);
    updateModeBadge();
  }

  // One canonical sentence describes the gestures that really exist:
  //   Connect mode: click a module, then click its target (two-click), or drag
  //   from a shape body onto a target.
  //   Select mode: drag from a side dot onto a target.
  // Escape is genuinely two-stage in Connect mode: the first cancels the pending
  // source/wire and stays in Connect; the second leaves Connect.
  const CONNECT_GESTURE_HINT = 'Connect: click a module, then its target — or drag from a shape onto a target. Esc cancels the wire; Esc again returns to Select.';
  const CONNECT_TOOL_TITLE = 'Connect (C): click a module then its target, or drag from a shape onto a target. Esc cancels the wire; Esc again returns to Select.';
  const SELECT_GESTURE_HINT = 'Select: drag a side dot onto another module to connect · drag empty space to marquee-select · Shift-click adds.';

  function connectModeHint() {
    return CONNECT_GESTURE_HINT;
  }

  // Cancelling a connection must leave the user in Connect mode with the
  // prompt that matches that state: no pending source, nothing half-drawn.
  // A user-initiated cancel is not an error, so the status stays informational.
  function showConnectIdle(statusText) {
    state.gesture.connectSource = null;
    canvas?.setConnectSource(null);
    if (state.gesture.connectMode && writable()) {
      showConnectHint(connectModeHint());
      setStatus(statusText || CONNECT_GESTURE_HINT);
    } else {
      hideConnectHint();
    }
  }

  function selectModeHint() {
    return 'Select: drag empty space to marquee-select · Shift-click adds · drag a side dot to connect.';
  }

  // A persistent on-canvas badge keeps the current tool visible while drawing;
  // the toolbar's active class alone is easy to miss at a glance.
  function updateModeBadge() {
    const badge = $('toolBadge');
    if (!badge) return;
    const locked = !writable();
    badge.textContent = locked ? 'Read-only' : state.gesture.connectMode ? 'Connect' : 'Select';
    badge.className = `tool-badge ${locked ? 'readonly' : state.gesture.connectMode ? 'connect' : 'select'}`;
    const help = $('canvasHelp');
    if (help) {
      help.textContent = locked
        ? 'Browse only · wheel zoom · Space+drag pans'
        : state.gesture.connectMode
          ? 'Click a module, then its target — or drag from a shape onto a target · Esc cancels the wire; Esc again returns to Select'
          : 'Drag empty space to select · drag a shape to move · drag a side dot to connect · double-click subsystem enters · F2 renames · Space+drag pans';
    }
  }

  function syncCanvas() {
    if (!canvas) return;
    const projection = state.model.projection;
    const diagram = projection?.diagram;
    if (!diagram) return;
    const levelChanged = state.browse.levelId !== projection.selection.levelId;
    state.browse.levelId = projection.selection.levelId;
    if (projection.breadcrumb?.length) {
      ROOT_ID = projection.breadcrumb[0].objectId;
      state.browse.expanded.add(ROOT_ID);
    }
    if (diagram.mode === 'side-by-side') {
      showSplit('projection', diagram.left, diagram.right, projection.sources);
      return;
    }
    if (state.browse.splitMode === 'projection') hideSplit();
    $('splitArea').classList.add('hidden');
    $('canvas').classList.remove('hidden');
    // Boundary references are still drawn nodes, so the "empty" overlay must
    // stay hidden: it is centred over the drawing area and would cover them.
    // The structural emptiness is explained in the Structure pane instead.
    $('canvasEmpty').classList.toggle('hidden', Boolean(diagram.nodes?.length));
    const viewport = state.browse.viewports[state.browse.levelId] || null;
    canvas.sync(diagram, {
      levelId: state.browse.levelId,
      selection: state.browse.selection,
      viewport,
      forceViewport: levelChanged,
    });
    if (state.browse.selection.objectId || state.browse.selection.connectionId) {
      setTimeout(() => canvas.applySelection(state.browse.selection), 40);
    }
  }

  function initSplitCanvases() {
    if (!splitLeft) {
      splitLeft = new AirtlX6Canvas($('splitLeftCanvas'), { readOnly: true, callbacks: { onStatus: ({ text, kind }) => setStatus(text, kind) } });
    }
    if (!splitRight) {
      splitRight = new AirtlX6Canvas($('splitRightCanvas'), { readOnly: true, callbacks: { onStatus: ({ text, kind }) => setStatus(text, kind) } });
    }
  }

  function showSplit(mode, left, right, sources) {
    initSplitCanvases();
    state.browse.splitMode = mode;
    $('canvas').classList.add('hidden');
    $('splitArea').classList.remove('hidden');
    $('canvasEmpty').classList.add('hidden');
    $('splitLeftLabel').textContent = mode === 'diff'
      ? state.model.diff?.leftLabel || 'Left'
      : `Left: ${sources?.[0]?.label || 'Confirmed'}`;
    $('splitRightLabel').textContent = mode === 'diff'
      ? state.model.diff?.rightLabel || 'Right'
      : `Right: ${sources?.[sources.length - 1]?.label || 'Candidate'}`;
    splitLeft.sync(left, { levelId: `${state.browse.levelId}:left`, selection: null, forceViewport: true });
    splitRight.sync(right, { levelId: `${state.browse.levelId}:right`, selection: null, forceViewport: true });
  }

  function hideSplit() {
    state.browse.splitMode = null;
    $('splitArea').classList.add('hidden');
    $('canvas').classList.remove('hidden');
  }

  function resetTransientCanvasState() {
    closeContextMenu();
    state.gesture.connectSource = null;
    canvas?.setConnectSource(null);
    $('edgeChooser').classList.add('hidden');
    hideHoverCard();
    if (state.gesture.connectMode) showConnectHint(connectModeHint());
    else hideConnectHint();
  }

  function enterLevel(objectId) {
    if (!objectId || objectId === state.browse.levelId) return;
    if (canvas) post('viewport', { levelId: state.browse.levelId, viewport: canvas.getViewport() });
    state.browse.viewports[state.browse.levelId] = canvas ? canvas.getViewport() : null;
    setSelection(null, { post: false });
    resetTransientCanvasState();
    hideSplit();
    state.ui.pendingNavigation = { objectId, text: `Entering ${nodeLabel(objectId) || 'subsystem'}…` };
    setStatus(state.ui.pendingNavigation.text);
    post('drillDown', { objectId });
  }

  function goBack() {
    const crumbs = state.model.projection?.breadcrumb || [];
    if (crumbs.length < 2) return;
    const parent = crumbs[crumbs.length - 2];
    if (canvas) post('viewport', { levelId: state.browse.levelId, viewport: canvas.getViewport() });
    state.browse.viewports[state.browse.levelId] = canvas ? canvas.getViewport() : null;
    setSelection(null, { post: false });
    resetTransientCanvasState();
    hideSplit();
    state.ui.pendingNavigation = { objectId: parent.objectId, text: `Returning to ${parent.name || 'parent level'}…` };
    setStatus(state.ui.pendingNavigation.text);
    post('back', { levelId: parent.objectId });
  }

  // --------------------------------------------------------------------- tree

  function renderBreadcrumb() {
    const host = $('breadcrumb');
    host.innerHTML = '';
    const crumbs = state.model.projection?.breadcrumb || [];
    crumbs.forEach((crumb, index) => {
      const link = el('a', {
        href: '#',
        text: crumb.name,
        onclick: (event) => { event.preventDefault(); enterLevel(crumb.objectId); },
      });
      host.appendChild(link);
      if (index < crumbs.length - 1) host.appendChild(el('span', { className: 'sep', text: '/' }));
    });
    if (crumbs.length > 1) {
      host.appendChild(el('button', {
        className: 'subtle up',
        text: '↑ Up',
        onclick: goBack,
      }));
    }
    const selectedNode = allNodes().find((node) => node.objectId === state.browse.selection.objectId);
    // Openable when the node really owns a child design (children or an explicit
    // container declaration), never merely because it is typed/named subsystem.
    if (selectedNode && nodeHasChildDesign(selectedNode)) {
      host.appendChild(el('button', {
        className: 'subtle up',
        text: 'Enter child design',
        title: 'Open this node’s child diagram (double-click also works)',
        onclick: () => enterLevel(selectedNode.objectId),
      }));
    }
    const count = structuralChildren().length;
    const boundaries = boundaryReferenceCount();
    const edges = allEdges().length;
    const metaParts = [`${count} module(s)`, `${edges} connection(s)`];
    if (boundaries) metaParts.push(`${boundaries} boundary reference${boundaries === 1 ? '' : 's'}`);
    host.appendChild(el('span', {
      className: 'level-meta muted',
      text: metaParts.join(' · '),
      title: boundaries
        ? 'Boundary references are modules from outside this level that a connection touches. They are drawn as context only and are not child modules of this level.'
        : `${count} child module(s) at this level`,
    }));
    const empty = $('canvasEmpty');
    if (empty) {
      const strong = empty.querySelector('strong');
      const hint = empty.querySelector('span');
      if (strong) strong.textContent = crumbs.length > 1 ? `${levelName()} is empty` : 'This level is empty';
      if (hint) {
        // A boundary-only level is genuinely empty as structure, yet the canvas
        // still shows context references. Saying "no modules" alone would read
        // as a contradiction, so the empty state explains both facts.
        hint.textContent = boundaries
          ? `No child modules at this level. ${boundaries} boundary reference${boundaries === 1 ? '' : 's'} remain visible as context for connections that cross this level. Drag a module here to build the child structure.`
          : crumbs.length > 1
            ? 'Drag a module here, or use Up/breadcrumb to return to the parent level.'
            : 'Drag a module from the library, or double-click a subsystem in the tree to enter it.';
      }
    }
  }

  function hierarchyObjects() {
    const hierarchy = state.model.hierarchy;
    if (hierarchy?.objects?.length) return hierarchy.objects;
    return levelObjects().map((item) => ({
      objectId: item.objectId,
      label: item.label,
      type: item.type,
      parentId: null,
      depth: 0,
      hasChildren: item.hasChildren,
    }));
  }

  function expandAncestors(levelId) {
    const byId = new Map(hierarchyObjects().map((item) => [item.objectId, item]));
    let current = byId.get(levelId);
    while (current) {
      state.browse.expanded.add(current.objectId);
      current = current.parentId ? byId.get(current.parentId) : null;
    }
  }

  function selectTreeNode(item, isLevelObject) {
    if (isLevelObject) {
      setSelection({ objectId: item.objectId });
      return;
    }
    const parentId = item.parentId || ROOT_ID || state.model.projection?.breadcrumb?.[0]?.objectId;
    if (nodeHasChildDesign(item)) {
      state.browse.pendingSelection = null;
      enterLevel(item.objectId);
      return;
    }
    state.browse.pendingSelection = { levelId: parentId, objectId: item.objectId };
    if (parentId === state.browse.levelId) {
      state.browse.pendingSelection = null;
      setSelection({ objectId: item.objectId });
      return;
    }
    enterLevel(parentId);
  }

  function renderTree() {
    const host = $('tree');
    host.innerHTML = '';
    const objects = levelObjects();
    const levelIds = new Set(objects.map((item) => item.objectId));
    const byId = new Map(hierarchyObjects().map((item) => [item.objectId, item]));
    const children = new Map();
    for (const item of byId.values()) {
      const key = item.parentId || null;
      if (!children.has(key)) children.set(key, []);
      children.get(key).push(item);
    }
    expandAncestors(state.browse.levelId);

    const renderRows = (parentId, depth, container) => {
      const rows = children.get(parentId) || [];
      for (const item of rows) {
        const isLevelObject = levelIds.has(item.objectId);
        const selected = state.browse.selection.objectIds.includes(item.objectId);
        const row = el('div', {
          className: `tree-item depth-${Math.min(6, depth)}${selected ? ' selected' : ''}${isLevelObject ? '' : ' other-level'}`,
          role: 'treeitem',
          tabindex: '0',
          title: `${item.type} · ${item.objectId}${isLevelObject ? '' : ' · click to navigate'}`,
          onclick: () => selectTreeNode(item, isLevelObject),
          onkeydown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectTreeNode(item, isLevelObject); } },
        }, [
          item.hasChildren
            ? el('button', {
              className: 'tree-twisty subtle',
              text: state.browse.expanded.has(item.objectId) ? '▾' : '▸',
              title: 'Expand or collapse',
              onclick: (event) => {
                event.stopPropagation();
                if (state.browse.expanded.has(item.objectId)) state.browse.expanded.delete(item.objectId);
                else state.browse.expanded.add(item.objectId);
                renderTree();
              },
            })
            : el('span', { className: 'tree-twisty-spacer' }),
          el('span', { className: 'icon', text: item.type === 'subsystem' ? '▣' : item.type === 'text' ? 'T' : '▪' }),
          el('span', { className: 'name', text: item.label }),
        ]);
        const projectionItem = objects.find((object) => object.objectId === item.objectId);
        for (const [source, change] of Object.entries(projectionItem?.states || {})) {
          if (change === 'inherited' || change === 'confirmed') continue;
          row.appendChild(el('span', {
            className: `badge ${change}`,
            text: `${source === 'confirmed' ? '' : `${source.slice(-4)}:`}${change}`,
          }));
        }
        if (item.hasChildren) {
          row.appendChild(el('button', {
            className: 'open-level subtle',
            text: 'Open',
            title: 'Enter this subsystem',
            onclick: (event) => { event.stopPropagation(); enterLevel(item.objectId); },
          }));
        }
        container.appendChild(row);
        if (item.hasChildren && state.browse.expanded.has(item.objectId)) {
          renderRows(item.objectId, depth + 1, container);
        }
      }
    };
    renderRows(null, 0, host);
    // The Structure pane is the only place that can explain an empty level:
    // when boundary references are drawn the canvas empty overlay stays hidden
    // (it would sit on top of the references). The note therefore depends on
    // the structural children of THIS level, not on whether any hierarchy row
    // (possibly from another level) happens to exist.
    if (!objects.length) {
      const boundaries = boundaryReferenceCount();
      host.appendChild(el('div', {
        className: `muted small${byId.size ? ' empty-level-note' : ''}`,
        text: boundaries
          ? `No child modules at this level. ${boundaries} boundary reference${boundaries === 1 ? '' : 's'} ${boundaries === 1 ? 'is' : 'are'} shown on the canvas as context, not as children of this level.`
          : 'No modules yet.',
      }));
    }

    const nodeById = new Map(allNodes().map((node) => [node.objectId, node]));
    const connections = $('connectionList');
    connections.innerHTML = '';
    const edges = allEdges();
    for (const edge of edges) {
      const sourceNode = nodeById.get(edge.sourceObjectId);
      const targetNode = nodeById.get(edge.targetObjectId);
      const sourceName = sourceNode?.label || edge.sourceObjectId;
      const targetName = targetNode?.label || edge.targetObjectId;
      const crossed = isBoundaryNode(sourceNode) || isBoundaryNode(targetNode) || Boolean(edge.external);
      const selected = state.browse.selection.connectionIds.includes(edge.connectionId);
      const row = el('div', {
        className: `connection-row${selected ? ' selected' : ''}`,
        tabindex: '0',
        title: `${edge.connectionId} · ${edge.kind || 'association'}${crossed ? ' · crosses this level boundary' : ''}`,
        onclick: () => setSelection({ connectionId: edge.connectionId }),
        onkeydown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelection({ connectionId: edge.connectionId }); } },
      }, [
        el('span', { fontSize: '10', text: crossed ? '⇥' : '↦' }),
        el('span', { className: 'conn-label', text: `${sourceName} → ${targetName}` }),
        crossed
          ? el('span', { className: 'badge boundary-badge', text: 'boundary', title: 'One endpoint is outside this level, so this connection is drawn as context.' })
          : null,
        el('span', { className: 'badge', text: edge.label || edge.kind || '' }),
      ].filter(Boolean));
      connections.appendChild(row);
    }
    if (!edges.length) connections.appendChild(el('div', { className: 'muted small', text: 'No connections at this level.' }));
    $('treeSummary').textContent = `${objects.length} / ${edges.length}`;
  }

  function renderSelectionStatus() {
    const parts = [];
    if (state.browse.selection.objectIds.length) parts.push(`${state.browse.selection.objectIds.length} module${state.browse.selection.objectIds.length === 1 ? '' : 's'}`);
    if (state.browse.selection.connectionIds.length) parts.push(`${state.browse.selection.connectionIds.length} connection${state.browse.selection.connectionIds.length === 1 ? '' : 's'}`);
    const detailsHint = !presentedPanels().right && parts.length ? ' · press ] for details' : '';
    $('selectionStatus').textContent = parts.length ? `Selected ${parts.join(' · ')}${detailsHint}` : 'No selection';
    // Count what the model says this level owns. Boundary references are
    // context drawings, so counting them as modules contradicts the tree
    // ("0 modules") and misleads the user about the structure.
    const diagram = state.model.projection?.diagram;
    const nodes = structuralChildren().length;
    const boundaries = diagram?.mode === 'side-by-side' ? 0 : boundaryReferenceCount();
    const edges = diagram?.mode === 'side-by-side' ? 0 : diagram?.edges?.length || 0;
    const boundaryText = boundaries ? ` · ${boundaries} boundary ref${boundaries === 1 ? '' : 's'}` : '';
    $('countStatus').textContent = `${nodes} module${nodes === 1 ? '' : 's'} · ${edges} link${edges === 1 ? '' : 's'}${boundaryText}`;
    refreshDeleteButton();
    renderAlignBar();
  }

  // ------------------------------------------------------------------- detail

  function detailKeyForSelection() {
    const sel = state.browse.selection;
    const source = state.ui.detailSource || editTargetKey();
    if (sel.objectId) return `object:${sel.objectId}:${source}`;
    if (sel.connectionId) return `connection:${sel.connectionId}:${source}`;
    return 'none';
  }

  function sourceIsWritable() {
    return writable() && (state.ui.detailSource || 'confirmed') === editTargetKey();
  }

  function renderDetail(force) {
    const host = $('detail');
    const key = detailKeyForSelection();
    if (!force && state.ui.detailKey === key && state.ui.detailDirty) return;
    if (!force && state.ui.detailKey === key && host.contains(document.activeElement) && document.activeElement !== document.body) return;
    state.ui.detailKey = key;
    host.innerHTML = '';

    const sel = state.browse.selection;
    if (!sel.objectId && !sel.connectionId) {
      host.appendChild(el('div', { className: 'muted', html: '<strong>Select a module or connection</strong><br>Hover for a local summary, or click to pin its function, rationale, discussion and constraints here.' }));
      return;
    }
    if (sel.connectionId) {
      renderConnectionDetail(host);
      return;
    }
    renderObjectDetail(host);
  }

  function renderSourceTabs(host, sources, states, revisions) {
    const keys = Object.keys(sources || {});
    if (keys.length <= 1) return;
    const row = el('div', { className: 'source-list' });
    for (const key of keys) {
      row.appendChild(el('button', {
        className: (state.ui.detailSource || keys[0]) === key ? 'active' : '',
        text: key === 'confirmed' ? 'Confirmed' : `Candidate ${key.slice(-6)}`,
        title: `${states?.[key] || ''}${revisions?.[key] ? ` · revision ${revisions[key]}` : ''}`,
        onclick: () => {
          if (state.ui.detailDirty) {
            setStatus('Save or discard the pending edit before switching source.', 'warn');
            return;
          }
          state.ui.detailSource = key;
          state.ui.detailKey = null;
          renderDetail(true);
        },
      }));
    }
    host.appendChild(row);
  }

  function renderObjectDetail(host) {
    const detail = state.model.detail;
    if (!detail || detail.objectId !== state.browse.selection.objectId) {
      host.appendChild(el('div', { className: 'muted', text: 'Loading module details…' }));
      return;
    }
    const sources = detail.sources || {};
    const sourceKey = state.ui.detailSource && sources[state.ui.detailSource] ? state.ui.detailSource : Object.keys(sources)[0];
    state.ui.detailSource = sourceKey;
    const primary = sources[sourceKey] || detail.primary || {};
    const editable = sourceIsWritable();
    // Hierarchy comes from the managed child reference the model reports, never
    // from a type/shape preset: an ordinary rectangle that owns children opens a
    // level; a leaf typed `subsystem` does not pretend to have one.
    const hasChildren = Boolean(detail.hasChildren || detail.childDesign);

    host.appendChild(el('div', { className: 'detail-title' }, [
      el('strong', { text: primary.name || primary.id || 'Module' }),
      el('span', { className: 'badge', text: hasChildren ? 'parent' : 'leaf' }),
    ]));
    host.appendChild(el('div', { className: 'id', text: `${primary.type || 'node'} · ${primary.id || detail.objectId}` }));
    renderSourceTabs(host, sources, detail.states, detail.sourceRevisions);

    const titleSection = el('div', { className: 'section' });
    titleSection.appendChild(el('h3', { text: 'Name' }));
    const nameInput = el('input', { type: 'text', value: primary.name || '' });
    nameInput.disabled = !editable;
    nameInput.addEventListener('input', () => { state.ui.detailDirty = true; });
    titleSection.appendChild(nameInput);
    if (hasChildren) {
      const enterRow = el('div', { className: 'button-row' });
      enterRow.appendChild(el('button', {
        className: 'subtle',
        text: 'Enter child design',
        title: 'Open this node’s child diagram (double-click also works)',
        onclick: () => enterLevel(primary.id),
      }));
      enterRow.appendChild(el('span', { className: 'muted small', text: `${detail.childIds?.length || 0} child node(s)` }));
      titleSection.appendChild(enterRow);
    }
    host.appendChild(titleSection);

    // Brief first: two or three readable lines, the scannable summary a reader
    // needs before the detailed description. Everything is an inline textarea —
    // no modal editor for ordinary text.
    const briefSection = el('div', { className: 'section' });
    briefSection.appendChild(el('h3', { text: 'Brief' }));
    const brief = el('textarea', {
      rows: 3,
      className: 'brief-input',
      value: primary.brief || '',
      placeholder: 'Two or three lines: what this node is and why it exists.',
    });
    brief.disabled = !editable;
    brief.addEventListener('input', () => { state.ui.detailDirty = true; });
    briefSection.appendChild(brief);
    briefSection.appendChild(el('p', { className: 'section-note', text: 'Aim for 2–3 lines; detail belongs in the functional description below.' }));
    host.appendChild(briefSection);

    const functionSection = el('div', { className: 'section' });
    functionSection.appendChild(el('h3', { text: 'Functional description' }));
    const description = el('textarea', {
      rows: 5,
      className: 'description-input',
      value: primary.description || '',
      placeholder: 'Detailed responsibility, behaviour and interfaces of this node.',
    });
    description.disabled = !editable;
    description.addEventListener('input', () => { state.ui.detailDirty = true; });
    functionSection.appendChild(description);
    const layoutSection = el('div', { className: 'section' });
    layoutSection.appendChild(el('h3', { text: 'Layout' }));
    const layoutSettings = primary.layoutSettings || {};
    const role = el('select', { 'aria-label': 'Layout role' });
    for (const option of [{ value: 'auto', text: 'Automatic position' }, { value: 'start', text: 'Flow start' }, { value: 'end', text: 'Flow end' }]) {
      role.appendChild(el('option', { value: option.value, text: option.text, selected: (layoutSettings.role || 'auto') === option.value }));
    }
    role.disabled = !editable;
    role.addEventListener('change', () => { state.ui.detailDirty = true; });
    layoutSection.appendChild(role);
    const priority = el('input', { type: 'number', min: '-100', max: '100', step: '1', 'aria-label': 'Layout priority', value: layoutSettings.priority ?? 0 });
    priority.disabled = !editable;
    priority.addEventListener('input', () => { state.ui.detailDirty = true; });
    layoutSection.appendChild(el('label', { text: 'Priority' }, [priority]));
    const layoutPeers = (caption, key) => {
      const selected = new Set(asArray(layoutSettings[key]));
      const peers = new Map();
      for (const node of allNodes()) {
        if (!node.objectId || node.objectId === primary.id || isBoundaryNode(node) || (node.sourceKey && node.sourceKey !== sourceKey)) continue;
        peers.set(node.objectId, node.label || node.objectId);
      }
      for (const id of selected) if (!peers.has(id)) peers.set(id, `${id} (unavailable)`);
      const select = el('select', { multiple: 'multiple', size: String(Math.min(5, Math.max(2, peers.size))), 'aria-label': caption });
      for (const [id, label] of peers) select.appendChild(el('option', { value: id, text: `${label} · ${id}`, selected: selected.has(id) }));
      select.disabled = !editable;
      select.addEventListener('change', () => { state.ui.detailDirty = true; });
      layoutSection.appendChild(el('label', { text: caption }, [select]));
      return select;
    };
    const before = layoutPeers('Before modules', 'before');
    const parallel = layoutPeers('Parallel with modules', 'parallelWith');
    const saveRow = el('div', { className: 'button-row' });
    const save = el('button', { text: 'Save changes', dataset: { userWrite: '1' } });
    save.disabled = !editable;
    save.addEventListener('click', () => {
      const ops = [];
      if ((nameInput.value || '') !== (primary.name || '')) ops.push({ op: 'setText', id: primary.id, field: 'name', value: nameInput.value });
      if ((brief.value || '') !== (primary.brief || '')) ops.push({ op: 'setText', id: primary.id, field: 'brief', value: brief.value });
      if ((description.value || '') !== (primary.description || '')) ops.push({ op: 'setText', id: primary.id, field: 'description', value: description.value });
      const priorityValue = Number(priority.value);
      if (priority.value.trim() === '' || !Number.isFinite(priorityValue) || priorityValue < -100 || priorityValue > 100) {
        setStatus('Layout priority must be between -100 and 100.', 'error');
        return;
      }
      const beforeIds = [...before.selectedOptions].map((option) => option.value).sort();
      const parallelIds = [...parallel.selectedOptions].map((option) => option.value).sort();
      if (role.value !== (layoutSettings.role || 'auto') || priorityValue !== (layoutSettings.priority ?? 0) ||
          JSON.stringify(beforeIds) !== JSON.stringify([...asArray(layoutSettings.before)].sort()) ||
          JSON.stringify(parallelIds) !== JSON.stringify([...asArray(layoutSettings.parallelWith)].sort())) {
        ops.push({ op: 'updateObject', id: primary.id, patch: { layoutSettings: { ...layoutSettings, role: role.value, priority: priorityValue, before: beforeIds, parallelWith: parallelIds } } });
      }
      if (!ops.length) { state.ui.detailDirty = false; setStatus('No unsaved changes.'); return; }
      state.ui.detailDirty = false;
      post('applyUserOperations', { operations: ops, actionLabel: 'edit module details', expectedRevision: expectedRevision() });
    });
    saveRow.appendChild(save);
    const discard = el('button', { className: 'subtle', text: 'Discard' });
    discard.disabled = !editable;
    discard.addEventListener('click', () => {
      state.ui.detailDirty = false;
      state.ui.detailKey = null;
      renderDetail(true);
    });
    saveRow.appendChild(discard);
    functionSection.appendChild(el('p', { className: 'section-note', text: editable ? 'Saved as one design transaction in the current edit target.' : 'Read-only source. Change the edit target to modify this content.' }));
    host.appendChild(functionSection);
    // Keep the module's name, brief and functional description together before
    // secondary layout policy controls.
    host.appendChild(layoutSection);
    host.appendChild(saveRow);

    // Rationale, discussion and conversation links stay collapsed so the
    // inspector is scannable; the rationale itself remains inline-editable.
    const evidence = el('details', { className: 'detail-expander' });
    evidence.appendChild(el('summary', { text: 'Design rationale, discussion and links' }));
    const rationaleSection = el('div', { className: 'section' });
    rationaleSection.appendChild(el('h3', { text: 'Design rationale' }));
    const rationale = el('textarea', {
      rows: 3,
      value: primary.designSummary || primary.rationale || '',
      placeholder: 'Why this node exists, what alternatives were rejected and what it trades away.',
    });
    rationale.disabled = !editable;
    rationale.addEventListener('input', () => { state.ui.detailDirty = true; });
    rationaleSection.appendChild(rationale);
    const rationaleRow = el('div', { className: 'button-row' });
    const saveRationale = el('button', { text: 'Save rationale', dataset: { userWrite: '1' } });
    saveRationale.disabled = !editable;
    saveRationale.addEventListener('click', () => {
      if ((rationale.value || '') === ((primary.designSummary || primary.rationale) || '')) {
        state.ui.detailDirty = false;
        setStatus('No unsaved changes.');
        return;
      }
      state.ui.detailDirty = false;
      post('applyUserOperations', {
        operations: [{ op: 'setText', id: primary.id, field: 'designSummary', value: rationale.value }],
        actionLabel: 'edit design rationale',
        expectedRevision: expectedRevision(),
      });
    });
    rationaleRow.appendChild(saveRationale);
    rationaleSection.appendChild(rationaleRow);
    evidence.appendChild(rationaleSection);
    host.appendChild(evidence);
    const discussionHost = el('div', {});
    renderDecisionsAndDiscussion(discussionHost, detail);
    evidence.appendChild(discussionHost);

    if (primary.requirement) {
      const req = el('div', { className: 'section' });
      req.appendChild(el('h3', { text: 'Requirement' }));
      req.appendChild(el('div', { text: primary.requirement }));
      host.appendChild(req);
    }

    const constraints = el('div', { className: 'section' });
    constraints.appendChild(el('h3', { text: 'Constraints' }));
    if (asArray(primary.constraints).length) {
      const list = el('ul', { className: 'constraint-list' });
      for (const constraint of primary.constraints) list.appendChild(el('li', { text: String(constraint) }));
      constraints.appendChild(list);
    } else {
      constraints.appendChild(el('div', { className: 'muted small', text: 'No constraints recorded for this module.' }));
    }
    host.appendChild(constraints);

    const linked = el('div', { className: 'section' });
    linked.appendChild(el('h3', { text: 'Connections' }));
    if (asArray(detail.connections).length) {
      for (const connection of detail.connections) {
        linked.appendChild(el('div', {
          className: 'connection-row',
          onclick: () => setSelection({ connectionId: connection.connectionId }),
        }, [
          el('span', { text: connection.direction === 'outgoing' ? '→' : '←' }),
          el('span', { className: 'conn-label', text: `${connection.peerName || connection.peerId}${connection.label ? ` · ${connection.label}` : ''}` }),
        ]));
      }
    } else {
      linked.appendChild(el('div', { className: 'muted small', text: 'No connections at this level.' }));
    }
    host.appendChild(linked);

    const implementation = el('div', { className: 'section' });
    implementation.appendChild(el('h3', { text: 'RTL implementation nodes' }));
    const rtlLinks = asArray(detail.rtlLinks?.links || detail.rtlLinks);
    if (rtlLinks.length) {
      for (const link of rtlLinks) {
        const status = link.status || (link.resolved ? 'resolved' : 'pending');
        const row = el('div', { className: 'connection-row' }, [
          el('span', { text: `${link.targetKind || 'instance'} · ${status}` }),
          el('span', { className: 'conn-label', text: `${link.targetNodeId || link.linkId}${link.targetPath ? ` · ${link.targetPath}` : ''}` }),
        ]);
        const open = el('button', { text: 'Open', dataset: { userWrite: '0' } });
        open.disabled = !link.resolved;
        open.addEventListener('click', () => post('openImplementation', { objectId: primary.id, linkId: link.linkId || link.id }));
        row.appendChild(open);
        if (editable) {
          const unlink = el('button', { text: 'Unlink', dataset: { userWrite: '1' } });
          unlink.addEventListener('click', () => post('unlinkSourceLink', { linkId: link.linkId || link.id }));
          row.appendChild(unlink);
        }
        implementation.appendChild(row);
      }
      implementation.appendChild(el('p', { className: 'section-note', text: 'Links use the current source project’s stable node IDs; a link change is an unconfirmed candidate diff.' }));
    } else if (primary.implementation) {
      // Legacy records are displayed as historical evidence only.  They are
      // never converted into an RTL link by name.
      implementation.appendChild(el('div', { className: 'muted small', text: `Legacy implementation record: ${primary.implementation.symbol || 'source'} @ ${primary.implementation.sourcePath || ''}:${primary.implementation.line || 1}` }));
    } else {
      implementation.appendChild(el('div', { className: 'muted small', text: 'No RTL node linked. This is a functional design object; no source is guessed by name.' }));
    }
    const picker = state.model.sourceNodes && state.model.sourceNodes.objectId === primary.id ? state.model.sourceNodes : null;
    if (picker) {
      const nodes = asArray(picker.nodes);
      if (!nodes.length) {
        implementation.appendChild(el('div', { className: 'muted small', text: picker.state && picker.state !== 'published' ? `Source tree: ${picker.state}` : 'No matching source-tree node in the current project.' }));
      } else {
        const select = el('select', {});
        for (const node of nodes) {
          select.appendChild(el('option', {
            value: node.nodeId,
            text: `${node.kind} · ${node.name || node.nodeId} · ${node.path || ''} (${node.nodeId})`,
          }));
        }
        implementation.appendChild(select);
        const link = el('button', { text: 'Link selected node as candidate', dataset: { userWrite: '1' } });
        link.disabled = !editable;
        link.addEventListener('click', () => {
          const selected = nodes.find((node) => node.nodeId === select.value);
          if (selected) post('linkSourceNode', { objectId: primary.id, nodeId: selected.nodeId, targetKind: selected.kind });
        });
        implementation.appendChild(link);
        if (picker.page && picker.page.complete === false) {
          const more = el('button', { text: `Load more (${picker.page.remaining} remaining)` });
          more.addEventListener('click', () => post('listSourceNodes', { objectId: primary.id, cursor: picker.page.nextCursor, limit: picker.page.limit }));
          implementation.appendChild(more);
        }
      }
    } else {
      const link = el('button', { text: 'Find source node…', dataset: { userWrite: '1' } });
      link.disabled = !editable;
      link.addEventListener('click', () => post('listSourceNodes', { objectId: primary.id, limit: 50 }));
      implementation.appendChild(link);
    }
    host.appendChild(implementation);
  }

  function renderDecisionsAndDiscussion(host, detail) {
    const decisions = asArray(detail.decisions);
    const discussions = asArray(detail.discussions);
    const decisionsSection = el('div', { className: 'section' });
    decisionsSection.appendChild(el('h3', { text: 'Design decisions' }));
    if (decisions.length) {
      for (const decision of decisions) {
        decisionsSection.appendChild(el('div', { className: 'decision' }, [
          el('strong', { text: decision.title || 'Decision' }),
          el('div', { text: decision.decision || '' }),
          el('div', { className: 'muted small', text: decision.rationale || '' }),
          el('div', { className: 'dt', text: `status: ${decision.status || 'proposed'} · revision: ${decision.revisionId || 'unknown'}` }),
        ]));
      }
    } else {
      decisionsSection.appendChild(el('div', { className: 'muted small', text: 'No decision recorded yet. AI analysis is not treated as a decision until explicitly confirmed.' }));
    }
    host.appendChild(decisionsSection);

    const discussionSection = el('div', { className: 'section' });
    discussionSection.appendChild(el('h3', { text: 'Discussion evidence' }));
    if (discussions.length) {
      for (const message of discussions.slice(-8)) {
        discussionSection.appendChild(el('div', { className: 'message' }, [
          el('div', { className: 'role', text: `${message.role || 'event'} · ${message.source?.sessionId ? 'DSH session' : 'recorded'}` }),
          el('div', { text: String(message.text || '').slice(0, 600) }),
        ]));
      }
    } else {
      discussionSection.appendChild(el('div', { className: 'muted small', text: detail.evidenceMissing ? 'A decision references evidence that is missing from the discussion store.' : 'No discussion evidence linked yet.' }));
    }
    host.appendChild(discussionSection);
  }

  function renderConnectionDetail(host) {
    const detail = state.model.connectionDetail;
    if (!detail || detail.connectionId !== state.browse.selection.connectionId) {
      host.appendChild(el('div', { className: 'muted', text: 'Loading connection details…' }));
      return;
    }
    const connection = detail.connection;
    const sourceKey = state.ui.detailSource && detail.sources[state.ui.detailSource] ? state.ui.detailSource : Object.keys(detail.sources || {})[0];
    state.ui.detailSource = sourceKey;
    const visible = detail.sources?.[sourceKey] || connection;
    const source = detail.sourceObject || {};
    const target = detail.targetObject || {};
    const editable = sourceIsWritable();

    host.appendChild(el('div', { className: 'detail-title' }, [
      el('strong', { text: visible.label || 'Connection' }),
      el('span', { className: 'badge', text: visible.kind || 'association' }),
    ]));
    host.appendChild(el('div', { className: 'id', text: `connection · ${detail.connectionId}${detail.sources && Object.keys(detail.sources).length > 1 ? ' · source selector below' : ''}` }));
    renderSourceTabs(host, detail.sources, detail.states, detail.sourceRevisions);
    host.appendChild(el('div', { className: 'section' }, [
      el('h3', { text: 'Relation' }),
      el('div', { className: 'kv' }, [
        el('span', { className: 'k', text: 'From' }), el('span', { text: source.name || visible.source }),
        el('span', { className: 'k', text: 'To' }), el('span', { text: target.name || visible.target }),
        el('span', { className: 'k', text: 'Sides' }), el('span', { text: `${visible.sourceEndpoint?.side || 'auto'} → ${visible.targetEndpoint?.side || 'auto'}` }),
        el('span', { className: 'k', text: 'Arrow' }), el('span', { text: visible.arrow || 'target' }),
        el('span', { className: 'k', text: 'Route' }), el('span', { text: visible.route?.mode === 'manual' ? `manual (${visible.route.points?.length || 0} bend points)` : 'automatic orthogonal' }),
        el('span', { className: 'k', text: 'Evidence' }), el('span', { text: detail.evidenceMissing ? 'missing reference' : `${asArray(detail.discussions).length} message(s)` }),
      ]),
    ]));

    const form = el('div', { className: 'section' });
    form.appendChild(el('h3', { text: 'Label' }));
    const labelInput = el('input', { type: 'text', value: visible.label || '', placeholder: 'Connection label' });
    labelInput.disabled = !editable;
    labelInput.addEventListener('input', () => { state.ui.detailDirty = true; });
    form.appendChild(labelInput);
    // A connection has no shape/name preset field: it is a first-class object
    // with its own brief, detailed description and rationale.
    form.appendChild(el('h3', { text: 'Brief' }));
    const brief = el('textarea', {
      rows: 3,
      className: 'brief-input',
      value: visible.brief || '',
      placeholder: 'Two or three lines: what this relationship carries and why it exists.',
    });
    brief.disabled = !editable;
    brief.addEventListener('input', () => { state.ui.detailDirty = true; });
    form.appendChild(brief);
    form.appendChild(el('p', { className: 'section-note', text: 'Aim for 2–3 lines; the detailed description follows below.' }));

    form.appendChild(el('h3', { text: 'Functional description' }));
    const description = el('textarea', {
      rows: 5,
      className: 'description-input',
      value: visible.description || '',
      placeholder: 'What flows, in which direction, with what timing or protocol contract.',
    });
    description.disabled = !editable;
    description.addEventListener('input', () => { state.ui.detailDirty = true; });
    form.appendChild(description);

    const buttons = el('div', { className: 'button-row' });
    const save = el('button', { text: 'Save connection', dataset: { userWrite: '1' } });
    save.disabled = !editable;
    save.addEventListener('click', () => {
      state.ui.detailDirty = false;
      post('updateConnection', {
        id: detail.connectionId,
        patch: {
          label: labelInput.value,
          brief: brief.value,
          description: description.value,
          rationale: rationale.value,
          requirement: requirement.value,
          constraints: constraints.value.split(';').map((item) => item.trim()).filter(Boolean),
          arrow: arrow.value,
          sourceEndpoint: { ...(visible.sourceEndpoint || {}), side: sourceSide.value, manual: sourceSide.value !== 'auto' },
          targetEndpoint: { ...(visible.targetEndpoint || {}), side: targetSide.value, manual: targetSide.value !== 'auto' },
        },
        expectedRevision: expectedRevision(),
      });
    });
    buttons.appendChild(save);
    const resetRoute = el('button', { className: 'subtle', text: 'Reset route', dataset: { userWrite: '1' } });
    resetRoute.disabled = !editable || visible.route?.mode !== 'manual';
    resetRoute.addEventListener('click', () => {
      post('setConnectionRoute', { connectionId: detail.connectionId, points: [], mode: 'auto', expectedRevision: expectedRevision() });
    });
    buttons.appendChild(resetRoute);
    const remove = el('button', { className: 'subtle', text: 'Delete connection', dataset: { userWrite: '1' } });
    remove.disabled = !editable;
    remove.addEventListener('click', () => deleteSelection());
    buttons.appendChild(remove);
    form.appendChild(buttons);
    host.appendChild(form);

    const reasons = el('details', { className: 'detail-expander' });
    reasons.appendChild(el('summary', { text: 'Design rationale, discussion and links' }));
    const rationaleSection = el('div', { className: 'section' });
    rationaleSection.appendChild(el('h3', { text: 'Design rationale' }));
    const rationale = el('textarea', {
      rows: 3,
      value: visible.rationale || '',
      placeholder: 'Why these modules relate this way, and what alternative was rejected.',
    });
    rationale.disabled = !editable;
    rationale.addEventListener('input', () => { state.ui.detailDirty = true; });
    rationaleSection.appendChild(rationale);
    const rationaleRow = el('div', { className: 'button-row' });
    const saveRationale = el('button', { text: 'Save rationale', dataset: { userWrite: '1' } });
    saveRationale.disabled = !editable;
    saveRationale.addEventListener('click', () => {
      state.ui.detailDirty = false;
      post('updateConnection', {
        id: detail.connectionId,
        patch: { rationale: rationale.value },
        expectedRevision: expectedRevision(),
      });
    });
    rationaleRow.appendChild(saveRationale);
    rationaleSection.appendChild(rationaleRow);
    reasons.appendChild(rationaleSection);

    const advanced = el('div', { className: 'section' });
    advanced.appendChild(el('h3', { text: 'Contract and routing' }));
    const requirement = el('textarea', { value: visible.requirement || '', placeholder: 'Relationship requirement or contract (optional).' });
    requirement.disabled = !editable;
    requirement.addEventListener('input', () => { state.ui.detailDirty = true; });
    const constraints = el('input', {
      type: 'text',
      value: asArray(visible.constraints).join('; '),
      placeholder: 'Constraints separated by semicolons (optional)',
    });
    constraints.disabled = !editable;
    constraints.addEventListener('input', () => { state.ui.detailDirty = true; });
    const arrowRow = el('div', { className: 'field-row' });
    arrowRow.appendChild(el('label', { text: 'Arrow' }));
    const arrow = el('select');
    for (const [value, text] of [['target', 'Target only'], ['source', 'Source only'], ['both', 'Both ends'], ['none', 'No arrow']]) {
      arrow.appendChild(el('option', { value, text, selected: (visible.arrow || 'target') === value }));
    }
    arrow.disabled = !editable;
    arrow.addEventListener('change', () => { state.ui.detailDirty = true; });
    arrowRow.appendChild(arrow);
    const sideRow = el('div', { className: 'field-row' });
    sideRow.appendChild(el('label', { text: 'Source side' }));
    const sourceSide = el('select');
    for (const side of ['auto', 'top', 'right', 'bottom', 'left']) {
      sourceSide.appendChild(el('option', { value: side, text: side, selected: (visible.sourceEndpoint?.side || 'auto') === side }));
    }
    sourceSide.disabled = !editable;
    sourceSide.addEventListener('change', () => { state.ui.detailDirty = true; });
    sideRow.appendChild(sourceSide);
    sideRow.appendChild(el('label', { text: 'Target side', style: 'min-width:60px' }));
    const targetSide = el('select');
    for (const side of ['auto', 'top', 'right', 'bottom', 'left']) {
      targetSide.appendChild(el('option', { value: side, text: side, selected: (visible.targetEndpoint?.side || 'auto') === side }));
    }
    targetSide.disabled = !editable;
    targetSide.addEventListener('change', () => { state.ui.detailDirty = true; });
    sideRow.appendChild(targetSide);
    advanced.appendChild(requirement);
    advanced.appendChild(constraints);
    advanced.appendChild(arrowRow);
    advanced.appendChild(sideRow);
    reasons.appendChild(advanced);
    host.appendChild(reasons);

    const discussionHost = el('div', {});
    renderDecisionsAndDiscussion(discussionHost, detail);
    reasons.appendChild(discussionHost);
  }

  function renderDshContext() {
    const host = $('dshContext');
    if (!host) return;
    host.innerHTML = '';
    host.appendChild(el('span', { className: 'chip accent', text: `Level: ${levelName()}` }));
    if (state.model.project?.project?.name) host.appendChild(el('span', { className: 'chip', text: `Project: ${state.model.project.project.name}` }));
    if (state.browse.selection.objectId) host.appendChild(el('span', { className: 'chip', text: `Module: ${selectedLabel()}` }));
    if (state.browse.selection.connectionId) host.appendChild(el('span', { className: 'chip', text: `Connection: ${selectedLabel()}` }));
    const target = editTarget().proposalId ? currentProposal() : null;
    host.appendChild(el('span', { className: 'chip', text: `Target: ${target ? target.title : 'Confirmed architecture'}` }));
    if (expectedRevision()) host.appendChild(el('span', { className: 'chip', text: `Base: ${expectedRevision().slice(-8)}` }));
    host.appendChild(el('span', { className: 'chip', text: state.collab.lock?.writable ? 'Writable' : 'Read-only lock' }));
  }

  function renderAgentLog() {
    const host = $('agentLog');
    host.innerHTML = '';
    for (const entry of state.collab.agentLog.slice(-60)) {
      host.appendChild(el('div', {}, [
        el('span', { className: 'kind', text: entry.kind || 'event' }),
        el('span', { text: entry.text || entry.title || entry.status || '' }),
      ]));
    }
    if (!state.collab.agentLog.length) host.appendChild(el('div', { className: 'muted small', text: 'No AI task has run in this session.' }));
    $('agentState').textContent = state.gesture.running ? 'running' : (state.collab.lock?.state || '');
  }

  // ----------------------------------------------------------------- controls

  function renderControls() {
    const overview = state.model.overview;
    const projection = state.model.projection;
    if (!overview || !projection) return;
    const signature = JSON.stringify({
      proposals: (overview.proposals || []).map((p) => [p.id, p.kind, p.title, p.reviewState]),
      kinds: projection.selection.kinds,
      proposalIds: projection.selection.proposalIds,
      mode: projection.selection.mode,
      editTarget: projection.selection.editTarget,
      writable: writable(),
    });
    if (signature === state.ui.controlsSignature) {
      updateWriteButtons();
      return;
    }
    state.ui.controlsSignature = signature;

    const kinds = $('kinds');
    kinds.innerHTML = '';
    for (const [value, label] of [['confirmed', 'Confirmed'], ['idea', 'User ideas'], ['discussion', 'Discussion']]) {
      const checkbox = el('input', { type: 'checkbox', value, checked: projection.selection.kinds.includes(value) });
      checkbox.addEventListener('change', applySelectionFromControls);
      kinds.appendChild(el('label', {}, [checkbox, document.createTextNode(label)]));
    }

    const proposalSelect = $('proposalSelect');
    proposalSelect.innerHTML = '<option value="">All selected proposals</option>';
    for (const proposal of overview.proposals || []) {
      proposalSelect.appendChild(el('option', {
        value: proposal.id,
        text: `${proposal.kind === 'idea' ? 'Idea' : 'Discussion'}: ${proposal.title} [${reviewStateLabel(proposal.reviewState)}]`,
        selected: projection.selection.proposalIds.includes(proposal.id),
      }));
    }
    proposalSelect.onchange = applySelectionFromControls;
    $('modeSelect').value = projection.selection.mode;
    $('modeSelect').onchange = applySelectionFromControls;

    const targetSelect = $('editTarget');
    targetSelect.innerHTML = '<option value="confirmed">Confirmed architecture</option>';
    for (const proposal of overview.proposals || []) {
      if (proposal.reviewState === 'accepted' || proposal.reviewState === 'rejected') continue;
      targetSelect.appendChild(el('option', {
        value: proposal.id,
        text: `${proposal.kind === 'idea' ? 'Idea' : 'Candidate'}: ${proposal.title}`,
        selected: editTargetKey() === proposal.id,
      }));
    }
    targetSelect.value = editTargetKey();
    targetSelect.onchange = () => {
      const value = targetSelect.value;
      const selection = {
        ...(projection.selection || {}),
        editTarget: value === 'confirmed' ? { kind: 'confirmed' } : { kind: 'proposal', proposalId: value },
      };
      if (value !== 'confirmed') {
        const proposal = (overview.proposals || []).find((p) => p.id === value);
        if (proposal && !selection.kinds.includes(proposal.kind)) selection.kinds = [...selection.kinds, proposal.kind];
      }
      post('setSelection', { selection });
    };
    renderProposals();
    renderCandidatePanel();
    updateWriteButtons();
  }

  function renderProposals() {
    const host = $('proposalList');
    host.innerHTML = '';
    const proposals = state.model.overview?.proposals || [];
    if (!proposals.length) {
      host.appendChild(el('div', { className: 'muted small', text: 'No user ideas or discussion candidates yet.' }));
      return;
    }
    for (const proposal of proposals) {
      const active = editTargetKey() === proposal.id;
      const card = el('div', {
        className: `proposal-card${active ? ' active' : ''}`,
        onclick: () => {
          if (proposal.reviewState === 'accepted' || proposal.reviewState === 'rejected') return;
          const selection = {
            ...(state.model.projection?.selection || {}),
            kinds: [...new Set([...(state.model.projection?.selection?.kinds || ['confirmed']), proposal.kind])],
            editTarget: { kind: 'proposal', proposalId: proposal.id },
            proposalIds: [proposal.id],
          };
          post('setSelection', { selection });
        },
      }, [
        el('div', { className: 'proposal-head' }, [
          el('strong', { text: proposal.title }),
          el('span', { className: `badge ${proposal.reviewState === 'pending-confirmation' ? 'changed' : ''}`, text: reviewStateLabel(proposal.reviewState) }),
        ]),
        el('div', { className: 'muted', text: `${proposal.kind} · ${proposal.origin || 'user'} · base ${String(proposal.baseRevisionId || '').slice(-8)}` }),
      ]);
      host.appendChild(card);
    }
  }

  // Records the user may confirm independently for the current candidate.
  // Only a diff whose right side is the *current* proposal may feed this list:
  // otherwise a stale comparison from another candidate would let the user
  // confirm ids that belong elsewhere.
  const DIFF_RECORD_KINDS = {
    'object-added': { text: 'Added', noun: 'module' },
    'object-removed': { text: 'Removed', noun: 'module' },
    'object-changed': { text: 'Changed', noun: 'module' },
    'property-changed': { text: 'Changed', noun: 'module' },
    'text-changed': { text: 'Changed', noun: 'module' },
    'moved-level': { text: 'Changed', noun: 'module' },
    'connection-added': { text: 'Added', noun: 'connection' },
    'connection-removed': { text: 'Removed', noun: 'connection' },
    'connection-changed': { text: 'Changed', noun: 'connection' },
  };

  function diffMatchesProposal(proposal) {
    if (!proposal) return false;
    const context = state.model.diff;
    if (!context) return false;
    const right = context.rightRef || {};
    const rightProposalId = context.rightProposalId || right.proposalId || null;
    return Boolean(rightProposalId) && rightProposalId === proposal.id;
  }

  function candidateRecords() {
    if (!diffMatchesProposal(currentProposal())) return [];
    const entries = asArray(state.model.diff?.diff?.entries);
    const added = [];
    const changed = [];
    const removed = [];
    for (const entry of entries) {
      const objectId = entry.objectId || null;
      const connectionId = entry.connectionId || null;
      if (!objectId && !connectionId) continue;
      const kind = entry.kind || '';
      if (kind === 'layout-only' || kind === 'connection-layout-only') continue;
      const label = objectId
        ? (allNodes().find((node) => node.objectId === objectId)?.label || objectId)
        : (allEdges().find((edge) => edge.connectionId === connectionId)?.label || connectionId);
      const record = { objectId, connectionId, label, kind };
      if (/added/i.test(kind)) added.push(record);
      else if (/removed/i.test(kind)) removed.push(record);
      else changed.push(record);
    }
    return [...added, ...changed, ...removed];
  }

  // Human wording only; internal diff enums stay out of the review list.
  function friendlyRecordKind(record) {
    const known = DIFF_RECORD_KINDS[record.kind];
    if (known) return `${known.text} ${known.noun}`;
    return record.objectId ? 'Changed module' : 'Changed connection';
  }

  function updateCandidateRecordCounts() {
    const rows = [...document.querySelectorAll('#candidateRecords input[type="checkbox"]')];
    const checked = rows.filter((input) => input.checked);
    const summary = $('candidateRecordCount');
    if (summary) {
      summary.textContent = rows.length
        ? `${checked.length} of ${rows.length} selected`
        : 'No records to review';
    }
    const selectAll = $('candidateSelectAll');
    if (selectAll) {
      selectAll.checked = rows.length > 0 && checked.length === rows.length;
      selectAll.indeterminate = checked.length > 0 && checked.length < rows.length;
      selectAll.disabled = !rows.length || !writable();
    }
    const confirmRecords = $('confirmRecordsButton');
    if (confirmRecords) {
      confirmRecords.disabled = !writable() || !currentProposal() || !diffMatchesProposal(currentProposal()) || !checked.length;
    }
  }

  // Keep the user's checked ids while the same candidate stays selected, so a
  // failed confirmation does not silently drop their review work.
  function checkedRecordIds() {
    const rows = [...document.querySelectorAll('#candidateRecords input[type="checkbox"]')];
    return new Set(rows.filter((input) => input.checked).map((input) => input.dataset.recordKey).filter(Boolean));
  }

  function setCheckedRecordIds(keys) {
    for (const input of document.querySelectorAll('#candidateRecords input[type="checkbox"]')) {
      if (keys.has(input.dataset.recordKey)) input.checked = true;
    }
    updateCandidateRecordCounts();
  }

  function renderCandidateRecords() {
    const host = $('candidateRecords');
    if (!host) return;
    const checkedBefore = checkedRecordIds();
    host.innerHTML = '';
    const proposal = currentProposal();
    if (!proposal) { host.classList.add('hidden'); updateCandidateRecordCounts(); return; }
    host.classList.remove('hidden');
    if (!diffMatchesProposal(proposal)) {
      // A diff for another candidate (or none at all) is not a review source.
      host.appendChild(el('div', {
        className: 'record-empty',
        text: 'This candidate has not been compared yet. Press Compare with confirmed to list its records before confirming any.',
      }));
      updateCandidateRecordCounts();
      return;
    }
    const records = candidateRecords();
    if (!records.length) {
      host.appendChild(el('div', {
        className: 'record-empty',
        text: 'This comparison has no object or connection changes to confirm individually.',
      }));
      updateCandidateRecordCounts();
      return;
    }
    records.forEach((record, index) => {
      const key = record.objectId ? `object:${record.objectId}` : `connection:${record.connectionId}`;
      const inputId = `candidate-record-${index}`;
      const checkbox = el('input', { type: 'checkbox' });
      checkbox.id = inputId;
      checkbox.dataset.recordKey = key;
      checkbox.dataset.objectId = record.objectId || '';
      checkbox.dataset.connectionId = record.connectionId || '';
      checkbox.disabled = !writable();
      checkbox.checked = checkedBefore.has(key);
      const kindText = friendlyRecordKind(record);
      const labelText = `${record.label} (${kindText})`;
      // The whole text is a real <label>, so clicking the words toggles the box.
      const label = el('label', { className: 'record-label', for: inputId, text: labelText });
      label.htmlFor = inputId;
      const row = el('div', { className: 'record-row' }, [
        checkbox,
        label,
        el('span', { className: 'record-kind', text: kindText }),
      ]);
      checkbox.addEventListener('change', updateCandidateRecordCounts);
      host.appendChild(row);
    });
    updateCandidateRecordCounts();
  }

  // Called whenever the selected candidate changes: a diff and record list from
  // another candidate must never survive.
  function resetCandidateDiffContext() {
    state.model.diff = null;
    $('candidateRecords').innerHTML = '';
    $('diffSummary').textContent = '';
    $('diffList').innerHTML = '';
    updateCandidateRecordCounts();
    renderCandidateRecords();
  }

  function confirmCheckedRecords() {
    const proposal = currentProposal();
    if (!proposal) { setStatus('Select a candidate first.', 'warn'); return; }
    if (!writable()) { setStatus('Take over the write lock to confirm records.', 'warn'); return; }
    if (!diffMatchesProposal(proposal)) {
      setStatus('Compare this candidate with confirmed first; the record list belongs to another comparison.', 'warn');
      return;
    }
    const checked = [...document.querySelectorAll('#candidateRecords input[type="checkbox"]:checked')];
    if (!checked.length) {
      setStatus('Check at least one record to confirm.', 'warn');
      return;
    }
    const objectIds = [...new Set(checked.map((input) => input.dataset.objectId).filter(Boolean))];
    const connectionIds = [...new Set(checked.map((input) => input.dataset.connectionId).filter(Boolean))];
    if (!objectIds.length && !connectionIds.length) { setStatus('Checked records do not name an object or connection.', 'warn'); return; }
    state.ui.pendingConfirmation = {
      proposalId: proposal.id,
      objectIds,
      connectionIds,
      checkedKeys: [...checkedRecordIds()],
    };
    post('confirmProposal', { proposalId: proposal.id, objectIds, connectionIds });    setStatus(`Confirming ${objectIds.length + connectionIds.length} checked record(s); unchecked records stay in the candidate.`);
  }

  function renderCandidatePanel() {
    const proposal = currentProposal();
    const panel = $('candidatePanel');
    const active = Boolean(proposal);
    panel.classList.toggle('hidden', !active);
    $('candidateBadge').classList.toggle('hidden', !active);
    if (proposal) {
      $('candidateBadge').textContent = `Candidate · ${reviewStateLabel(proposal.reviewState)}`;
      $('candidateInfo').innerHTML = `<strong>${escapeHtml(proposal.title)}</strong><br><span class="muted">state: ${escapeHtml(reviewStateLabel(proposal.reviewState))} · base: ${escapeHtml(String(proposal.baseRevisionId || '').slice(-8))} · candidate: ${escapeHtml(String(proposal.headRevisionId || '').slice(-8))}</span>`;
    }
    renderCandidateRecords();
    $('confirmButton').disabled = !writable() || !proposal;
    $('rejectButton').disabled = !writable() || !proposal;
    $('confirmRecordsButton').disabled = !writable() || !proposal || !diffMatchesProposal(proposal)
      || !document.querySelectorAll('#candidateRecords input[type="checkbox"]:checked').length;
  }

  // The native owner is the only source of undo/redo depth; the webview consumes
  // the normalized overview.history shape and falls back to 0 so a missing field
  // can never make an empty stack look undoable.
  function historyDepths() {
    const history = state.model.overview?.history || {};
    const undo = Math.max(0, Number(history.actions) || 0);
    const redo = Math.max(0, Number(history.redo) || 0);
    return { undo, redo };
  }

  function updateWriteButtons() {
    for (const button of document.querySelectorAll('[data-user-write]')) button.disabled = !writable();
    // Undo/Redo are commands over the transaction stack, not generic write
    // gestures: they are only available when the authoritative history depth
    // has an entry. Enabling them on writable() alone let the user click into
    // "Undo stack is empty" after candidate confirmation, which is a checkpoint
    // (not an ordinary undoable edit), so the stack was legitimately empty.
    const depths = historyDepths();
    const canWrite = writable();
    const layoutButton = $('layoutButton');
    if (layoutButton) {
      layoutButton.disabled = !canWrite || state.ui.layoutInFlight;
      layoutButton.title = state.ui.layoutInFlight
        ? 'Auto layout is running; this request has a 50-second limit'
        : 'Lay out this level; relations are unchanged';
    }
    const undoButton = $('undoButton');
    const redoButton = $('redoButton');
    if (undoButton) undoButton.disabled = !canWrite || depths.undo < 1;
    if (redoButton) redoButton.disabled = !canWrite || depths.redo < 1;
    $('askAi').disabled = !writable() || state.gesture.running;
    $('cancelAiButton').disabled = !state.collab.lock || state.collab.lock.writable;
    refreshDeleteButton();
    renderAlignBar();
    if (currentProposal()) {
      $('confirmButton').disabled = !writable();
      $('rejectButton').disabled = !writable();
    }
    // The bulk "[data-user-write]" pass above cannot know that record-level
    // confirmation also needs a diff that belongs to the selected candidate.
    updateCandidateRecordCounts();
    const confirmRecords = $('confirmRecordsButton');
    if (confirmRecords) {
      confirmRecords.disabled = !writable() || !currentProposal()
        || !diffMatchesProposal(currentProposal())
        || !document.querySelectorAll('#candidateRecords input[type="checkbox"]:checked').length;
    }
  }

  function applySelectionFromControls() {
    const kinds = [...document.querySelectorAll('#kinds input:checked')].map((input) => input.value);
    const targetValue = $('editTarget').value || 'confirmed';
    const target = targetValue === 'confirmed' ? { kind: 'confirmed' } : { kind: 'proposal', proposalId: targetValue };
    const proposalValue = $('proposalSelect').value;
    const proposals = state.model.overview?.proposals || [];
    const hasVisibleSource = kinds.includes('confirmed') || proposals.some((proposal) => kinds.includes(proposal.kind) && (!proposalValue || proposal.id === proposalValue));
    if (!hasVisibleSource) kinds.push('confirmed');
    if (!kinds.length) kinds.push('confirmed');
    post('setSelection', {
      selection: {
        ...(state.model.projection?.selection || {}),
        kinds,
        proposalIds: proposalValue ? [proposalValue] : [],
        mode: $('modeSelect').value,
        editTarget: target,
      },
    });
  }

  function setLock(lock) {
    closeContextMenu();
    state.collab.lock = lock || null;
    const node = $('lockState');
    if (!lock) {
      node.textContent = '';
      node.className = 'lock';
    } else if (lock.readOnlyClient || lock.state === 'READ_ONLY_CLIENT') {
      node.textContent = 'Read-only · another window owns this design';
      node.className = 'lock';
    } else if (lock.state === 'USER_EDITING') {
      node.textContent = 'User editing';
      node.className = 'lock';
    } else if (lock.state === 'AI_EDITING') {
      node.textContent = 'AI editing · browse only';
      node.className = 'lock ai';
    } else {
      node.textContent = lock.state;
      node.className = 'lock ai';
    }
    setCanvasWritable();
    if (!lock?.writable) canvas?.setConnectSource(null);
    updateWriteButtons();
    renderDshContext();
    if (lock?.readOnlyClient || lock?.state === 'READ_ONLY_CLIENT') {
      state.gesture.connectSource = null;
      hideConnectHint();
      showBanner('This design is open in another VS Code window. This window is read-only.', 'warn');
    } else if (!lock?.writable && ['AI_EDITING', 'HANDOFF_IN', 'HANDOFF_OUT'].includes(lock?.state)) {
      state.gesture.connectSource = null;
      hideConnectHint();
      const message = 'Write lock is held by AI. Navigation, selection, zoom and recorded evidence remain available.';
      showBanner(message, 'warn', { label: 'Take over', run: () => post('takeover', { reason: 'user takeover from architecture workbench' }) });
    } else if (!lock?.writable) {
      state.gesture.connectSource = null;
      hideConnectHint();
      showBanner(`Design is read-only${lock?.state ? ` (${lock.state})` : ''}.`, 'warn');
    } else if (!state.model.diff && !$('banner').classList.contains('error')) {
      hideBanner();
    }
    // Returning the lock must restore the guidance that belongs to the
    // currently selected tool, not leave Connect mode without a hint.
    if (writable() && state.gesture.connectMode) showConnectHint(connectModeHint());
  }

  // -------------------------------------------------------------------- hover

  function hoverBlockedByMultiSelection() {
    const selection = state.browse.selection;
    return selection.objectIds.length + selection.connectionIds.length > 1;
  }

  // Details already shows the full record of the *currently selected* cell. When
  // the hovered cell is that same cell, the floating card is a duplicate of
  // information the user is already reading — and at 700/900px it can cover the
  // very modules being connected. In that case suppress the transient card and
  // keep the Pin/Ask entry points available where they belong (Details and the
  // context menu).
  function hoverDuplicatesOpenDetails(hoverTarget) {
    if (!hoverTarget) return false;
    if (!presentedPanels().right) return false;
    if (state.browse.tab && state.browse.tab !== 'details') return false;
    const selection = state.browse.selection;
    if (hoverTarget.kind === 'connection') {
      return Boolean(selection.connectionId) && selection.connectionId === hoverTarget.id
        && Boolean(state.model.connectionDetail?.connectionId === hoverTarget.id);
    }
    return Boolean(selection.objectId) && selection.objectId === hoverTarget.id
      && Boolean(state.model.detail?.objectId === hoverTarget.id);
  }

  function requestHover(payload) {
    if (state.gesture.hoverSuspended || hoverBlockedByMultiSelection()) return;
    if (state.browse.splitMode) return;
    // A hover that merely repeats the record already open in Details is not
    // worth a floating card (and at narrow widths that card hides modules).
    if (hoverDuplicatesOpenDetails(payload)) {
      hideHoverCard();
      return;
    }
    const token = ++state.gesture.hoverToken;
    state.gesture.hover = { ...payload, token };
    if (payload.kind === 'connection') {
      post('hoverConnection', { connectionId: payload.id, token, selection: state.model.projection?.selection, position: payload.position });
    } else {
      post('hoverObject', { objectId: payload.id, token, selection: state.model.projection?.selection, position: payload.position });
    }
  }

  let hoverHideTimer = null;
  // A floating card is dismissed shortly after the pointer leaves its object.
  // The external dock sits *below* the drawing surface, so reaching its actions
  // necessarily crosses empty canvas first: it needs a longer grace period than
  // the card, otherwise it disappears mid-travel and the buttons can never be
  // clicked. The in-dock mouseenter handler still cancels the timer outright.
  const HOVER_CARD_HIDE_DELAY = 260;
  const HOVER_DOCK_HIDE_DELAY = 900;
  function scheduleHoverHide() {
    clearTimeout(hoverHideTimer);
    const dock = $('hoverDock');
    const docked = Boolean(dock && !dock.classList.contains('hidden'));
    hoverHideTimer = setTimeout(() => hideHoverCard(), docked ? HOVER_DOCK_HIDE_DELAY : HOVER_CARD_HIDE_DELAY);
  }

  function hideHoverCard() {
    clearTimeout(hoverHideTimer);
    $('hoverCard').classList.add('hidden');
    const dock = $('hoverDock');
    if (dock) dock.classList.add('hidden');
    state.gesture.hover = null;
  }

  function hideHoverDock() {
    const dock = $('hoverDock');
    if (dock) dock.classList.add('hidden');
  }

  // Same Pin/Ask affordances as the floating card, so a hover summary stays
  // actionable no matter which presentation the canvas can afford.
  function hoverActionTarget(kind, id) {
    return kind === 'connection' ? { connectionId: id } : { objectId: id };
  }

  function hoverActionButtons(kind, id, { onAfter, className = 'hover-actions' } = {}) {
    return el('div', { className }, [
      el('button', {
        text: 'Pin details',
        onclick: () => {
          setSelection(hoverActionTarget(kind, id));
          openInspectorTab('details');
          hideHoverCard();
          if (onAfter) onAfter();
        },
      }),
      el('button', {
        text: 'Ask DSH',
        onclick: () => {
          setSelection(hoverActionTarget(kind, id));
          openInspectorTab('dsh');
          hideHoverCard();
          if (onAfter) onAfter();
        },
      }),
    ]);
  }

  // Docked summary used when the canvas genuinely has no free space. It never
  // overlaps the drawing surface, so a different object's summary is still
  // readable while Details shows something else.
  function renderHoverDock(detail, kind, current) {
    let dock = $('hoverDock');
    if (!dock) {
      // Older/stale webview HTML may not carry the dock yet; create it so a
      // hover summary is never silently dropped because of a partial deployment.
      const column = document.querySelector('.canvas-column');
      if (!column) return false;
      dock = el('div', { id: 'hoverDock', className: 'hover-dock', role: 'status', 'aria-live': 'polite' });
      column.appendChild(dock);
    }
    dock.innerHTML = '';
    const title = kind === 'connection'
      ? (detail.connection?.label || 'Untitled connection')
      : (detail.primary?.name || detail.primary?.id || 'Module');
    const kindLabel = kind === 'connection'
      ? `${detail.connection?.kind || 'association'} · connection`
      : (detail.primary?.type || 'module');
    dock.dataset.hoverDockFor = `${kind}:${current.id}`;
    // Header: title block plus a reserved, auto-sized action column. The actions
    // are siblings of the summary, never inside the scrolling body, so a long
    // description can never push Pin/Ask out of view.
    dock.appendChild(el('div', { className: 'hover-dock-head' }, [
      el('div', { className: 'hover-dock-title-block' }, [
        el('span', { className: 'hover-dock-title', text: title }),
        el('span', { className: 'hover-dock-hint', text: ` · ${kindLabel} · no free canvas space, summary docked here` }),
      ]),
      hoverActionButtons(kind, current.id, { className: 'hover-dock-actions' }),
    ]));
    const summary = kind === 'connection'
      ? (detail.connection?.description || 'No relation description recorded yet.')
      : (detail.primary?.description || 'No function description recorded yet.');
    // Only the summary scrolls; the action header stays pinned above it.
    dock.appendChild(el('div', { className: 'hover-dock-body' }, [
      el('div', { className: 'hover-dock-hint', text: summary }),
    ]));
    // The dock lives outside the drawing surface, so the pointer must travel
    // across empty canvas to reach its actions. Without this the pending
    // "pointer left the module" timer fires first and the summary (and its
    // buttons) vanish before they can be used. Entering the dock cancels the
    // hide; leaving it re-arms the normal delay.
    dock.onmouseenter = () => {
      clearTimeout(hoverHideTimer);
      hoverHideTimer = null;
    };
    dock.onmouseleave = () => scheduleHoverHide();
    if (!state.gesture.hoverSuspended) dock.classList.remove('hidden');
    return true;
  }

  // Width of the partial compact Details drawer used above the phone-width
  // breakpoint. At <=620px Details is an exclusive full-canvas view and this
  // overlay width is deliberately not used for canvas geometry.
  function inspectorOverlayWidth(bounds) {
    // <=620px the inspector is a mutually exclusive full-canvas view, not a
    // partial drawer: it claims no horizontal slice. Every consumer (Fit,
    // insertion bounds, hover obstacles, offsets) must agree, otherwise a stale
    // inset would describe a canvas strip that the user cannot see.
    if (narrowExclusiveInspector()) return 0;
    if (!state.browse.compact || !presentedPanels().right) return 0;
    const inspector = $('inspectorPane');
    const measured = inspector?.getBoundingClientRect?.().width || 0;
    // Never claim more than the CSS allows: the drawer keeps a visible strip so
    // the collapsed Arrange entry and its menu have somewhere to live.
    const limit = Math.max(0, Number(bounds.width) - ALIGN_VISIBLE_STRIP);
    if (measured > 0) return Math.min(measured, Number(bounds.width), limit || measured);
    const mainWidth = $('mainGrid')?.getBoundingClientRect?.().width || window.innerWidth || bounds.width;
    const capped = Math.max(150, Math.min(340, mainWidth - ALIGN_VISIBLE_STRIP));
    return Math.min(capped, Math.max(0, Number(bounds.width) - ALIGN_VISIBLE_STRIP) || capped);
  }

  // At the narrow breakpoint the canvas and the inspector are mutually exclusive
  // views: the drawer covers the canvas column instead of squeezing it into a
  // ~200px strip. The canvas keeps its full measured width, so Fit uses the real
  // unobscured viewport and closing Details returns to exactly the frame the
  // user left (no stale inset, no overlapping geometry).
  function narrowExclusiveInspector(width = window.innerWidth) {
    return width <= NARROW_LAYOUT_MAX && presentedPanels(width).right;
  }

  // A card that merely overlaps a module or label by a few pixels still covers
  // that object on screen, so every obstacle is inflated by a measured-safe gap
  // and candidates must overlap by exactly zero.  The gap compensates for real
  // DOM rounding (sub-pixel bbox placement, node borders, label padding) that the
  // projected geometry alone does not capture.
  const HOVER_OBSTACLE_PADDING = 10;
  // Extra guard band on the candidate itself, so a 1px rounding error cannot
  // turn a "clear" placement into a visible sliver of overlap.
  const HOVER_CARD_GUARD = 2;

  // Obstacles the transient hover card must not cover: every visible module box
  // (its label sits inside that box), the on-canvas connection labels, the
  // Align/Arrange toolbar, the Arrange menu, the Connect guidance strip and the
  // Details drawer.  Rectangles are in canvasHost-local pixels and already
  // inflated by HOVER_OBSTACLE_PADDING.
  function hoverCardObstacles(bounds) {
    const host = $('canvasHost');
    const hostRect = host?.getBoundingClientRect?.() || { left: 0, top: 0 };
    const rects = [];
    const pushRect = (left, top, right, bottom, padding = HOVER_OBSTACLE_PADDING) => {
      if (![left, top, right, bottom].every((value) => Number.isFinite(value))) return;
      if (right <= left || bottom <= top) return;
      rects.push({
        left: left - padding,
        top: top - padding,
        right: right + padding,
        bottom: bottom + padding,
      });
    };
    const graph = canvas?.graph;
    const zoom = graph?.zoom?.() || 1;
    // Prefer the rendered node containers' real screen boxes: they include the
    // stroke/border and any transform that the projected x/y/width/height math
    // can miss. Only when no container reports a layout box (headless DOM) do we
    // fall back to projecting module geometry, so nothing is double-counted.
    const nodeContainers = host?.querySelectorAll?.('.x6-node') || [];
    let domNodeBoxes = 0;
    for (const container of nodeContainers) {
      const box = container?.getBoundingClientRect?.();
      if (!box || box.width <= 0 || box.height <= 0) continue;
      domNodeBoxes += 1;
      pushRect(box.left - hostRect.left, box.top - hostRect.top, box.right - hostRect.left, box.bottom - hostRect.top);
    }
    if (domNodeBoxes === 0 && graph?.localToClient) {
      for (const node of allNodes()) {
        if (isBoundaryNode(node)) continue;
        const left = Number(node.x);
        const top = Number(node.y);
        const width = Number(node.width);
        const height = Number(node.height);
        if (![left, top, width, height].every((value) => Number.isFinite(value))) continue;
        let point;
        try { point = graph.localToClient(left, top); } catch { continue; }
        if (!point) continue;
        pushRect(point.x - hostRect.left, point.y - hostRect.top,
          point.x - hostRect.left + width * zoom, point.y - hostRect.top + height * zoom);
      }
    }
    // Connection labels are rendered as DOM `<g class="x6-edge-label">` nodes. The
    // edge itself is never an obstacle: only the visible label box is, so a wire
    // crossing the canvas cannot wall off every placement.
    const labelNodes = host?.querySelectorAll?.('.x6-edge-label') || [];
    for (const label of labelNodes) {
      const box = label?.getBoundingClientRect?.();
      if (!box || box.width <= 0 || box.height <= 0) continue;
      pushRect(box.left - hostRect.left, box.top - hostRect.top, box.right - hostRect.left, box.bottom - hostRect.top);
    }
    for (const element of [$('alignBar'), $('alignOverflow'), $('connectHint')]) {
      if (!element || element.classList.contains('hidden')) continue;
      const box = element.getBoundingClientRect();
      if (!box || box.width <= 0 || box.height <= 0) continue;
      pushRect(box.left - hostRect.left, box.top - hostRect.top, box.right - hostRect.left, box.bottom - hostRect.top);
    }
    const drawer = inspectorOverlayWidth(bounds);
    if (drawer > 0) pushRect(bounds.width - drawer, 0, bounds.width, bounds.height);
    return rects;
  }

  function overlapArea(candidate, rects) {
    let area = 0;
    for (const rect of rects) {
      const width = Math.min(candidate.left + candidate.width, rect.right) - Math.max(candidate.left, rect.left);
      const height = Math.min(candidate.top + candidate.height, rect.bottom) - Math.max(candidate.top, rect.top);
      if (width > 0 && height > 0) area += width * height;
    }
    return area;
  }

  // True when even a single pixel of the candidate touches an obstacle. Used
  // instead of "smallest overlap wins": a 20×8px sliver still covers a module.
  function overlapsAnything(candidate, rects) {
    for (const rect of rects) {
      if (candidate.left < rect.right && candidate.left + candidate.width > rect.left
        && candidate.top < rect.bottom && candidate.top + candidate.height > rect.top) {
        return true;
      }
    }
    return false;
  }

  // Content-driven height used only when the DOM cannot report a layout size
  // (headless tests). It is derived from the rendered card's own text, never a
  // hard-coded constant.
  function estimatedCardContentHeight(card) {
    const text = (card.textContent || '').replace(/\s+/g, ' ').trim();
    const width = Number.parseFloat(card.style.width) || 300;
    // ~5.4px per character at the card's 11px font, minus padding and the action row.
    const charsPerLine = Math.max(18, Math.floor((width - 22) / 5.4));
    const lines = Math.max(1, Math.ceil(text.length / charsPerLine));
    return 18 + lines * 15 + 34;
  }

  // Real rendered size when the browser can report it.  A card that is
  // display:none reports a zero box, and measuring it that way is exactly how a
  // tall summary used to be under-estimated: the placement box stayed small
  // while the laid-out card (capped at 280px, overflow:auto) was taller, so its
  // footer actions ended up outside the canvas clip boundary. The card is
  // therefore laid out for the measurement (visibility:hidden instead of
  // display:none), and the *rendered* overflow is reported separately: a card
  // that needs its own scrollbar hides rows (the footer action row is the last
  // one) and must be presented in the external dock instead.
  function measureHoverCard(card, maxHeight) {
    const wasHidden = card.classList.contains('hidden');
    const previousVisibility = card.style.visibility;
    card.style.maxHeight = `${Math.max(60, Math.round(maxHeight))}px`;
    card.classList.remove('hidden');
    card.style.visibility = 'hidden';
    let box = null;
    let scrollHeight = 0;
    let clientHeight = 0;
    try {
      box = card.getBoundingClientRect();
      scrollHeight = card.scrollHeight || 0;
      clientHeight = card.clientHeight || 0;
    } catch {
      box = null;
    }
    let height = box && Number.isFinite(box.height) && box.height > 0 ? box.height : 0;
    if (!height) height = card.offsetHeight || 0;
    if (!height) height = clientHeight || scrollHeight || 0;
    if (!height) height = estimatedCardContentHeight(card);
    let width = box && Number.isFinite(box.width) && box.width > 0 ? box.width : 0;
    if (!width) width = card.offsetWidth || 0;
    // Overflow test against the box the user actually gets: outer box height
    // when clientHeight is unavailable (headless DOM), the padding box otherwise.
    const overflow = clientHeight > 0 ? scrollHeight > clientHeight + 1 : scrollHeight > height + 1;
    card.style.visibility = previousVisibility;
    if (wasHidden) card.classList.add('hidden');
    return {
      // Border box used for placement: never taller than the space that exists.
      height: Math.max(40, Math.min(height, Math.max(60, maxHeight))),
      // Any content below the card's own fold, including the footer row.
      scrolls: Boolean(scrollHeight > 0 && overflow),
      contentHeight: Math.max(height, scrollHeight),
      width,
    };
  }

  // Width of the card's own border box, so left/right comparisons use the same
  // frame of reference as the measured height.
  function measureHoverCardWidth(card, fallbackWidth) {
    try {
      const box = card.getBoundingClientRect();
      if (box && Number.isFinite(box.width) && box.width > 0) return box.width;
    } catch {}
    const offset = card.offsetWidth || 0;
    return offset > 0 ? offset : fallbackWidth;
  }

  function renderHoverCard(detail, position, kind) {
    if (state.gesture.hoverSuspended || hoverBlockedByMultiSelection()) return;
    const card = $('hoverCard');
    const current = state.gesture.hover;
    if (!current) return;
    // Same guard as requestHover: the record is already open in Details.
    if (hoverDuplicatesOpenDetails(current)) {
      card.classList.add('hidden');
      return;
    }
    card.innerHTML = '';
    if (kind === 'connection') {
      const connection = detail.connection || {};
      const source = detail.sourceObject?.name || connection.source || '';
      const target = detail.targetObject?.name || connection.target || '';
      card.appendChild(el('div', { className: 'hover-title' }, [
        el('strong', { text: connection.label || 'Untitled connection' }),
        el('span', { className: 'hover-kind', text: `${connection.kind || 'association'} · ${source} → ${target}` }),
      ]));
      card.appendChild(el('div', { className: 'hover-body', text: connection.description || 'No relation description recorded yet.' }));
      if (asArray(detail.decisions).length) {
        const decision = detail.decisions[0];
        card.appendChild(el('div', { className: 'hover-decision' }, [
          el('strong', { text: decision.title || 'Decision' }),
          el('div', { text: decision.decision || '' }),
        ]));
      }
      card.appendChild(el('div', { className: 'hover-meta', text: `arrow: ${connection.arrow || 'target'} · side: ${connection.sourceEndpoint?.side || 'auto'} → ${connection.targetEndpoint?.side || 'auto'} · ${asArray(detail.discussions).length} evidence message(s)` }));
      if (asArray(connection.constraints).length) {
        card.appendChild(el('div', { className: 'hover-meta', text: `constraints: ${connection.constraints.join('; ')}` }));
      }
    } else {
      const primary = detail.primary || {};
      card.appendChild(el('div', { className: 'hover-title' }, [
        el('strong', { text: primary.name || primary.id || 'Module' }),
        el('span', { className: 'hover-kind', text: primary.type || 'module' }),
      ]));
      card.appendChild(el('div', { className: 'hover-body', text: primary.description || 'No function description recorded yet.' }));
      if (asArray(detail.decisions).length) {
        const decision = detail.decisions[0];
        card.appendChild(el('div', { className: 'hover-decision' }, [
          el('strong', { text: decision.title || 'Decision' }),
          el('div', { text: decision.decision || '' }),
          el('div', { className: 'muted small', text: decision.cautions || decision.rationale || '' }),
        ]));
      }
      const discussionCount = asArray(detail.discussions).length;
      const revision = detail.sourceRevisions?.[state.ui.detailSource] || Object.values(detail.sourceRevisions || {})[0];
      card.appendChild(el('div', { className: 'hover-meta', text: `${discussionCount ? `${discussionCount} linked discussion message(s).` : 'No linked discussion yet.'}${revision ? ` · revision ${String(revision).slice(-8)}` : ''}` }));
    }
    // Leaving the node starts a short hide timer, but the action buttons live
    // inside this card: if the pointer reaches them the pending hide must be
    // cancelled, otherwise Pin/Ask disappear just as the user clicks them.
    const hoverActions = el('div', {
      className: 'hover-actions',
      onmouseenter: () => {
        clearTimeout(hoverHideTimer);
        hoverHideTimer = null;
      },
      onmouseleave: () => scheduleHoverHide(),
    }, [
      el('button', {
        text: 'Pin details',
        onclick: () => {
          const target = kind === 'connection' ? { connectionId: current.id } : { objectId: current.id };
          setSelection(target);
          openInspectorTab('details');
          hideHoverCard();
        },
      }),
      el('button', {
        text: 'Ask DSH',
        onclick: () => {
          const target = kind === 'connection' ? { connectionId: current.id } : { objectId: current.id };
          setSelection(target);
          openInspectorTab('dsh');
          hideHoverCard();
        },
      }),
    ]);
    card.appendChild(hoverActions);
    const host = $('canvasHost');
    const bounds = host.getBoundingClientRect();
    // A new hover supersedes any docked summary from a previous target.
    hideHoverDock();
    // In compact layout the inspector is an overlay on top of the canvas, so
    // the card must stay inside the part of the canvas the user can actually
    // see. Otherwise a hover near the right edge is cut off by the drawer.
    const visibleWidth = Math.max(160, bounds.width - inspectorOverlayWidth(bounds));
    const cardWidth = Math.max(140, Math.min(330, visibleWidth - 16));
    card.style.width = `${cardWidth}px`;
    // Height is measured from the card the browser actually laid out (its CSS
    // max-height/overflow bounds it), so a long description or decision block
    // cannot be under-estimated by a guessed constant.
    const availableHeight = Math.max(60, bounds.height - 12);
    const measuredCard = measureHoverCard(card, Math.min(HOVER_CARD_MAX_HEIGHT, availableHeight));
    const cardHeight = measuredCard.height;
    // The card must show every row *and* its action footer without its own
    // scrollbar; a clipped footer is exactly the defect this guards. When the
    // measured card needs to scroll, it has no legal position inside the canvas
    // and the summary moves to the external dock below the drawing surface.
    const cardContentClipped = measuredCard.scrolls;
    // The horizontal placement must reason about the final border box too (padding
    // and border are part of what the user sees).
    const measuredWidth = measuredCard.width || measureHoverCardWidth(card, cardWidth) || cardWidth;
    // Diagnostic only: lets tests (and future debugging) confirm the placement box
    // came from a real measurement instead of a hard-coded constant.
    card.dataset.hoverCardHeight = String(Math.round(cardHeight));
    card.dataset.hoverCardContentHeight = String(Math.round(measuredCard.contentHeight));
    card.dataset.hoverCardClipped = cardContentClipped ? 'true' : 'false';
    card.dataset.hoverCardWidth = String(Math.round(measuredWidth));
    const pointerX = Number.isFinite(position?.x) ? position.x - 14 : 10;
    const pointerY = Number.isFinite(position?.y) ? position.y - 14 : 10;
    // Candidate order is "most natural first", but a candidate is only usable when
    // it overlaps an obstacle by exactly zero. A 20×8px sliver still covers a
    // module on screen, so there is no "least overlap wins" fallback.
    const candidates = [];
    const pushCandidate = (left, top) => {
      const x = Math.max(6, Math.min(left, Math.max(6, visibleWidth - measuredWidth - 6)));
      const y = Math.max(6, Math.min(top, Math.max(6, bounds.height - cardHeight - 6)));
      candidates.push({ left: x, top: y, width: measuredWidth, height: cardHeight });
    };
    pushCandidate(pointerX + 14, pointerY + 14);
    pushCandidate(pointerX - measuredWidth - 14, pointerY + 14);
    pushCandidate(pointerX + 14, pointerY - cardHeight - 14);
    pushCandidate(pointerX - measuredWidth - 14, pointerY - cardHeight - 14);
    // Fallbacks: corners of the visible canvas, so a mid-canvas hover still has
    // somewhere clear to go on a small window.
    pushCandidate(6, 6);
    pushCandidate(Math.max(6, visibleWidth - measuredWidth - 6), 6);
    pushCandidate(6, Math.max(6, bounds.height - cardHeight - 6));
    pushCandidate(Math.max(6, visibleWidth - measuredWidth - 6), Math.max(6, bounds.height - cardHeight - 6));
    // Last resort inside the canvas: a coarse grid scan. Details open over a
    // narrow canvas leaves little free space, and a different object's summary
    // must still be reachable rather than silently dropped.
    const stepY = Math.max(24, Math.round(cardHeight / 2));
    const stepX = Math.max(40, Math.round(measuredWidth / 2));
    for (let top = 6; top + cardHeight <= bounds.height - 6; top += stepY) {
      for (let left = 6; left + measuredWidth <= visibleWidth - 6; left += stepX) {
        pushCandidate(left, top);
      }
    }
    const obstacles = hoverCardObstacles(bounds);
    // Zero overlap, with an extra guard band so sub-pixel rounding cannot produce
    // a visible sliver.
    const guarded = { left: 0, top: 0, width: 0, height: 0 };
    let placed = null;
    // The footer row is what makes the card actionable. A card that overflows
    // its own measured box would scroll that row out of sight — the same
    // unreachable-actions defect as overflowing the canvas itself. Such a
    // summary is therefore not placed in the canvas at all; the external dock
    // shows the text and actions.
    if (!cardContentClipped) {
      for (const candidate of candidates) {
        guarded.left = candidate.left + HOVER_CARD_GUARD;
        guarded.top = candidate.top + HOVER_CARD_GUARD;
        guarded.width = Math.max(0, candidate.width - HOVER_CARD_GUARD * 2);
        guarded.height = Math.max(0, candidate.height - HOVER_CARD_GUARD * 2);
        if (overlapsAnything(guarded, obstacles)) continue;
        placed = candidate;
        break;
      }
    }
    if (!placed) {
      // No clear spot exists inside this canvas. Instead of silently dropping the
      // summary (which is what hid a different object's hover while Details was
      // open), dock it below the drawing surface: still readable, never covering
      // modules, labels or the Details drawer.
      if (renderHoverDock(detail, kind, current)) {
        card.classList.add('hidden');
        return;
      }
      card.classList.add('hidden');
      return;
    }
    const best = placed;
    card.style.left = `${best.left}px`;
    card.style.top = `${best.top}px`;
    card.classList.remove('hidden');
    clearTimeout(hoverHideTimer);
    card.onmouseenter = () => clearTimeout(hoverHideTimer);
    card.onmouseleave = () => scheduleHoverHide();
  }

  // ------------------------------------------------------------------- bridge

  function enterLevelFromTree(objectId) {
    enterLevel(objectId);
  }

  // One place decides the wording for a refused connection, so the canvas layer
  // (drag onto the same/unknown module) and the app layer (same module clicked
  // twice) cannot drift apart.
  function reportConnectRefusal({ reason, label }) {
    if (reason === 'same-module') {
      setStatus(`${label || 'This module'} cannot connect to itself. Click a different target module.`, 'warn');
    } else {
      setStatus('A connection needs two different modules. Click a source module, then a different target.', 'warn');
    }
    state.gesture.connectSource = null;
    canvas?.setConnectSource(null);
    if (state.gesture.connectMode) showConnectHint(connectModeHint());
  }

  function handleConnectClick(objectId) {
    if (!writable()) return;
    if (!state.gesture.connectSource) {
      state.gesture.connectSource = objectId;
      canvas?.setConnectSource(objectId);
      showConnectHint(`Source: ${nodeLabel(objectId)}. Now click its target, or drag from a shape onto it.`);
      setStatus(`Source: ${nodeLabel(objectId)}. Click a target module, or press Esc to cancel the wire.`);
      return;
    }
    if (state.gesture.connectSource === objectId) {
      // Same module twice is refused with its own reason; it never reaches the
      // canvas edge layer because no wire was started.
      reportConnectRefusal({ reason: 'same-module', label: nodeLabel(objectId) });
      return;
    }
    const source = state.gesture.connectSource;
    state.gesture.connectSource = null;
    canvas?.setConnectSource(null);
    showConnectHint(connectModeHint());
    setStatus(`Connecting ${nodeLabel(source)} to ${nodeLabel(objectId)}…`);
    post('createConnection', {
      source,
      target: objectId,
      sourceEndpoint: { side: 'auto', ratio: null, manual: false },
      targetEndpoint: { side: 'auto', ratio: null, manual: false },
      arrow: 'target',
      levelId: state.browse.levelId,
      expectedRevision: expectedRevision(),
    });
  }

  function nodeLabel(objectId) {
    return allNodes().find((node) => node.objectId === objectId)?.label || objectId;
  }

  function showConnectHint(text) {
    const hint = $('connectHint');
    hint.textContent = text;
    hint.classList.remove('hidden');
  }

  function hideConnectHint() {
    $('connectHint').classList.add('hidden');
  }

  function showEdgeChooser(connectionIds, labels, position) {
    const host = $('edgeChooser');
    host.innerHTML = '';
    host.appendChild(el('div', { className: 'chooser-title', text: `Choose one of ${connectionIds.length} overlapping connections` }));
    connectionIds.forEach((connectionId, index) => {
      host.appendChild(el('button', {
        text: labels[index] || connectionId,
        onclick: () => {
          setSelection({ connectionId });
          host.classList.add('hidden');
        },
      }));
    });
    host.style.left = `${Math.max(6, Math.min(position?.x || 20, $('canvasHost').clientWidth - 240))}px`;
    host.style.top = `${Math.max(6, Math.min(position?.y || 20, $('canvasHost').clientHeight - 160))}px`;
    host.classList.remove('hidden');
    setTimeout(() => {
      const close = (event) => {
        if (!host.contains(event.target)) {
          host.classList.add('hidden');
          document.removeEventListener('mousedown', close, true);
        }
      };
      document.addEventListener('mousedown', close, true);
    }, 0);
  }

  let contextMenuOutside = null;
  let hoverResumeHandler = null;

  function suspendHoverForMenu() {
    state.gesture.hoverSuspended = true;
    canvas?.setHoverSuspended(true);
    hideHoverCard();
    if (hoverResumeHandler) {
      document.removeEventListener('mousemove', hoverResumeHandler, true);
      hoverResumeHandler = null;
    }
  }

  function resumeHoverAfterPointerMove() {
    if (!state.gesture.hoverSuspended || hoverResumeHandler) return;
    hoverResumeHandler = () => {
      state.gesture.hoverSuspended = false;
      canvas?.setHoverSuspended(false);
      document.removeEventListener('mousemove', hoverResumeHandler, true);
      hoverResumeHandler = null;
    };
    document.addEventListener('mousemove', hoverResumeHandler, true);
  }

  function closeContextMenu() {
    const menu = $('contextMenu');
    const wasOpen = Boolean(menu && !menu.classList.contains('hidden'));
    if (menu) menu.classList.add('hidden');
    if (contextMenuOutside) {
      document.removeEventListener('mousedown', contextMenuOutside, true);
      contextMenuOutside = null;
    }
    if (wasOpen) resumeHoverAfterPointerMove();
  }

  function uniqueId(prefix, taken) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const candidate = `${prefix}_${Math.floor(Math.random() * 0xffffffffffff).toString(16)}${attempt}`;
      if (!taken.has(candidate)) { taken.add(candidate); return candidate; }
    }
    return `${prefix}_${Date.now().toString(16)}${Math.floor(Math.random() * 0xfff).toString(16)}`;
  }

  // Native and JS projections expose module text either inline or through the
  // `texts` map; read whichever exists without inventing missing fields.
  function objectNotes(node) {
    const object = node.object || {};
    const texts = object.texts || {};
    const read = (key) => {
      const direct = object[key];
      if (typeof direct === 'string') return direct;
      const record = texts[key];
      if (record && typeof record.content === 'string') return record.content;
      return '';
    };
    const constraints = Array.isArray(object.constraints) ? object.constraints : [];
    return { description: read('description'), requirement: read('requirement'), constraints };
  }

  function selectedNodeIds(fallbackObjectId) {
    const available = allNodes().filter((node) => !isBoundaryNode(node)).map((node) => node.objectId);
    const selected = state.browse.selection.objectIds.filter((id) => available.includes(id));
    if (selected.length > 1 && selected.includes(fallbackObjectId)) return selected;
    return available.includes(fallbackObjectId) ? [fallbackObjectId] : [];
  }

  // Duplicating a multi-selection copies the modules and only the connections
  // whose two endpoints are inside the selection, as one design transaction.
  function duplicateGroup(objectIds) {
    const taken = new Set([
      ...allNodes().map((node) => node.objectId),
      ...allEdges().map((edge) => edge.connectionId),
    ]);
    const nodes = objectIds
      .map((id) => allNodes().find((node) => node.objectId === id))
      .filter(Boolean);
    const idMap = new Map();
    const operations = [];
    const left = Math.min(...nodes.map((node) => node.x));
    const top = Math.min(...nodes.map((node) => node.y));
    const right = Math.max(...nodes.map((node) => node.x + node.width));
    const bottom = Math.max(...nodes.map((node) => node.y + node.height));
    let dx = 24;
    let dy = 24;
    const bounds = (canvas?.rightInset || canvas?.leftInset) ? canvas.getVisibleLocalBounds?.() : null;
    if (bounds) {
      if (right + dx > bounds.right) dx = bounds.right - right;
      if (left + dx < bounds.left) dx = bounds.left - left;
      if (bottom + dy > bounds.bottom) dy = bounds.bottom - bottom;
      if (top + dy < bounds.top) dy = bounds.top - top;
      if (right - left > bounds.right - bounds.left) dx = bounds.left - left;
      if (bottom - top > bounds.bottom - bounds.top) dy = bounds.top - top;
    }
    for (const node of nodes) {
      const newId = uniqueId('module', taken);
      idMap.set(node.objectId, newId);
      const notes = objectNotes(node);
      operations.push({
        op: 'createObject',
        id: newId,
        parentId: state.browse.levelId,
        type: node.type,
        shape: node.shape,
        name: `${node.label || 'Module'} copy`,
        x: Math.round(node.x + dx),
        y: Math.round(node.y + dy),
        width: node.width,
        height: node.height,
        description: notes.description || undefined,
        requirement: notes.requirement || undefined,
        constraints: notes.constraints.length ? notes.constraints : undefined,
      });
    }
    for (const edge of allEdges()) {
      if (edge.external) continue;
      if (!idMap.has(edge.sourceObjectId) || !idMap.has(edge.targetObjectId)) continue;
      const connection = edge.connection || {};
      const route = edge.route && edge.route.mode === 'manual' && asArray(edge.route.points).length
        ? { mode: 'manual', points: asArray(edge.route.points).map((point) => ({ x: Math.round(point.x + dx), y: Math.round(point.y + dy) })) }
        : undefined;
      operations.push({
        op: 'createConnection',
        id: uniqueId('conn', taken),
        source: idMap.get(edge.sourceObjectId),
        target: idMap.get(edge.targetObjectId),
        kind: connection.kind || edge.kind || 'association',
        label: connection.label || edge.label || '',
        description: connection.description || '',
        requirement: connection.requirement || '',
        constraints: asArray(connection.constraints),
        arrow: connection.arrow || edge.arrow || 'target',
        sourceEndpoint: connection.sourceEndpoint || edge.sourceEndpoint,
        targetEndpoint: connection.targetEndpoint || edge.targetEndpoint,
        route,
      });
    }
    if (!operations.length) return;
    post('applyUserOperations', {
      operations,
      actionLabel: 'duplicate selection',
      expectedRevision: expectedRevision(),
    });
    setStatus(`Duplicating ${nodes.length} module(s) and ${operations.length - nodes.length} connection(s)…`);
  }

  // ------------------------------------------------------------- clipboard
  //
  // The clipboard is data, not design state: a bounded snapshot of the copied
  // shapes plus only links whose two endpoints are inside the copy.  It lives in
  // this webview's own state so it survives the page recreation caused by an
  // ordinary project switch (the panel replaces webview.html on bootstrap), yet
  // it is not shared with unrelated panels or workspaces and never expires into
  // permanent storage.  A snapshot older than CLIPBOARD_TTL_MS is refused.
  const CLIPBOARD_KIND = 'airtl.architecture.module-clipboard/1';
  const CLIPBOARD_MAX_OBJECTS = 200;
  const CLIPBOARD_MAX_LINKS = CLIPBOARD_MAX_OBJECTS * 4;
  const CLIPBOARD_TEXT_LIMIT = 4096;

  function designIdentity() {
    return state.model.overview?.designId || state.model.projection?.designId || null;
  }

  function boundedClipboardText(value, limit = CLIPBOARD_TEXT_LIMIT) {
    if (typeof value !== 'string') return '';
    return value.length > limit ? value.slice(0, limit) : value;
  }

  function boundedClipboardNumber(value, fallback = 0, min = -1e6, max = 1e6) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.max(min, Math.min(max, number));
  }

  // Restoring a saved snapshot is a trust boundary: accept only the versions and
  // fields this build understands, cap the collection sizes and clamp every
  // string/number, so stale or malformed webview state can never inject ids,
  // parents, endpoints, ports or routes into a paste.
  function boundedClipboard(raw) {
    if (!raw || raw.kind !== CLIPBOARD_KIND) return null;
    const objects = asArray(raw.objects).slice(0, CLIPBOARD_MAX_OBJECTS).filter((item) => item && typeof item === 'object');
    if (!objects.length) return null;
    let dropped = false;
    const sanitizedObjects = objects.map((item) => {
      if (!Number.isFinite(Number(item.x)) || !Number.isFinite(Number(item.y))) { dropped = true; return null; }
      return {
        type: boundedClipboardText(item.type, 32),
        shape: boundedClipboardText(item.shape, 32),
        name: boundedClipboardText(item.name, 512) || 'Module',
        x: boundedClipboardNumber(item.x),
        y: boundedClipboardNumber(item.y),
        width: boundedClipboardNumber(item.width, 180, 1, 4096),
        height: boundedClipboardNumber(item.height, 64, 1, 4096),
        description: boundedClipboardText(item.description),
        requirement: boundedClipboardText(item.requirement),
        constraints: asArray(item.constraints).slice(0, 20).map((entry) => boundedClipboardText(entry, 512)).filter(Boolean),
        hasChildren: Boolean(item.hasChildren),
        childDesign: Boolean(item.childDesign),
      };
    }).filter(Boolean);
    if (dropped || !sanitizedObjects.length) return null;
    const links = asArray(raw.links).slice(0, CLIPBOARD_MAX_LINKS).map((link) => {
      if (!link || typeof link !== 'object') return null;
      const sourceIndex = Number(link.sourceIndex);
      const targetIndex = Number(link.targetIndex);
      if (!Number.isInteger(sourceIndex) || !Number.isInteger(targetIndex)) return null;
      if (sourceIndex < 0 || sourceIndex >= sanitizedObjects.length) return null;
      if (targetIndex < 0 || targetIndex >= sanitizedObjects.length) return null;
      return {
        kind: boundedClipboardText(link.kind, 64),
        label: boundedClipboardText(link.label, 512),
        description: boundedClipboardText(link.description),
        requirement: boundedClipboardText(link.requirement),
        constraints: asArray(link.constraints).slice(0, 20).map((entry) => boundedClipboardText(entry, 512)).filter(Boolean),
        arrow: boundedClipboardText(link.arrow, 16) || 'target',
        sourceIndex,
        targetIndex,
      };
    }).filter(Boolean);
    const copiedAt = Number(raw.copiedAt);
    if (!Number.isFinite(copiedAt) || copiedAt <= 0) return null;
    return {
      kind: CLIPBOARD_KIND,
      designId: boundedClipboardText(raw.designId, 128) || null,
      levelId: boundedClipboardText(raw.levelId, 128) || null,
      levelName: boundedClipboardText(raw.levelName, 256),
      objects: sanitizedObjects,
      links,
      copiedAt,
    };
  }

  function restoreClipboardFromState() {
    try {
      const saved = vscode.getState?.();
      const restored = boundedClipboard(saved?.clipboard);
      state.gesture.clipboard = restored;
    } catch {
      state.gesture.clipboard = null;
    }
  }

  function saveClipboardToState(snapshot) {
    persistClipboardState(snapshot);
    // The extension host owns a transient copy for the lifetime of this panel.
    // A project switch replaces webview.html; the host can therefore restore
    // this payload even on VS Code builds that do not retain webview state for
    // an HTML replacement.
    post('clipboardSnapshot', { clipboard: snapshot || null });
  }

  function persistClipboardState(snapshot) {
    try {
      const previous = vscode.getState?.() || {};
      const next = { ...previous };
      if (snapshot) next.clipboard = snapshot;
      else delete next.clipboard;
      vscode.setState?.(next);
    } catch {
      // Webview state is an optimization; the in-memory clipboard still works.
    }
  }

  function clipboardSnapshot(objectIds) {
    const nodes = objectIds
      .map((id) => allNodes().find((node) => node.objectId === id))
      .filter((node) => node && !isBoundaryNode(node));
    if (!nodes.length) return null;
    const wanted = new Set(nodes.map((node) => node.objectId));
    const records = nodes.slice(0, CLIPBOARD_MAX_OBJECTS).map((node) => {
      const notes = objectNotes(node);
      return {
        type: node.type,
        shape: node.shape,
        name: node.label || 'Module',
        x: node.x,
        y: node.y,
        width: node.width,
        height: node.height,
        description: notes.description || '',
        requirement: notes.requirement || '',
        constraints: notes.constraints,
        // A container travels as a container: pasting it keeps the ability to
        // open its own (possibly still empty) child design.
        hasChildren: nodeHasChildDesign(node),
        childDesign: Boolean(node.childDesign || node.hasChildren),
      };
    });
    const links = allEdges()
      .filter((edge) => !edge.external && wanted.has(edge.sourceObjectId) && wanted.has(edge.targetObjectId))
      .slice(0, CLIPBOARD_MAX_LINKS)
      .map((edge) => {
        const connection = edge.connection || {};
        return {
          kind: connection.kind || edge.kind || 'association',
          label: connection.label || edge.label || '',
          description: connection.description || '',
          requirement: connection.requirement || '',
          constraints: asArray(connection.constraints),
          arrow: connection.arrow || edge.arrow || 'target',
          sourceIndex: nodes.findIndex((node) => node.objectId === edge.sourceObjectId),
          targetIndex: nodes.findIndex((node) => node.objectId === edge.targetObjectId),
        };
      })
      .filter((link) => link.sourceIndex >= 0 && link.targetIndex >= 0);
    return {
      kind: CLIPBOARD_KIND,
      designId: designIdentity(),
      levelId: state.browse.levelId,
      levelName: levelName(),
      objects: records,
      links,
      copiedAt: Date.now(),
    };
  }

  function copySelection() {
    const objectIds = [...state.browse.selection.objectIds];
    if (!objectIds.length) { setStatus('Select one or more modules to copy.', 'warn'); return false; }
    const snapshot = clipboardSnapshot(objectIds);
    if (!snapshot) { setStatus('Only modules in the current level can be copied.', 'warn'); return false; }
    // Persist this webview's snapshot so the panel's own project switch (which
    // replaces panel.webview.html and creates a fresh JS page) keeps it.  The
    // payload is bounded/validated on restore and remains scoped to this panel.
    state.gesture.clipboard = boundedClipboard(snapshot) || snapshot;
    saveClipboardToState(state.gesture.clipboard);
    setStatus(`Copied ${snapshot.objects.length}${snapshot.links.length ? ` + ${snapshot.links.length} link(s)` : ''}. Ctrl+V pastes here.`);
    return true;
  }

  // A clipboard may travel to another design, but only as *data*: every id,
  // parent and endpoint is rebuilt against the currently selected owner.  The
  // source design is never written to.  Stale snapshots and an undeterminable
  // target are refused instead of guessed.
  const CLIPBOARD_TTL_MS = 30 * 60 * 1000;

  function clipboardRefusal(clipboard) {
    if (!clipboard || clipboard.kind !== CLIPBOARD_KIND || !asArray(clipboard.objects).length) {
      return 'The clipboard is empty. Select modules and press Ctrl+C first.';
    }
    if (!state.browse.levelId) return 'Open a diagram level before pasting.';
    if (clipboard.copiedAt && Date.now() - Number(clipboard.copiedAt) > CLIPBOARD_TTL_MS) {
      return 'This copy is stale (older than 30 minutes). Select the modules again and press Ctrl+C.';
    }
    const currentDesign = designIdentity();
    if (!currentDesign) {
      return 'The target design could not be determined; nothing was pasted. Reopen the architecture panel and try again.';
    }
    return '';
  }

  // Paste offsets are measured in screen space: at a fit zoom of ~38% a fixed
  // +24 model units would move the copy only ~9px and the labels would still
  // sit on top of each other.  Keep a clear on-screen gap instead and let the
  // visible-bounds clamp decide where the group lands.
  const PASTE_SCREEN_GAP = 32;

  function canvasZoom() {
    const zoom = canvas?.graph?.zoom?.();
    return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  }

  function pasteOffset(objects) {
    const zoom = canvasZoom();
    const width = Math.max(...objects.map((item) => item.width));
    const height = Math.max(...objects.map((item) => item.height));
    return {
      dx: Math.max(24, Math.round(PASTE_SCREEN_GAP / zoom), Math.round(width * 0.08)),
      dy: Math.max(24, Math.round(PASTE_SCREEN_GAP / zoom), Math.round(height * 0.08)),
    };
  }

  function pasteClipboard(options = {}) {
    if (!writable()) {
      setStatus('Take over the write lock of the target design to paste modules.', 'warn');
      return;
    }
    const clipboard = state.gesture.clipboard;
    const refusal = clipboardRefusal(clipboard);
    if (refusal) { setStatus(refusal, 'warn'); return; }
    const targetLevelId = state.browse.levelId;
    const targetDesignId = designIdentity();
    // A paste always targets the level of the *currently selected* owner: the
    // clipboard is data only, so no source design id, parent, port, route or
    // connection can travel with it.  Cross-design paste therefore writes only
    // to the target owner, and the source design is never touched.
    const crossLevel = Boolean(clipboard.levelId) && clipboard.levelId !== targetLevelId;
    const crossDesign = Boolean(clipboard.designId) && clipboard.designId !== targetDesignId;
    // The write lock belongs to the owner the panel is attached to.  If the user
    // switched designs while the gesture was in flight, the clipboard now points
    // at a design this window no longer owns.
    if (crossDesign && !targetDesignId) {
      setStatus('The target design could not be determined; nothing was pasted.', 'warn');
      return;
    }
    const taken = new Set([
      ...allNodes().map((node) => node.objectId),
      ...allEdges().map((edge) => edge.connectionId),
    ]);
    const left = Math.min(...clipboard.objects.map((item) => item.x));
    const right = Math.max(...clipboard.objects.map((item) => item.x + item.width));
    const top = Math.min(...clipboard.objects.map((item) => item.y));
    const bottom = Math.max(...clipboard.objects.map((item) => item.y + item.height));
    const step = pasteOffset(clipboard.objects);
    let dx = step.dx;
    let dy = step.dy;
    const bounds = (canvas?.rightInset || canvas?.leftInset) ? canvas.getVisibleLocalBounds?.() : null;
    if (bounds) {
      if (right + dx > bounds.right) dx = bounds.right - right;
      if (left + dx < bounds.left) dx = bounds.left - left;
      if (bottom + dy > bounds.bottom) dy = bounds.bottom - bottom;
      if (top + dy < bounds.top) dy = bounds.top - top;
      if (right - left > bounds.right - bounds.left) dx = bounds.left - left;
      if (bottom - top > bounds.bottom - bounds.top) dy = bounds.top - top;
    }
    // A right-click paste lands the group where the pointer is (keeping the
    // group's own internal layout) instead of at the offset used by Ctrl+V.
    const anchorPoint = options.clientPoint || null;
    if (anchorPoint && canvas?.graph?.clientToLocal) {
      const local = canvas.graph.clientToLocal(anchorPoint.clientX, anchorPoint.clientY);
      const targetLeft = local.x + 12;
      const targetTop = local.y + 12;
      if (Number.isFinite(targetLeft) && Number.isFinite(targetTop)) {
        dx = targetLeft - left;
        dy = targetTop - top;
        // Keep the whole group inside the visible canvas; if the anchored
        // position would leave it outside, fall back to the bounded offset.
        const box = canvas.clampLocalBox?.(targetLeft, targetTop, right - left, bottom - top);
        if (box && Number.isFinite(box.x) && Number.isFinite(box.y)) {
          dx = box.x - left;
          dy = box.y - top;
        }
      }
    }
    const newIds = clipboard.objects.map(() => uniqueId('module', taken));
    const operations = clipboard.objects.map((item, index) => ({
      op: 'createObject',
      id: newIds[index],
      parentId: targetLevelId,
      type: item.type,
      shape: item.shape,
      name: item.name,
      x: Math.round(item.x + dx),
      y: Math.round(item.y + dy),
      width: item.width,
      height: item.height,
      childDesign: Boolean(item.childDesign || item.hasChildren) || undefined,
      description: item.description || undefined,
      requirement: item.requirement || undefined,
      constraints: item.constraints.length ? item.constraints : undefined,
    }));
    for (const link of clipboard.links || []) {
      operations.push({
        op: 'createConnection',
        id: uniqueId('conn', taken),
        source: newIds[link.sourceIndex],
        target: newIds[link.targetIndex],
        kind: link.kind,
        label: link.label,
        description: link.description,
        requirement: link.requirement,
        constraints: asArray(link.constraints),
        arrow: link.arrow,
      });
    }
    post('applyUserOperations', {
      operations,
      actionLabel: crossDesign
        ? 'paste modules into another design'
        : (crossLevel ? 'paste modules into level' : 'paste modules'),
      expectedRevision: expectedRevision(),
    });
    // Ctrl+V keeps its offset stride; a pointer paste should not also shift the
    // clipboard, otherwise the next Ctrl+V would drift from the anchored spot.
    if (!anchorPoint) {
      state.gesture.clipboard = {
        ...clipboard,
        objects: clipboard.objects.map((item) => ({ ...item, x: item.x + dx, y: item.y + dy })),
      };
      // A recreated page must continue the Ctrl+V stride instead of pasting the
      // same group twice at the copied position.
      saveClipboardToState(boundedClipboard(state.gesture.clipboard));
    }
    // Never select the new ids locally before the design actually contains them:
    // a details read for a not-yet-created id would surface as a red error.  The
    // pending selection is applied once the authoritative projection arrives.
    const pastedConnectionIds = operations
      .filter((operation) => operation.op === 'createConnection')
      .map((operation) => operation.id);
    state.browse.pendingSelection = {
      levelId: targetLevelId,
      objectIds: [...newIds],
      connectionIds: pastedConnectionIds,
      action: 'paste',
    };
    const emptySubsystems = clipboard.objects.filter((item) => item.hasChildren).length;
    const notes = [];
    if (crossDesign) notes.push('into this design; the source design was not changed');
    if (crossLevel) notes.push(`from ${clipboard.levelName || 'the previous level'}`);
    // A subsystem's inner diagram is a different projection; only its outer
    // shape travels, so say so instead of implying the contents came along.
    if (emptySubsystems) notes.push(`${emptySubsystems} subsystem(s) copied without their inner diagram`);
    const summary = `Pasted ${newIds.length}${operations.length - newIds.length ? ` + ${operations.length - newIds.length} link(s)` : ''}`;
    setStatus(notes.length ? `${summary}; ${notes.join('; ')}.` : `${summary}; the new copy becomes the selection.`);
    if (crossDesign) post('pasteCrossDesignReport', { designId: targetDesignId });
  }

  function duplicateObject(node) {
    if (!node || !writable()) return;
    const targets = selectedNodeIds(node.objectId);
    if (targets.length > 1) { duplicateGroup(targets); return; }
    const detail = state.model.detail?.objectId === node.objectId ? state.model.detail.primary : null;
    const size = { width: node.width || 180, height: node.height || 70 };
    let x = node.x + 24;
    let y = node.y + 24;
    if (canvas?.rightInset || canvas?.leftInset) {
      const box = canvas.clampLocalBox(x, y, size.width, size.height);
      x = box.x;
      y = box.y;
    }
    post('createObject', {
      parentLevel: state.browse.levelId,
      shape: node.shape,
      objectType: node.type,
      name: `${node.label || 'Module'} copy`,
      x: Math.round(x),
      y: Math.round(y),
      width: size.width,
      height: size.height,
      childDesign: nodeHasChildDesign(node),
      description: detail?.description || '',
      requirement: detail?.requirement || '',
      constraints: asArray(detail?.constraints),
      expectedRevision: expectedRevision(),
    });
    setStatus(`Duplicated ${node.label || 'module'} as a new module.`);
  }

  function showCanvasContextMenu(payload) {
    const menu = $('contextMenu');
    if (!menu) return;
    closeContextMenu();
    if (!payload) return;
    suspendHoverForMenu();
    const host = $('canvasHost');
    const bounds = host.getBoundingClientRect();
    menu.innerHTML = '';
    const writableNow = writable();
    const addItem = (text, action, options = {}) => {
      const button = el('button', {
        text,
        role: 'menuitem',
        title: options.title || text,
        onclick: () => { closeContextMenu(); action(); },
      });
      button.disabled = Boolean(options.disabled);
      menu.appendChild(button);
      return button;
    };

    if (payload.kind === 'blank') {
      // Visio-style blank-canvas entry: paste the copied group at the pointer.
      const refusal = clipboardRefusal(state.gesture.clipboard);
      const point = { clientX: payload.clientX || 0, clientY: payload.clientY || 0 };
      addItem('Paste here', () => pasteClipboard({ clientPoint: point }), {
        disabled: !writableNow || refusal !== '',
        title: refusal || 'Paste the copied modules at this point, keeping their internal layout',
      });
      if (!writableNow) menu.appendChild(el('div', { className: 'menu-note', text: 'Read-only: editing actions are disabled.' }));
      if (refusal) menu.appendChild(el('div', { className: 'menu-note', text: refusal }));
    } else if (payload.kind === 'object') {
      const node = allNodes().find((item) => item.objectId === payload.objectId);
      if (!node) { closeContextMenu(); return; }
      setSelection({ objectId: node.objectId });
      addItem('Rename', () => {
        setSelection({ objectId: node.objectId });
        requestAnimationFrame(() => canvas?.startLabelEditorForObject(node.objectId));
      }, { disabled: !writableNow });
      addItem('Duplicate', () => duplicateObject(node), { disabled: !writableNow, title: 'Duplicate this module, or the whole multi-selection with its internal connections' });
      addItem('Copy', () => copySelection(), { title: 'Copy this module (or the multi-selection) to paste in this level' });
      addItem('Paste', () => pasteClipboard(), {
        disabled: !writableNow || clipboardRefusal(state.gesture.clipboard) !== '',
        title: clipboardRefusal(state.gesture.clipboard) || 'Paste the copied modules into this level',
      });
      addItem('Delete', () => deleteSelection(), { disabled: !writableNow });
      menu.appendChild(el('div', { className: 'menu-sep' }));
      // The transient hover card can be suppressed (duplicate of the open Details
      // record, or no clear spot on a small canvas).  These menu entries keep the
      // record and the Ask route reachable regardless.
      addItem('Pin details', () => {
        setSelection({ objectId: node.objectId });
        openInspectorTab('details');
      }, { title: 'Open this module in Details' });
      addItem('Ask DSH', () => {
        setSelection({ objectId: node.objectId });
        openInspectorTab('dsh');
      }, { title: 'Ask DSH about this module' });
      if (nodeHasChildDesign(node)) {
        menu.appendChild(el('div', { className: 'menu-sep' }));
        addItem('Enter child design', () => enterLevel(node.objectId), { title: 'Open this node’s child diagram' });
      }
    } else if (payload.kind === 'connection') {
      const connectionId = payload.connectionId;
      const point = { clientX: payload.clientX, clientY: payload.clientY };
      setSelection({ connectionId });
      addItem('Edit label', () => {
        setSelection({ connectionId });
        requestAnimationFrame(() => canvas?.startConnectionLabelEditor(connectionId, point));
      }, { disabled: !writableNow });
      addItem('Delete', () => deleteSelection(), { disabled: !writableNow });
      menu.appendChild(el('div', { className: 'menu-sep' }));
      addItem('Pin details', () => {
        setSelection({ connectionId });
        openInspectorTab('details');
      }, { title: 'Open this connection in Details' });
      addItem('Ask DSH', () => {
        setSelection({ connectionId });
        openInspectorTab('dsh');
      }, { title: 'Ask DSH about this connection' });
    } else {
      closeContextMenu();
      return;
    }

    if (!writableNow && payload.kind !== 'blank') {
      menu.appendChild(el('div', { className: 'menu-note', text: 'Read-only: editing actions are disabled.' }));
    }
    menu.classList.remove('hidden');
    menu.style.left = '0px';
    menu.style.top = '0px';
    const width = menu.offsetWidth || 180;
    const height = menu.offsetHeight || 40;
    const hostWidth = bounds.width || host.clientWidth || 900;
    const hostHeight = bounds.height || host.clientHeight || 600;
    const x = Math.max(4, Math.min((payload.clientX || 0) - bounds.left, hostWidth - width - 4));
    const y = Math.max(4, Math.min((payload.clientY || 0) - bounds.top, hostHeight - height - 4));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    const first = [...menu.querySelectorAll('button')].find((button) => !button.disabled);
    if (first) first.focus();
    setTimeout(() => {
      contextMenuOutside = (event) => {
        if (!menu.contains(event.target)) closeContextMenu();
      };
      document.addEventListener('mousedown', contextMenuOutside, true);
    }, 0);
  }

  // --------------------------------------------------------------------- diff

  function diffRefOptions() {
    const options = [{ value: 'confirmed', label: 'Confirmed architecture' }];
    for (const proposal of state.model.overview?.proposals || []) {
      options.push({ value: `prop:${proposal.id}`, label: `${proposal.kind === 'idea' ? 'Idea' : 'Candidate'}: ${proposal.title}` });
    }
    for (const checkpoint of state.model.checkpoints || []) {
      options.push({ value: `checkpoint:${checkpoint.checkpointId}`, label: `Checkpoint ${checkpoint.kind} · ${new Date(checkpoint.createdAt).toLocaleString()}` });
    }
    return options;
  }

  function fillDiffSelect(select, value) {
    select.innerHTML = '';
    for (const option of diffRefOptions()) {
      select.appendChild(el('option', { value: option.value, text: option.label, selected: option.value === value }));
    }
  }

  function refFromValue(value) {
    if (!value || value === 'confirmed') return { kind: 'confirmed' };
    if (value.startsWith('prop:')) return { proposalId: value.slice(5) };
    if (value.startsWith('checkpoint:')) return { checkpointId: value.slice(11) };
    return { kind: 'confirmed' };
  }

  function refLabel(value) {
    return diffRefOptions().find((option) => option.value === value)?.label || value;
  }

  function renderCompareControls() {
    const left = $('diffLeft');
    const right = $('diffRight');
    const leftValue = left.value || 'confirmed';
    const rightValue = right.value || (currentProposal() ? `prop:${currentProposal().id}` : 'confirmed');
    fillDiffSelect(left, leftValue);
    fillDiffSelect(right, rightValue);
    if (!left.dataset.wired) {
      left.dataset.wired = '1';
      right.dataset.wired = '1';
    }
  }

  function openDiff({ rightValue: explicitRight } = {}) {
    const leftValue = $('diffLeft').value || 'confirmed';
    const rightValue = explicitRight || $('diffRight').value || 'confirmed';
    if (leftValue === rightValue) {
      setStatus('Choose two different revisions to compare.', 'warn');
      return;
    }
    const left = refFromValue(leftValue);
    const right = refFromValue(rightValue);
    post('openDiff', {
      left,
      right,
      leftLabel: refLabel(leftValue),
      rightLabel: refLabel(rightValue),
      selection: state.model.projection?.selection || { levelId: state.browse.levelId },
    });
    activateTab('compare');
    setStatus(right.proposalId
      ? `Building a comparison for this candidate…`
      : 'Building semantic graph comparison…');
  }

  function renderDiff() {
    const diff = state.model.diff;
    if (!diff) return;
    const left = diff.leftProjection?.diagram || diff.leftProjection;
    const right = diff.rightProjection?.diagram || diff.rightProjection;
    showSplit('diff', left, right, null);
    const summary = diff.diff?.summary || {};
    $('diffSummary').textContent = Object.keys(summary).length
      ? Object.entries(summary).map(([kind, count]) => `${kind}: ${count}`).join(' · ')
      : 'The selected revisions are semantically identical.';
    const host = $('diffList');
    host.innerHTML = '';
    const entries = diff.diff?.entries || [];
    const semantic = entries.filter((entry) => entry.kind !== 'layout-only' && entry.kind !== 'connection-layout-only');
    const layout = entries.filter((entry) => entry.kind === 'layout-only' || entry.kind === 'connection-layout-only');
    const groups = [
      ['Semantic changes', semantic, false],
      ['Layout-only changes', layout, true],
    ];
    for (const [title, list, isLayout] of groups) {
      const section = el('div', { className: 'section' });
      section.appendChild(el('h3', { text: `${title} (${list.length})` }));
      if (!list.length) {
        section.appendChild(el('div', { className: 'muted small', text: isLayout ? 'No layout-only changes.' : 'No semantic changes.' }));
      }
      for (const entry of list.slice(0, 200)) {
        const id = entry.objectId || entry.connectionId || '';
        const fields = entry.fields ? ` · ${entry.fields.join(', ')}` : '';
        const row = el('div', {
          className: `diff-entry${isLayout ? ' layout' : ''}`,
          tabindex: '0',
          onclick: () => locateDiffEntry(entry),
          onkeydown: (event) => { if (event.key === 'Enter') locateDiffEntry(entry); },
        }, [
          el('span', { className: 'diff-kind', text: entry.kind }),
          el('span', { className: 'diff-label', text: `${id}${fields}` }),
          el('span', { className: 'muted', text: 'Locate' }),
        ]);
        section.appendChild(row);
      }
      host.appendChild(section);
    }
  }

  function locateDiffEntry(entry) {
    if (!splitLeft || !splitRight) return;
    const target = entry.objectId ? { objectId: entry.objectId } : { connectionId: entry.connectionId };
    splitLeft.locate(target);
    splitRight.locate(target);
  }

  function closeDiff() {
    state.model.diff = null;
    $('diffList').innerHTML = '';
    $('diffSummary').textContent = '';
    hideSplit();
    syncCanvas();
    setStatus('Closed comparison.');
  }

  // --------------------------------------------------------------------- DSH

  function askAI() {
    if (!writable()) {
      setStatus('AI cannot start while the design is locked.', 'error');
      return;
    }
    const prompt = $('aiPrompt').value.trim();
    if (!prompt) {
      setStatus('Describe the design task before asking DSH.', 'warn');
      $('aiPrompt').focus();
      return;
    }
    state.gesture.running = true;
    state.collab.agentLog = [{ kind: 'intent', text: `DSH task started · ${levelName()} · ${selectedLabel() || 'whole level'}` }];
    renderAgentLog();
    updateWriteButtons();
    activateTab('dsh');
    post('askAI', {
      prompt,
      context: {
        levelId: state.browse.levelId,
        levelName: levelName(),
        objectIds: state.browse.selection.objectIds,
        connectionIds: state.browse.selection.connectionIds,
        expectedRevision: expectedRevision(),
        editTarget: editTarget(),
      },
    });
  }

  // ------------------------------------------------------------------- layout

  const ALIGN_LABELS = { left: 'left', center: 'centre', right: 'right', top: 'top', middle: 'middle', bottom: 'bottom' };

  function selectedNodeBoxes() {
    const ids = new Set(state.browse.selection.objectIds);
    return allNodes()
      .filter((node) => ids.has(node.objectId) && !isBoundaryNode(node))
      .map((node) => ({ objectId: node.objectId, x: node.x, y: node.y, width: node.width, height: node.height }));
  }

  // The multi-selection toolbar lives inside the canvas, but the Details drawer
  // overlays the canvas' right slice in the compact layout.  Measuring from the
  // canvas box alone would let the toolbar slide underneath the drawer, so the
  // usable width is computed from the visible area and applied as an explicit
  // max-width: the bar then wraps (and scrolls if needed) instead of being
  // clipped or covered.
  // Below this usable width no readable inline row exists, so the toolbar
  // collapses into one always-visible "Arrange" entry with the same commands.
  const ALIGN_COLLAPSE_WIDTH = 240;
  // Declared before any render path can call closeArrangeMenu() (renderAlignBar
  // runs during boot), otherwise the binding would still be in its TDZ.
  let arrangeMenuOutside = null;

  // Build the overflow menu from the inline buttons so the command set, disabled
  // rules and labels can never drift apart between the two presentations.
  function renderArrangeMenu() {
    const menu = $('alignOverflow');
    if (!menu) return;
    const inline = $('alignBar');
    const source = inline ? [...inline.querySelectorAll('.align-inline button')] : [];
    menu.innerHTML = '';
    if (!source.length) return;
    const alignGroup = el('div', { className: 'overflow-group' });
    alignGroup.appendChild(el('span', { className: 'overflow-label', text: 'Align' }));
    const distributeGroup = el('div', { className: 'overflow-group' });
    distributeGroup.appendChild(el('span', { className: 'overflow-label', text: 'Distribute' }));
    for (const button of source) {
      const clone = el('button', {
        type: 'button',
        text: button.textContent.trim(),
        title: button.title || button.textContent.trim(),
      });
      clone.setAttribute('aria-label', button.title || `${button.textContent.trim()} selected modules`);
      if (button.dataset.align) clone.dataset.align = button.dataset.align;
      if (button.dataset.distribute) clone.dataset.distribute = button.dataset.distribute;
      clone.disabled = button.disabled;
      clone.addEventListener('click', () => {
        closeArrangeMenu();
        if (clone.dataset.distribute) distributeSelection(clone.dataset.distribute);
        else if (clone.dataset.align) alignSelection(clone.dataset.align);
      });
      (button.dataset.distribute ? distributeGroup : alignGroup).appendChild(clone);
    }
    menu.appendChild(alignGroup);
    menu.appendChild(distributeGroup);
  }

  // The menu must fit the visible canvas strip in front of the drawer, and it
  // must never overlap the drawer horizontally.
  function arrangeMenuRect() {
    const host = $('canvasHost');
    const bounds = host?.getBoundingClientRect?.() || { width: 0, height: 0, left: 0, top: 0 };
    const overlay = inspectorOverlayWidth(bounds);
    const visible = Math.round(Number(bounds.width || 0) - overlay);
    const width = Math.max(120, Math.min(visible - 20, 260));
    return { bounds, width, visible };
  }

  function openArrangeMenu() {
    const menu = $('alignOverflow');
    const button = $('alignMoreButton');
    if (!menu || !button) return;
    renderArrangeMenu();
    const { width } = arrangeMenuRect();
    menu.style.maxWidth = `${width}px`;
    menu.classList.remove('hidden');
    button.setAttribute('aria-expanded', 'true');
    const first = [...menu.querySelectorAll('button')].find((item) => !item.disabled);
    if (first) first.focus();
    setTimeout(() => {
      arrangeMenuOutside = (event) => {
        if (menu.contains(event.target) || button.contains(event.target)) return;
        closeArrangeMenu();
      };
      document.addEventListener('mousedown', arrangeMenuOutside, true);
    }, 0);
  }

  function closeArrangeMenu() {
    const menu = $('alignOverflow');
    const button = $('alignMoreButton');
    if (menu) menu.classList.add('hidden');
    if (button) button.setAttribute('aria-expanded', 'false');
    if (arrangeMenuOutside) {
      document.removeEventListener('mousedown', arrangeMenuOutside, true);
      arrangeMenuOutside = null;
    }
  }

  function toggleArrangeMenu() {
    const menu = $('alignOverflow');
    if (!menu) return;
    if (menu.classList.contains('hidden')) openArrangeMenu();
    else closeArrangeMenu();
  }

  function alignBarAvailableWidth() {
    const host = $('canvasHost');
    const bounds = host?.getBoundingClientRect?.() || { width: 0 };
    const base = Number(bounds.width) || 0;
    if (!base) return 0;
    const overlay = inspectorOverlayWidth(bounds);
    // Never shrink below the collapsed Arrange entry's own width, otherwise the
    // bar would clip the only control it still shows.
    return Math.max(96, Math.round(base - overlay - 20));
  }

  function alignBarNaturalWidth(bar) {
    const buttons = [...bar.querySelectorAll('button')];
    const measured = buttons.reduce((sum, button) => sum + (button.offsetWidth || 0), 0);
    if (measured > 0) return measured + buttons.length * 3 + 40;
    // jsdom and other non-layout hosts cannot measure text; estimate from labels.
    const estimated = buttons.reduce((sum, button) => sum + Math.max(34, button.textContent.trim().length * 5.6 + 12), 0);
    return Math.round(estimated + buttons.length * 3 + 40);
  }

  function fitAlignBar() {
    const bar = $('alignBar');
    if (!bar) return;
    const available = alignBarAvailableWidth();
    if (!available) {
      bar.style.maxWidth = '';
      bar.classList.remove('align-compact', 'align-collapsed', 'align-more-visible');
      $('alignMoreButton')?.classList.add('hidden');
      closeArrangeMenu();
      return;
    }
    bar.style.maxWidth = `${available}px`;
    const natural = alignBarNaturalWidth(bar);
    // Three stages: tighten spacing, then wrap within the visible slice, and
    // finally collapse to one always-visible Arrange entry once no readable
    // inline row is left.  No command is ever dropped in any stage.
    const collapsed = available < ALIGN_COLLAPSE_WIDTH;
    const wasCollapsed = bar.classList.contains('align-more-visible');
    bar.classList.toggle('align-compact', !collapsed && natural > available);
    bar.classList.toggle('align-collapsed', collapsed);
    bar.classList.toggle('align-more-visible', collapsed);
    $('alignMoreButton')?.classList.toggle('hidden', !collapsed);
    // Only a transition out of the collapsed state closes the menu; re-measuring
    // while it is open (for example after a panel change) must not dismiss it.
    if (!collapsed && wasCollapsed) closeArrangeMenu();
    const buttons = [...bar.querySelectorAll('.align-inline button')];
    for (const button of buttons) {
      if (!button.dataset.baseTitle) button.dataset.baseTitle = button.title || button.textContent.trim();
      // Keep the full, meaningful tooltip: it is the fallback when the visible
      // word is narrowed in a compact canvas.
      button.title = button.dataset.baseTitle;
    }
  }

  function renderAlignBar() {
    const bar = $('alignBar');
    if (!bar) return;
    const count = state.browse.selection.objectIds.length;
    const visible = count >= 2 && writable() && !state.browse.splitMode;
    const canDistribute = count >= 3 && writable() && !state.browse.splitMode;
    bar.classList.toggle('hidden', !visible);
    for (const button of bar.querySelectorAll('button')) {
      button.disabled = button.dataset.distribute ? !canDistribute : !visible;
    }
    if (!visible) closeArrangeMenu();
    if (visible) fitAlignBar();
  }

  function alignSelection(mode) {
    if (!ALIGN_LABELS[mode]) return;
    if (!writable()) { setStatus('Take over the write lock to align modules.', 'warn'); return; }
    const boxes = selectedNodeBoxes();
    if (boxes.length < 2) { setStatus('Select at least two modules to align.', 'warn'); return; }
    const left = Math.min(...boxes.map((box) => box.x));
    const right = Math.max(...boxes.map((box) => box.x + box.width));
    const top = Math.min(...boxes.map((box) => box.y));
    const bottom = Math.max(...boxes.map((box) => box.y + box.height));
    const moves = boxes.map((box) => {
      let x = box.x;
      let y = box.y;
      if (mode === 'left') x = left;
      else if (mode === 'center') x = (left + right - box.width) / 2;
      else if (mode === 'right') x = right - box.width;
      else if (mode === 'top') y = top;
      else if (mode === 'middle') y = (top + bottom - box.height) / 2;
      else if (mode === 'bottom') y = bottom - box.height;
      return { objectId: box.objectId, x: Math.round(x), y: Math.round(y), width: box.width, height: box.height };
    });
    const changed = moves.some((move, index) => move.x !== boxes[index].x || move.y !== boxes[index].y);
    if (!changed) { setStatus(`Selection is already aligned ${ALIGN_LABELS[mode]}.`); return; }

    // Keep the aligned group inside the visible canvas when a side drawer
    // is open, without breaking the alignment between members.
    const bounds = (canvas?.rightInset || canvas?.leftInset) ? canvas.getVisibleLocalBounds?.() : null;
    if (bounds) {
      const minX = Math.min(...moves.map((move) => move.x));
      const maxX = Math.max(...moves.map((move) => move.x + move.width));
      const minY = Math.min(...moves.map((move) => move.y));
      const maxY = Math.max(...moves.map((move) => move.y + move.height));
      let dx = 0;
      let dy = 0;
      if (maxX > bounds.right) dx = bounds.right - maxX;
      if (minX + dx < bounds.left) dx += bounds.left - (minX + dx);
      if (maxY > bounds.bottom) dy = bounds.bottom - maxY;
      if (minY + dy < bounds.top) dy += bounds.top - (minY + dy);
      if (dx || dy) {
        for (const move of moves) {
          move.x = Math.round(move.x + dx);
          move.y = Math.round(move.y + dy);
        }
      }
    }

    post('applyUserOperations', {
      operations: moves.map((move) => ({ op: 'moveObject', id: move.objectId, x: move.x, y: move.y, width: move.width, height: move.height })),
      actionLabel: `align ${ALIGN_LABELS[mode]}`,
      expectedRevision: expectedRevision(),
    });
    setStatus(`Aligned ${moves.length} modules ${ALIGN_LABELS[mode]}.`);
  }

  function distributeSelection(axis) {
    if (axis !== 'horizontal' && axis !== 'vertical') return;
    if (!writable()) { setStatus('Take over the write lock to distribute modules.', 'warn'); return; }
    const boxes = selectedNodeBoxes();
    if (boxes.length < 3) { setStatus('Select at least three modules to distribute.', 'warn'); return; }
    const horizontal = axis === 'horizontal';
    // Keep the current visual order; ties fall back to the other axis then ID.
    const sorted = boxes.slice().sort((a, b) => {
      const primary = horizontal ? a.x - b.x : a.y - b.y;
      if (primary) return primary;
      const secondary = horizontal ? a.y - b.y : a.x - b.x;
      if (secondary) return secondary;
      return String(a.objectId).localeCompare(String(b.objectId));
    });
    const moves = sorted.map((box) => ({ ...box }));
    if (horizontal) {
      const first = sorted[0];
      const last = sorted[sorted.length - 1];
      const span = (last.x + last.width) - first.x;
      const total = sorted.reduce((sum, box) => sum + box.width, 0);
      const gap = (span - total) / (sorted.length - 1);
      if (gap >= 0) {
        let cursor = first.x;
        for (const move of moves) {
          move.x = Math.round(cursor);
          cursor += move.width + gap;
        }
      } else {
        const firstCentre = first.x + first.width / 2;
        const lastCentre = last.x + last.width / 2;
        const step = (lastCentre - firstCentre) / (sorted.length - 1);
        moves.forEach((move, index) => { move.x = Math.round(firstCentre + index * step - move.width / 2); });
      }
      moves[0].x = first.x;
      moves[moves.length - 1].x = last.x;
    } else {
      const first = sorted[0];
      const last = sorted[sorted.length - 1];
      const span = (last.y + last.height) - first.y;
      const total = sorted.reduce((sum, box) => sum + box.height, 0);
      const gap = (span - total) / (sorted.length - 1);
      if (gap >= 0) {
        let cursor = first.y;
        for (const move of moves) {
          move.y = Math.round(cursor);
          cursor += move.height + gap;
        }
      } else {
        const firstCentre = first.y + first.height / 2;
        const lastCentre = last.y + last.height / 2;
        const step = (lastCentre - firstCentre) / (sorted.length - 1);
        moves.forEach((move, index) => { move.y = Math.round(firstCentre + index * step - move.height / 2); });
      }
      moves[0].y = first.y;
      moves[moves.length - 1].y = last.y;
    }
    const changed = moves.some((move, index) => move.x !== sorted[index].x || move.y !== sorted[index].y);
    if (!changed) { setStatus(`Selection is already distributed ${axis}ly.`); return; }

    const bounds = (canvas?.rightInset || canvas?.leftInset) ? canvas.getVisibleLocalBounds?.() : null;
    if (bounds) {
      const minX = Math.min(...moves.map((move) => move.x));
      const maxX = Math.max(...moves.map((move) => move.x + move.width));
      const minY = Math.min(...moves.map((move) => move.y));
      const maxY = Math.max(...moves.map((move) => move.y + move.height));
      let dx = 0;
      let dy = 0;
      if (maxX > bounds.right) dx = bounds.right - maxX;
      if (minX + dx < bounds.left) dx += bounds.left - (minX + dx);
      if (maxY > bounds.bottom) dy = bounds.bottom - maxY;
      if (minY + dy < bounds.top) dy += bounds.top - (minY + dy);
      if (dx || dy) {
        for (const move of moves) {
          move.x = Math.round(move.x + dx);
          move.y = Math.round(move.y + dy);
        }
      }
    }

    post('applyUserOperations', {
      operations: moves.map((move) => ({ op: 'moveObject', id: move.objectId, x: move.x, y: move.y, width: move.width, height: move.height })),
      actionLabel: `distribute ${axis}ly`,
      expectedRevision: expectedRevision(),
    });
    setStatus(`Distributed ${moves.length} modules ${axis}ly with equal gaps.`);
  }

  function deleteSelection() {
    const sel = state.browse.selection;
    if (!writable()) {
      setStatus('Take over the write lock to delete the selection.', 'warn');
      return;
    }
    // Ignore ids already submitted so a double click / held key cannot send a
    // second delete for the same object and produce an "does not exist" error.
    const objectIds = sel.objectIds.filter((id) => !state.gesture.deleteInFlight.has(id));
    const connectionIds = sel.connectionIds.filter((id) => !state.gesture.deleteInFlight.has(id));
    if (!objectIds.length && !connectionIds.length) {
      if (!(sel.objectIds.length || sel.connectionIds.length)) {
        setStatus('Nothing selected to delete. Select a module or connection first.', 'warn');
      }
      return;
    }
    const operations = [];
    for (const connectionId of connectionIds) operations.push({ op: 'deleteConnection', id: connectionId });
    for (const objectId of objectIds) operations.push({ op: 'deleteObject', id: objectId });
    for (const id of [...objectIds, ...connectionIds]) state.gesture.deleteInFlight.add(id);
    // A failed host transaction may never publish a projection; release the
    // duplicate guard eventually so the user can retry.
    setTimeout(() => {
      for (const id of [...objectIds, ...connectionIds]) state.gesture.deleteInFlight.delete(id);
      refreshDeleteButton();
    }, 5000);
    refreshDeleteButton();
    setStatus(`Deleting ${operations.length} selected item${operations.length === 1 ? '' : 's'}…`);
    post('applyUserOperations', {
      operations,
      actionLabel: operations.length === 1 ? 'delete object' : 'delete selection',
      expectedRevision: expectedRevision(),
    });
  }

  function refreshDeleteButton() {
    const button = $('deleteButton');
    if (!button) return;
    const sel = state.browse.selection;
    const ids = [...sel.objectIds, ...sel.connectionIds];
    const hasSelection = ids.length > 0;
    const pending = hasSelection && ids.every((id) => state.gesture.deleteInFlight.has(id));
    button.disabled = !writable() || !hasSelection || pending;
    button.title = !hasSelection
      ? 'Nothing selected to delete'
      : pending
        ? 'Delete in progress…'
        : 'Delete selection (Delete)';
    button.setAttribute('aria-disabled', button.disabled ? 'true' : 'false');
  }

  function autoLayout() {
    if (!writable() || state.ui.layoutInFlight) return;
    state.ui.layoutInFlight = true;
    updateWriteButtons();
    post('layoutLevel', {
      levelId: state.browse.levelId,
      expectedRevision: expectedRevision(),
      target: editTarget(),
    });
    setStatus('Auto layout is running in the background (50-second limit); relations are unchanged.');
  }

  function fitCanvas() {
    if (!canvas) return null;
    hideFitNotice();
    // At phone width Details is a full-canvas view. Fit is an explicit request
    // to inspect the drawing, so dismiss that temporary presentation without
    // changing the saved panel preference. The Library keeps its measured
    // exposed strip and remains available while arranging shapes.
    if (narrowExclusiveInspector()) {
      state.browse.narrowPanel = 'none';
      applyPanelVisibility();
    }
    syncInspectorWidthAndInsets();
    let result = canvas.fitContent();
    if (!result || result.readable || result.empty) return result;
    const notice = $('fitNotice');
    const text = $('fitNoticeText');
    const action = $('fitNoticeAction');
    if (!notice || !text || !action) return result;
    const selectionId = state.browse.selection.objectId;
    const canFocusSelection = Boolean(selectionId && canvas.hasObject?.(selectionId));
    const formatNoticeText = (scale) => `Fit All shows the full level at ${Math.round(scale * 100)}%; labels may be hard to read.`;
    text.textContent = formatNoticeText(result.scale);
    action.textContent = canFocusSelection ? 'Zoom to selection' : 'Zoom to level center';
    action.dataset.target = canFocusSelection ? 'selection' : 'center';
    notice.classList.remove('hidden');
    // Un-hiding #fitNotice shrinks #canvasHost vertically in the flex column;
    // re-sync size and re-fit against the post-banner #canvasHost height so
    // bottom nodes and labels stay cleanly above #fitNotice with full padding.
    syncInspectorWidthAndInsets();
    const refit = canvas.fitContent();
    if (refit && !refit.empty) {
      result = refit;
      const updatedText = formatNoticeText(result.scale);
      if (text.textContent !== updatedText) {
        text.textContent = updatedText;
        syncInspectorWidthAndInsets();
        const settled = canvas.fitContent();
        if (settled && !settled.empty) result = settled;
      }
    }
    return result;
  }

  function hideFitNotice() {
    const notice = $('fitNotice');
    if (!notice || notice.classList.contains('hidden')) return;
    notice.classList.add('hidden');
    canvas?.syncSize?.();
  }

  function actOnFitNotice() {
    if (!canvas) return;
    let result = null;
    if ($('fitNoticeAction')?.dataset.target === 'selection') {
      result = canvas.focusObject(state.browse.selection.objectId);
    }
    // If selection disappeared while the notice was visible, the diagram
    // centre remains a safe and useful readable-scale fallback.
    if (!result) result = canvas.zoomReadable();
    if (!result) return;
    hideFitNotice();
    const destination = result.objectId ? 'selected object' : 'level center';
    setStatus(`Zoomed to ${destination} at ${Math.round(result.scale * 100)}%; pan to inspect the rest of the level.`);
  }

  // -------------------------------------------------------------------- inputs

  function wireToolbar() {
    $('selectTool').addEventListener('click', () => setConnectMode(false));
    $('connectTool').addEventListener('click', () => setConnectMode(!state.gesture.connectMode));
    $('undoButton').addEventListener('click', () => post('undo'));
    $('redoButton').addEventListener('click', () => post('redo'));
    $('deleteButton').addEventListener('click', deleteSelection);
    $('layoutButton').addEventListener('click', autoLayout);
    for (const button of document.querySelectorAll('#alignBar button, #alignOverflow button')) {
      button.addEventListener('click', () => {
        if (button.dataset.distribute) distributeSelection(button.dataset.distribute);
        else if (button.dataset.align) alignSelection(button.dataset.align);
      });
    }
    $('alignMoreButton').addEventListener('click', (event) => {
      event.stopPropagation();
      toggleArrangeMenu();
    });
    $('fitButton').addEventListener('click', fitCanvas);
    $('fitNoticeAction').addEventListener('click', actOnFitNotice);
    $('fitNoticeClose').addEventListener('click', hideFitNotice);
    $('layoutWarningClose')?.addEventListener('click', () => $('layoutWarningNotice')?.classList.add('hidden'));
    $('closeInspector').addEventListener('click', () => setPanel('right', false));
    $('zoomIn').addEventListener('click', () => { hideFitNotice(); if (canvas) canvas.zoomBy(1.2); });
    $('zoomOut').addEventListener('click', () => { hideFitNotice(); if (canvas) canvas.zoomBy(1 / 1.2); });
    $('zoomReset').addEventListener('click', () => { hideFitNotice(); if (canvas) canvas.zoomReset(); });
    $('loadMoreLevel').addEventListener('click', requestMoreProjection);
    $('retryLevelPage').addEventListener('click', requestMoreProjection);

    $('toggleLibrary').addEventListener('click', () => setPanel('left', !presentedPanels().left));
    $('toggleInspector').addEventListener('click', () => setPanel('right', !presentedPanels().right));
    $('openLibrary').addEventListener('click', () => setPanel('left', true));
    $('openInspector').addEventListener('click', () => setPanel('right', true));

    $('newIdeaButton').addEventListener('click', () => post('newProposal', { kind: 'idea' }));
    $('newDiscussionButton').addEventListener('click', () => post('newProposal', { kind: 'discussion' }));
    $('confirmButton').addEventListener('click', () => {
      const proposal = currentProposal();
      if (proposal) post('confirmProposal', { proposalId: proposal.id });
    });
    $('confirmRecordsButton').addEventListener('click', confirmCheckedRecords);
    $('candidateSelectAll').addEventListener('change', (event) => {
      const checked = Boolean(event.target.checked);
      for (const input of document.querySelectorAll('#candidateRecords input[type="checkbox"]')) {
        if (!input.disabled) input.checked = checked;
      }
      updateCandidateRecordCounts();
    });
    $('rejectButton').addEventListener('click', () => {
      const proposal = currentProposal();
      if (proposal) post('rejectProposal', { proposalId: proposal.id });
    });
    $('candidateDiffButton').addEventListener('click', () => {
      const proposal = currentProposal();
      if (!proposal) return;
      $('diffLeft').value = 'confirmed';
      renderCompareControls();
      // Compare exactly this proposal: the message carries its id, so a later
      // candidate switch cannot mistake this list for its own.
      $('diffRight').value = `prop:${proposal.id}`;
      openDiff({ rightValue: `prop:${proposal.id}` });
    });
    $('askAi').addEventListener('click', askAI);
    $('cancelAiButton').addEventListener('click', () => post('takeover', { reason: 'user takeover from DSH tab' }));
    $('compareButton').addEventListener('click', openDiff);
    $('closeDiffButton').addEventListener('click', closeDiff);
    $('closeSplitButton').addEventListener('click', () => {
      if (state.browse.splitMode === 'diff') { closeDiff(); return; }
      const selection = { ...(state.model.projection?.selection || {}), mode: 'single' };
      post('setSelection', { selection });
      hideSplit();
    });
    $('diffCheckpointButton').addEventListener('click', () => {
      const checkpointId = $('checkpointSelect').value;
      if (!checkpointId) { setStatus('Select a checkpoint first.', 'warn'); return; }
      post('diffCheckpoint', { checkpointId, selection: state.model.projection?.selection || { levelId: state.browse.levelId } });
      activateTab('compare');
    });
    $('restoreCheckpointButton').addEventListener('click', () => {
      const checkpointId = $('checkpointSelect').value;
      if (!checkpointId) { setStatus('Select a checkpoint first.', 'warn'); return; }
      post('restoreCheckpoint', { checkpointId });
    });
    $('refreshImpactButton').addEventListener('click', () => post('getImpact'));
    $('refreshComplianceButton').addEventListener('click', () => post('listComplianceChecks'));
    $('inspectExternalButton').addEventListener('click', () => post('inspectExternalChange'));
    $('recordComplianceButton').addEventListener('click', recordComplianceCheck);
    $('checkResult').addEventListener('change', updateComplianceForm);
    $('recoverOldButton').addEventListener('click', () => recoverExternal('old'));
    $('loadNewButton').addEventListener('click', () => recoverExternal('new'));

    for (const tab of document.querySelectorAll('.tab')) {
      tab.addEventListener('click', () => activateTab(tab.dataset.tab));
    }

    wireShapeLibrary();
    wireKeyboard();
    wireDropTarget();
    document.addEventListener('contextmenu', (event) => {
      if ($('canvasHost')?.contains(event.target)) event.preventDefault();
    });
  }

  function setConnectMode(enabled) {
    if (enabled && !writable()) {
      setStatus('Take over the write lock to draw connections.', 'warn');
      return;
    }
    closeContextMenu();
    $('edgeChooser').classList.add('hidden');
    state.gesture.connectMode = Boolean(enabled);
    state.gesture.connectSource = null;
    $('connectTool').classList.toggle('active', state.gesture.connectMode);
    $('connectTool').setAttribute('aria-pressed', state.gesture.connectMode ? 'true' : 'false');
    $('selectTool').classList.toggle('active', !state.gesture.connectMode);
    $('selectTool').setAttribute('aria-pressed', !state.gesture.connectMode ? 'true' : 'false');
    if (canvas) canvas.setConnectMode(state.gesture.connectMode);
    canvas?.setConnectSource(null);
    updateModeBadge();
    if (state.gesture.connectMode) {
      showConnectHint(connectModeHint());
      setStatus(CONNECT_GESTURE_HINT);
    } else {
      hideConnectHint();
      setStatus('Select mode.');
    }
  }

  // Panel defaults are width-aware so the drawing area is usable on first open
  // in a normal VS Code editor group. An explicit toggle wins from then on.
  function panelDefaultsForWidth(width) {
    if (width >= WIDE_LAYOUT_MIN) return { left: true, right: true };
    if (width <= NARROW_LAYOUT_MAX) return { left: false, right: false };
    return { left: true, right: false };
  }

  // At cramped webviews both side panes are overlays on the same canvas.
  // Preserve saved panel preferences, but present at most one overlay at a time.
  // An explicit narrow-width choice temporarily controls presentation; widening
  // the editor clears that override and restores the saved wide layout.
  function presentedPanels(width = window.innerWidth) {
    const panels = state.browse.panels;
    if (width > NARROW_LAYOUT_MAX) return { left: panels.left, right: panels.right };
    if (state.browse.narrowPanel === 'none') return { left: false, right: false };
    if (state.browse.narrowPanel === 'left') return { left: Boolean(panels.left), right: false };
    if (state.browse.narrowPanel === 'right') return { left: false, right: Boolean(panels.right) };
    // Narrowing never shows two drawers over the canvas. Details wins because
    // it carries the current selection; the Library keeps its reopen control and
    // its saved preference for the next wide layout.
    if (panels.right) return { left: false, right: true };
    if (panels.left) return { left: true, right: false };
    return { left: false, right: false };
  }

  function savedLayout() {
    try {
      const saved = vscode.getState?.();
      return saved && saved.layout ? saved.layout : null;
    } catch {
      return null;
    }
  }

  function saveLayout() {
    try {
      const previous = vscode.getState?.() || {};
      vscode.setState?.({
        ...previous,
        layout: { panels: { ...state.browse.panels }, userSet: Boolean(state.browse.panelsUserSet) },
      });
    } catch {
      // Webview state is an optimization; layout still works without it.
    }
  }

  function setPanel(side, open, { user = true } = {}) {
    if (side !== 'left' && side !== 'right') return;
    hideFitNotice();
    state.browse.panels[side] = Boolean(open);
    // At phone widths the two overlays share the drawing area. Keep the other
    // saved preference intact while making the explicit choice visible.
    if (window.innerWidth <= NARROW_LAYOUT_MAX && user) {
      state.browse.narrowPanel = open ? side : 'none';
    } else if (window.innerWidth > NARROW_LAYOUT_MAX) {
      state.browse.narrowPanel = null;
    }
    if (user) state.browse.panelsUserSet = true;
    applyPanelVisibility();
    if (user) {
      const name = side === 'left' ? 'Shape library and structure' : 'Details';
      setStatus(open ? `${name} shown.` : `${name} collapsed; press ${side === 'left' ? '[' : ']'} to restore.`);
    }
  }

  // The drawer width is a measured pixel value shared by the drawer itself and
  // every offset consumer (zoom controls, toolbar, overflow menu).  Deriving it
  // from the real canvas width keeps a usable visible strip in front of it,
  // instead of a percentage that can swallow the whole ~340px webview.
  function appliedInspectorWidth() {
    const main = $('mainGrid');
    const mainBounds = main?.getBoundingClientRect?.() || {};
    const total = Number(mainBounds.width) || Number(window.innerWidth) || 0;
    if (!total) return 0;
    const left = $('libraryPane')?.getBoundingClientRect?.() || {};
    const host = $('canvasHost')?.getBoundingClientRect?.() || {};
    const canvasWidth = Number(host.width) > 0
      ? Number(host.width)
      : Math.max(0, total - (Number(left.width) || 0));
    const desired = Math.max(150, Math.min(340, total - ALIGN_VISIBLE_STRIP));
    // The Details overlay is positioned over the canvas column, not over the
    // whole grid. Cap its *actual CSS width* using the drawing column so the
    // measured inset and the pixels it covers cannot diverge at 621px.
    return Math.min(desired, Math.max(0, canvasWidth - ALIGN_VISIBLE_STRIP));
  }

  function syncInspectorWidthAndInsets() {
    const width = window.innerWidth;
    state.browse.compact = width < WIDE_LAYOUT_MIN;
    const visiblePanels = presentedPanels(width);
    const main = $('mainGrid');
    if (main) {
      if (state.browse.compact && visiblePanels.right && !narrowExclusiveInspector(width)) {
        const applied = appliedInspectorWidth();
        if (applied > 0) main.style.setProperty('--inspector-width', `${applied}px`);
        else main.style.removeProperty('--inspector-width');
      } else {
        main.style.removeProperty('--inspector-width');
      }
    }
    if (!canvas) return { exclusiveInspector: narrowExclusiveInspector(width), visiblePanels, width };
    const bounds = $('canvasHost').getBoundingClientRect();
    const libraryBounds = $('libraryPane')?.getBoundingClientRect?.();
    const leftInset = width <= NARROW_LAYOUT_MAX && visiblePanels.left
      ? Math.max(0, Number(libraryBounds?.width) || 0)
      : 0;
    const exclusiveInspector = narrowExclusiveInspector(width);
    canvas.setLeftInset(leftInset);
    canvas.setRightInset(exclusiveInspector ? 0 : inspectorOverlayWidth(bounds));
    canvas.syncSize?.();
    return { exclusiveInspector, visiblePanels, width };
  }

  function syncCanvasVisibleInsets(prevArea = null, prevContent = null) {
    if (!canvas) return;
    const beforeArea = prevArea || canvas._visibleArea?.();
    const beforeContent = prevContent || canvas.getContentScreenBounds?.();
    const wasContained = Boolean(
      beforeArea && beforeContent &&
      beforeContent.left >= beforeArea.leftInset - 2 &&
      beforeContent.right <= beforeArea.leftInset + beforeArea.visibleWidth + 2 &&
      beforeContent.top >= -2 &&
      beforeContent.bottom <= beforeArea.height + 2,
    );
    const { exclusiveInspector } = syncInspectorWidthAndInsets();
    // At phone width Details is a full-canvas view, not a partial drawer. It
    // must not pan the hidden drawing into a 40px sliver; closing it restores
    // the exact viewport the user left.
    if (exclusiveInspector) return;
    const nextArea = canvas._visibleArea?.();
    const nextContent = canvas.getContentScreenBounds?.();
    const narrowed = Boolean(beforeArea && nextArea && nextArea.visibleWidth < beforeArea.visibleWidth - 0.5);
    if (!nextArea?.inset && !narrowed) return;
    // Keep the same zoom when the diagram still fits inside the exposed strip;
    // when opening a drawer or sibling pane shrinks the exposed strip below a
    // diagram that was previously fully contained on screen, re-fit so neither
    // the left Library border nor the right Details pane clips any node or label.
    if (nextArea && nextContent && nextContent.width > Math.max(0, nextArea.visibleWidth - 16)) {
      if (wasContained) {
        const refit = canvas.fitContent();
        const notice = $('fitNotice');
        const text = $('fitNoticeText');
        if (refit && !refit.empty && notice && text && !notice.classList.contains('hidden')) {
          if (refit.readable) hideFitNotice();
          else text.textContent = `Fit All shows the full level at ${Math.round(refit.scale * 100)}%; labels may be hard to read.`;
        }
      }
      return;
    }
    canvas.revealContentInVisibleArea();
  }

  let panelSyncTimer = null;
  function applyPanelVisibility() {
    const prevArea = canvas?._visibleArea?.() || null;
    const prevContent = canvas?.getContentScreenBounds?.() || null;
    const width = window.innerWidth;
    state.browse.compact = width < WIDE_LAYOUT_MIN;
    if (width > NARROW_LAYOUT_MAX) state.browse.narrowPanel = null;
    const visiblePanels = presentedPanels(width);
    const main = $('mainGrid');
    main.classList.toggle('compact-inspector', state.browse.compact);
    main.classList.toggle('hide-left', !visiblePanels.left);
    main.classList.toggle('hide-right', !visiblePanels.right);
    main.classList.toggle('narrow-library-open', width <= NARROW_LAYOUT_MAX && visiblePanels.left);
    $('toggleLibrary').classList.toggle('active', visiblePanels.left);
    $('toggleLibrary').setAttribute('aria-expanded', visiblePanels.left ? 'true' : 'false');
    $('toggleInspector').classList.toggle('active', visiblePanels.right);
    $('toggleInspector').setAttribute('aria-expanded', visiblePanels.right ? 'true' : 'false');
    const openLibrary = $('openLibrary');
    const openInspector = $('openInspector');
    if (openLibrary) openLibrary.classList.toggle('hidden', visiblePanels.left);
    if (openInspector) openInspector.classList.toggle('hidden', visiblePanels.right);
    syncCanvasVisibleInsets(prevArea, prevContent);
    if ((visiblePanels.right || (width <= NARROW_LAYOUT_MAX && visiblePanels.left)) && state.browse.selection.objectId) {
      requestAnimationFrame(() => canvas?.ensureObjectVisible(state.browse.selection.objectId));
    }
    renderSelectionStatus();
    saveLayout();
    // The drawer changes the visible canvas width, so the multi-selection toolbar
    // must be re-measured against it after any panel/layout change.
    fitAlignBar();
    clearTimeout(panelSyncTimer);
    panelSyncTimer = setTimeout(() => {
      syncInspectorWidthAndInsets();
      if (canvas) canvas.sync(state.model.projection?.diagram || { nodes: [], edges: [] }, {
        levelId: state.browse.levelId, selection: state.browse.selection, forceViewport: false,
      });
      if (splitLeft) splitLeft.syncSize?.();
      if (splitRight) splitRight.syncSize?.();
      fitAlignBar();
      // A short canvas keeps the details form usable: the tab panel scrolls
      // instead of clipping the fields the user needs to edit.
      const tab = document.querySelector('.tab-panel.active');
      if (tab) tab.style.overflowY = 'auto';
    }, 80);
  }

  function applyInitialLayout() {
    const saved = savedLayout();
    if (saved && saved.panels && typeof saved.panels.left === 'boolean' && typeof saved.panels.right === 'boolean') {
      state.browse.panels = { left: saved.panels.left, right: saved.panels.right };
      state.browse.panelsUserSet = Boolean(saved.userSet);
    }
    if (!state.browse.panelsUserSet) state.browse.panels = panelDefaultsForWidth(window.innerWidth);
  }

  let layoutResizeTimer = null;
  function wireLayoutResize() {
    window.addEventListener('resize', () => {
      clearTimeout(layoutResizeTimer);
      layoutResizeTimer = setTimeout(() => {
        hideFitNotice();
        if (!state.browse.panelsUserSet) state.browse.panels = panelDefaultsForWidth(window.innerWidth);
        applyPanelVisibility();
      }, 120);
    });
  }

  function activateTab(name) {
    state.browse.tab = name;
    for (const tab of document.querySelectorAll('.tab')) tab.classList.toggle('active', tab.dataset.tab === name);
    for (const panel of document.querySelectorAll('.tab-panel')) panel.classList.toggle('active', panel.id === `tab-${name}`);
    if (name === 'compare') renderCompareControls();
    if (name === 'dsh') renderDshContext();
    if (name === 'review') {
      post('getImpact');
      post('listComplianceChecks');
      post('inspectExternalChange');
      syncComplianceModule();
    }
    setTimeout(() => {
      if (canvas) canvas.syncSize?.();
      if (splitLeft) splitLeft.syncSize?.();
      if (splitRight) splitRight.syncSize?.();
    }, 50);
  }

  function openInspectorTab(name) {
    setPanel('right', true);
    activateTab(name);
  }

  function renderLayoutWarnings(levelId, warnings) {
    const notice = $('layoutWarningNotice'), list = $('layoutWarningItems'), summary = $('layoutWarningSummary');
    if (!notice || !list || !summary) return;
    list.replaceChildren();
    const items = asArray(warnings).filter((item) => item && typeof item.id === 'string');
    notice.classList.toggle('hidden', !items.length || levelId !== state.browse.levelId);
    if (!items.length || levelId !== state.browse.levelId) return;
    summary.textContent = `${items.length} connection(s) need route review`;
    for (const item of items) {
      const edge = allEdges().find((entry) => entry.connectionId === item.id);
      const title = item.message || item.status || 'Route requires review';
      const button = el('button', { className: 'subtle', type: 'button', title,
        text: `${edge?.label || item.id} · ${item.status || 'review'}` });
      button.addEventListener('click', () => { setSelection({ connectionId: item.id }); openInspectorTab('details'); });
      list.appendChild(button);
    }
  }

  function wireShapeLibrary() {
    const library = $('shapeLibrary');
    const host = $('canvasHost');
    const pointFromEvent = (event) => {
      const x = Number(event?.clientX);
      const y = Number(event?.clientY);
      return Number.isFinite(x) && Number.isFinite(y) && (x !== 0 || y !== 0) ? { x, y } : null;
    };
    const isInsideHost = (point) => {
      if (!point) return false;
      const rect = host.getBoundingClientRect();
      return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
    };
    const addShapeAtDrop = (shape, point) => {
      if (!shape || !point || !writable() || !canvas) return false;
      // Keep the whole new shape inside the part of the canvas not covered by
      // the compact Details drawer, not merely inside the host bounds.
      const placement = clampedPlacement(shape, point);
      createShape(shape, placement.centerX, placement.centerY);
      state.gesture.suppressShapeClickUntil = Date.now() + 500;
      return true;
    };
    for (const item of library.querySelectorAll('.shape-item')) {
      item.addEventListener('dragstart', (event) => {
        if (!writable()) { event.preventDefault(); return; }
        event.dataTransfer.setData('application/x-airtl-shape', item.dataset.shape);
        event.dataTransfer.effectAllowed = 'copy';
        state.gesture.dropPreview = item.dataset.shape;
        state.gesture.dropPoint = null;
        state.gesture.dropHandled = false;
      });
      item.addEventListener('drag', (event) => {
        const point = pointFromEvent(event);
        if (point) {
          state.gesture.dropPoint = point;
          // HTML5 drag events are the only reliable pointer stream in a
          // webview; drive the placement preview from them.
          if (state.gesture.dropPreview) showShapeDropGhost(state.gesture.dropPreview, point);
        }
      });
      item.addEventListener('dragend', (event) => {
        const shape = state.gesture.dropPreview;
        const point = pointFromEvent(event) || state.gesture.dropPoint;
        if (!state.gesture.dropHandled && isInsideHost(point)) addShapeAtDrop(shape, point);
        state.gesture.dropPreview = null;
        state.gesture.dropPoint = null;
        state.gesture.dropHandled = false;
        hideShapeDropGhost();
        $('canvasHost').classList.remove('drop-target');
      });
      item.addEventListener('click', () => {
        if (!writable()) return;
        if (Date.now() < state.gesture.suppressShapeClickUntil) return;
        createShapeAtCenter(item.dataset.shape, item.dataset.type);
      });
    }
  }

  const SHAPE_LABELS = { rectangle: 'Rectangle', ellipse: 'Ellipse', text: 'Text', subsystem: 'Subsystem' };
  const REVIEW_STATE_LABELS = {
    draft: 'Draft',
    'in-progress': 'AI editing',
    'pending-confirmation': 'Pending confirmation',
    'partially-accepted': 'Partially confirmed',
    accepted: 'Confirmed',
    rejected: 'Rejected',
  };

  function reviewStateLabel(value) {
    return REVIEW_STATE_LABELS[value] || value || 'unknown';
  }

  function clampedPlacement(shape, point) {
    const size = defaultSize(shape);
    if (!canvas || !point) return { left: 0, top: 0, width: size.width, height: size.height, centerX: 0, centerY: 0, clientX: point?.x || 0, clientY: point?.y || 0 };
    const local = canvas.graph.clientToLocal(point.x, point.y);
    const box = canvas.clampLocalBox(local.x - size.width / 2, local.y - size.height / 2, size.width, size.height);
    const centerX = box.x + size.width / 2;
    const centerY = box.y + size.height / 2;
    const client = canvas.graph.localToClient(centerX, centerY);
    return { left: box.x, top: box.y, width: size.width, height: size.height, centerX, centerY, clientX: client.x, clientY: client.y };
  }

  function hideShapeDropGhost() {
    const ghost = $('shapeDropGhost');
    if (ghost) ghost.classList.add('hidden');
  }

  // Show the real footprint and placement point before the user releases the
  // shape, so "where will this land" is answered by the canvas itself.
  function showShapeDropGhost(shape, point) {
    const ghost = $('shapeDropGhost');
    if (!ghost || !shape || !point || !canvas || !canvas.graph) return;
    const rect = $('canvasHost').getBoundingClientRect();
    if (point.x < rect.left || point.x > rect.right || point.y < rect.top || point.y > rect.bottom) {
      hideShapeDropGhost();
      return;
    }
    const size = defaultSize(shape);
    const placement = clampedPlacement(shape, point);
    const zoom = canvas.graph.zoom ? canvas.graph.zoom() : 1;
    const width = Math.max(26, size.width * zoom);
    const height = Math.max(18, size.height * zoom);
    ghost.className = `shape-drop-ghost ${shape}`;
    ghost.textContent = SHAPE_LABELS[shape] || shape;
    ghost.style.width = `${width}px`;
    ghost.style.height = `${height}px`;
    ghost.style.left = `${placement.clientX - rect.left - width / 2}px`;
    ghost.style.top = `${placement.clientY - rect.top - height / 2}px`;
  }

  function wireDropTarget() {
    const host = $('canvasHost');
    host.addEventListener('dragover', (event) => {
      if (!writable()) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      host.classList.add('drop-target');
      if (state.gesture.dropPreview) {
        showShapeDropGhost(state.gesture.dropPreview, { x: event.clientX, y: event.clientY });
      }
    });
    host.addEventListener('dragleave', (event) => {
      if (!host.contains(event.relatedTarget)) {
        host.classList.remove('drop-target');
        hideShapeDropGhost();
      }
    });
    host.addEventListener('drop', (event) => {
      event.preventDefault();
      host.classList.remove('drop-target');
      hideShapeDropGhost();
      if (!writable() || !canvas) return;
      const shape = event.dataTransfer.getData('application/x-airtl-shape') || state.gesture.dropPreview;
      if (!shape) return;
      const placement = clampedPlacement(shape, { x: event.clientX, y: event.clientY });
      createShape(shape, placement.centerX, placement.centerY);
      state.gesture.dropHandled = true;
      state.gesture.suppressShapeClickUntil = Date.now() + 500;
      state.gesture.dropPoint = { x: placement.clientX, y: placement.clientY };
    });
  }

  function defaultSize(shape) {
    if (shape === 'text') return { width: 170, height: 44 };
    if (shape === 'subsystem') return { width: 210, height: 84 };
    if (shape === 'ellipse') return { width: 170, height: 70 };
    return { width: 180, height: 70 };
  }

  function createShape(shape, localX, localY) {
    const size = defaultSize(shape);
    post('createObject', {
      parentLevel: state.browse.levelId,
      shape,
      objectType: shape === 'subsystem' ? 'subsystem' : 'component',
      // The library's container shape is an explicit user declaration that this
      // node owns its own child design. Placing it creates an empty level the
      // user can open immediately; ordinary shapes never declare one.
      childDesign: shape === 'subsystem',
      x: Math.round(localX - size.width / 2),
      y: Math.round(localY - size.height / 2),
      width: size.width,
      height: size.height,
      expectedRevision: expectedRevision(),
    });
  }

  function rectsOverlap(a, b, gap) {
    return a.left < b.left + b.width + gap &&
      a.left + a.width + gap > b.left &&
      a.top < b.top + b.height + gap &&
      a.top + a.height + gap > b.top;
  }

  // Quick-create (clicking a library item) has no user drop point, so every
  // default centre would otherwise be identical and shapes would stack. Walk
  // outward from the viewport centre on a deterministic grid and pick the first
  // free slot. Explicit drag/drop never uses this path.
  function findQuickCreateCentre(shape, centre) {
    const size = defaultSize(shape);
    const stepX = Math.max(size.width + 24, 180);
    const stepY = Math.max(size.height + 24, 90);
    const now = Date.now();
    state.gesture.recentPlacements = asArray(state.gesture.recentPlacements)
      .filter((item) => now - item.at < 8000 && item.levelId === state.browse.levelId);
    const occupied = [
      ...allNodes().filter((node) => !isBoundaryNode(node)).map((node) => ({
        left: node.x, top: node.y, width: node.width, height: node.height,
      })),
      ...state.gesture.recentPlacements,
    ];
    for (let ring = 0; ring < 30; ring += 1) {
      const candidates = [];
      for (let dy = -ring; dy <= ring; dy += 1) {
        for (let dx = -ring; dx <= ring; dx += 1) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) === ring) candidates.push({ dx, dy });
        }
      }
      // Prefer right/down so successive quick-creates stay in reading order.
      candidates.sort((a, b) => {
        const aPenalty = (a.dx < 0 ? 2 : 0) + (a.dy < 0 ? 1 : 0) + Math.abs(a.dx) + Math.abs(a.dy);
        const bPenalty = (b.dx < 0 ? 2 : 0) + (b.dy < 0 ? 1 : 0) + Math.abs(b.dx) + Math.abs(b.dy);
        return aPenalty - bPenalty;
      });
      for (const { dx, dy } of candidates) {
        const x = centre.x + dx * stepX;
        const y = centre.y + dy * stepY;
        const rect = { left: x - size.width / 2, top: y - size.height / 2, width: size.width, height: size.height };
        if (!occupied.some((item) => rectsOverlap(item, rect, 12))) return { x, y, rect };
      }
    }
    // The bounded ring search can be exhausted by a dense level. Never fall
    // back to the (possibly occupied) centre: place the shape to the right of
    // every occupied rectangle, keeping the same gap, so the result is
    // guaranteed non-overlapping regardless of how full the viewport is.
    const emptyRect = { left: centre.x - size.width / 2, top: centre.y - size.height / 2, width: size.width, height: size.height };
    if (!occupied.length) return { x: centre.x, y: centre.y, rect: emptyRect };
    const rightEdge = occupied.reduce((max, item) => Math.max(max, item.left + item.width), emptyRect.left);
    const x = rightEdge + 12 + size.width / 2;
    const y = centre.y;
    return { x, y, fallback: true, rect: { left: rightEdge + 12, top: y - size.height / 2, width: size.width, height: size.height } };
  }

  function createShapeAtCenter(shape, type) {
    if (!canvas) return;
    const area = canvas._visibleArea();
    const point = canvas.graph.clientToLocal(
      area.left + area.leftInset + area.visibleWidth / 2,
      area.top + area.height / 2,
    );
    const placement = findQuickCreateCentre(shape, point);
    const size = defaultSize(shape);
    const box = !placement.fallback && (canvas.rightInset || canvas.leftInset)
      ? canvas.clampLocalBox(placement.rect.left, placement.rect.top, size.width, size.height)
      : { x: placement.rect.left, y: placement.rect.top };
    createShape(shape, box.x + size.width / 2, box.y + size.height / 2);
    state.gesture.recentPlacements.push({ left: box.x, top: box.y, width: size.width, height: size.height, at: Date.now(), levelId: state.browse.levelId });
  }

  function isEditableTarget(target) {
    if (!target) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable || target.closest?.('.inline-editor');
  }

  function wireKeyboard() {
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !$('alignOverflow').classList.contains('hidden')) {
        event.preventDefault();
        closeArrangeMenu();
        $('alignMoreButton')?.focus();
        return;
      }
      if (event.key === 'Escape' && !$('contextMenu').classList.contains('hidden')) {
        event.preventDefault();
        closeContextMenu();
        return;
      }
      if (event.key === 'Escape') {
        const cancelledGesture = canvas ? canvas.cancelGesture() : false;
        const wasConnectMode = state.gesture.connectMode;
        const hadConnectSource = Boolean(state.gesture.connectSource);
        $('edgeChooser').classList.add('hidden');
        // Two-stage Escape in Connect mode: the first cancels the pending
        // connection (source and any temporary wire) and stays in Connect so
        // the prompt matches the button state; the second leaves Connect.
        if (wasConnectMode && (hadConnectSource || cancelledGesture)) {
          // First Escape: cancel only the pending wire and stay in Connect.
          showConnectIdle(`Wire cancelled. Still in Connect: click a source module, or drag from a shape. Esc again returns to Select.`);
          return;
        }
        if (cancelledGesture) {
          setStatus('Cancelled the current gesture.');
          return;
        }
        if (wasConnectMode) {
          // Second Escape with nothing pending: leave Connect.
          setConnectMode(false);
          return;
        }
        if (canvas?.graph) canvas.clearSelection();
        setStatus('Select mode.');
        return;
      }
      if (isEditableTarget(event.target)) return;
      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (!writable()) { setStatus('Undo is unavailable while AI holds the write lock.', 'warn'); return; }
        const depths = historyDepths();
        if (event.shiftKey ? depths.redo < 1 : depths.undo < 1) {
          // The authoritative stack is empty for this command: report it as
          // information instead of requesting a transaction that must fail.
          setStatus(event.shiftKey ? 'Nothing to redo.' : 'Nothing to undo.');
          return;
        }
        post(event.shiftKey ? 'redo' : 'undo');
        return;
      }
      if (mod && event.key.toLowerCase() === 'y') {
        event.preventDefault();
        if (!writable()) { setStatus('Redo is unavailable while AI holds the write lock.', 'warn'); return; }
        if (historyDepths().redo < 1) { setStatus('Nothing to redo.'); return; }
        post('redo');
        return;
      }
      if (mod && event.key.toLowerCase() === 'a') { event.preventDefault(); canvas?.selectAll(); return; }
      if (mod && event.key.toLowerCase() === 'c') {
        event.preventDefault();
        copySelection();
        return;
      }
      if (mod && event.key.toLowerCase() === 'v') {
        event.preventDefault();
        pasteClipboard();
        return;
      }
      if (mod && event.key.toLowerCase() === 'd') {
        event.preventDefault();
        const objectIds = [...state.browse.selection.objectIds];
        if (!writable()) { setStatus('Take over the write lock to duplicate modules.', 'warn'); return; }
        if (!objectIds.length) { setStatus('Select a module to duplicate.', 'warn'); return; }
        if (objectIds.length > 1) duplicateGroup(objectIds);
        else {
          const node = allNodes().find((item) => item.objectId === objectIds[0]);
          if (node) duplicateObject(node);
        }
        return;
      }
      if (mod) return;
      if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); deleteSelection(); return; }
      const key = event.key.toLowerCase();
      if (key === 'v') { event.preventDefault(); setConnectMode(false); }
      else if (key === 'c') { event.preventDefault(); setConnectMode(true); }
      else if (event.key === '[') { event.preventDefault(); setPanel('left', !presentedPanels().left); }
      else if (event.key === ']') { event.preventDefault(); setPanel('right', !presentedPanels().right); }
      else if (key === 'f') { event.preventDefault(); fitCanvas(); }
      else if (event.key === '+' || event.key === '=') { event.preventDefault(); hideFitNotice(); canvas?.zoomBy(1.15); }
      else if (event.key === '-' || event.key === '_') { event.preventDefault(); hideFitNotice(); canvas?.zoomBy(1 / 1.15); }
      else if (event.key === '0') { event.preventDefault(); hideFitNotice(); canvas?.zoomReset(); }
      else if (event.key === 'F2' && canvas && state.browse.selection.objectId) {
        event.preventDefault();
        if (!writable()) { setStatus('Take over the write lock to rename modules.', 'warn'); }
        else if (!canvas.startLabelEditorForObject(state.browse.selection.objectId)) setStatus('Select a module on the canvas to rename it.', 'warn');
      }
      else if (event.key === 'F2' && canvas && state.browse.selection.connectionId) {
        // Connections are a first-class selectable cell, so the documented
        // "F2 renames" shortcut must work on them too instead of doing nothing.
        event.preventDefault();
        if (!writable()) { setStatus('Take over the write lock to rename connections.', 'warn'); }
        else if (!canvas.startConnectionLabelEditor(state.browse.selection.connectionId)) setStatus('Select a connection on the canvas to rename it.', 'warn');
      }
      else if (key === 'enter' && canvas && state.browse.selection.objectId) {
        const node = allNodes().find((item) => item.objectId === state.browse.selection.objectId);
        if (node && nodeHasChildDesign(node)) { event.preventDefault(); enterLevel(node.objectId); }
      }
    });
  }

  // ------------------------------------------------------------------- bridge

  function applyBootstrap(message) {
    if (Object.prototype.hasOwnProperty.call(message, 'clipboardSnapshot')) {
      state.gesture.clipboard = boundedClipboard(message.clipboardSnapshot);
      persistClipboardState(state.gesture.clipboard);
    }
    state.model.overview = message.overview || state.model.overview;
    state.model.projection = message.projection || state.model.projection;
    state.model.hierarchy = message.hierarchy || state.model.hierarchy;
    state.model.project = message.project || state.model.project;
    state.collab.checkpoints = message.checkpoints || state.model.checkpoints;
    if (message.selection) {
      state.model.projection = { ...(state.model.projection || {}), selection: message.selection };
    }
    if (message.viewports) state.browse.viewports = message.viewports;
    if (state.model.projection?.breadcrumb?.length) {
      ROOT_ID = state.model.projection.breadcrumb[0].objectId;
      state.browse.expanded.add(ROOT_ID);
    }
    state.browse.levelId = message.selection?.levelId || state.model.projection?.selection?.levelId || ROOT_ID || state.model.projection?.breadcrumb?.[0]?.objectId || null;
    state.paging.levelId = state.browse.levelId;
    state.paging.wasPaged = Boolean(state.model.projection?.page && !state.model.projection.page.complete);
    state.paging.busy = false;
    state.paging.error = null;
    updatePaging(state.model.projection?.page);
    if (message.selected) state.browse.selection = normalizeSelection(message.selected);
    if (message.selection?.selection) state.browse.selection = normalizeSelection(message.selection.selection);
    setLock(message.lock || null);
    $('designTitle').textContent = state.model.overview?.title || '';
    renderAll(true);
    activateTab('details');
    if (state.browse.selection.objectId || state.browse.selection.connectionId) requestDetail();
    setStatus('Ready. Drag a shape or select a module.');
  }

  function applyProjection(message) {
    // A new projection may have different geometry or edit target; the old
    // layout diagnostics no longer describe it. A completed layout posts fresh
    // diagnostics after its projection refresh.
    $('layoutWarningNotice')?.classList.add('hidden');
    const previousLevel = state.browse.levelId;
    const previousProposalId = editTarget().proposalId || null;
    state.model.projection = message.selection && message.projection
      ? {
        ...message.projection,
        // The panel owns the edit target as well as the filtered projection.
        // Native projection facts may omit this UI-only routing field.
        selection: { ...(message.projection.selection || {}), ...message.selection },
      }
      : message.projection;
    if (message.overview) state.model.overview = message.overview;
    if (message.hierarchy) state.model.hierarchy = message.hierarchy;
    if (message.project) state.model.project = message.project;
    if (message.lock) setLock(message.lock);
    if (message.viewports) state.browse.viewports = message.viewports;
    if (message.projection?.breadcrumb?.length) {
      ROOT_ID = message.projection.breadcrumb[0].objectId;
      state.browse.expanded.add(ROOT_ID);
    }
    state.browse.levelId = message.projection?.selection?.levelId || state.browse.levelId;
    if (state.paging.levelId !== state.browse.levelId) {
      state.paging.levelId = state.browse.levelId;
      state.paging.wasPaged = Boolean(message.projection?.page && !message.projection.page.complete);
      state.paging.error = null;
    }
    state.paging.busy = false;
    state.paging.error = null;
    updatePaging(message.projection?.page);
    state.ui.expectedRevision = null;
    const visibleObjects = new Set(levelObjects().map((item) => item.objectId));
    const visibleConnections = new Set(allEdges().map((item) => item.connectionId));
    const prior = normalizeSelection(state.browse.selection);
    const pruned = {
      objectIds: prior.objectIds.filter((id) => visibleObjects.has(id)),
      connectionIds: prior.connectionIds.filter((id) => visibleConnections.has(id)),
      objectId: visibleObjects.has(prior.objectId) ? prior.objectId : null,
      connectionId: visibleConnections.has(prior.connectionId) ? prior.connectionId : null,
    };
    const pendingDeletesGone = [...state.gesture.deleteInFlight]
      .filter((id) => !visibleObjects.has(id) && !visibleConnections.has(id));
    for (const id of pendingDeletesGone) state.gesture.deleteInFlight.delete(id);
    const canonical = normalizeSelection(message.selected);
    const canonicalVisible = {
      objectIds: canonical.objectIds.filter((id) => visibleObjects.has(id)),
      connectionIds: canonical.connectionIds.filter((id) => visibleConnections.has(id)),
      objectId: visibleObjects.has(canonical.objectId) ? canonical.objectId : null,
      connectionId: visibleConnections.has(canonical.connectionId) ? canonical.connectionId : null,
    };
    if (message.keepSelection && message.selected) {
      // The panel owns the canonical selection. This also carries selections
      // initiated outside the webview (for example, RTL-tree reverse links).
      const hasCanonical = canonicalVisible.objectIds.length > 0 || canonicalVisible.connectionIds.length > 0;
      const hasLocal = pruned.objectIds.length > 0 || pruned.connectionIds.length > 0;
      // A refresh can race ahead of the selectSelection message that follows a
      // quick-create, and can still name an object the delete just removed.
      // Keep a still-visible local selection and never adopt a stale id.
      state.browse.selection = (!hasCanonical && hasLocal) ? pruned : canonicalVisible;
    } else if ((prior.objectId || prior.connectionId) && !pruned.objectId && !pruned.connectionId && message.selected) {
      // The selected object was removed or moved to another level; use the
      // selection the authoritative panel pruned and persisted.
      state.browse.selection = canonicalVisible;
    } else {
      state.browse.selection = pruned;
    }
    if (previousLevel !== state.browse.levelId) state.ui.detailSource = null;
    // Switching the selected candidate invalidates every diff view built for the
    // previous one; its record checkboxes must not survive into the new target.
    const nextProposalId = editTarget().proposalId || null;
    if (previousProposalId !== nextProposalId) resetCandidateDiffContext();
    const pending = state.browse.pendingSelection;
    let pendingSelectionValue = null;
    if (pending && pending.levelId === state.browse.levelId) {
      const pendingObjects = asArray(pending.objectIds).filter((id) => visibleObjects.has(id));
      const pendingConnections = asArray(pending.connectionIds).filter((id) => visibleConnections.has(id));
      if (pendingObjects.length) {
        // A freshly pasted group: keep every new module selected so the user can
        // drag the copy immediately instead of the original set.
        state.browse.pendingSelection = null;
        pendingSelectionValue = { objectIds: pendingObjects, connectionIds: pendingConnections };
        state.browse.selection = normalizeSelection(pendingSelectionValue);
      } else if (pending.objectId && levelObjects().some((item) => item.objectId === pending.objectId)) {
        state.browse.pendingSelection = null;
        pendingSelectionValue = { objectId: pending.objectId };
        state.browse.selection = normalizeSelection(pendingSelectionValue);
      } else {
        // The transaction was rejected or the ids never appeared; keeping a
        // pending selection would select something the design does not have.
        state.browse.pendingSelection = null;
      }
    }
    renderAll(false);
    // Re-apply the whole group (not just its first item) so the canvas, the
    // panel and the status line all describe the new copy.
    if (pendingSelectionValue) setSelection(pendingSelectionValue);
    else if (state.browse.selection.objectId || state.browse.selection.connectionId) requestDetail();
    if (pendingDeletesGone.length) setStatus('Selection deleted. One Undo (Ctrl+Z) restores it.');
    // Navigation feedback is settled after every other status producer in this
    // handler, so a delete notice or an error wins over the transient text.
    settleNavigationStatus();
  }

  // "Entering…"/"Returning…" describes an in-flight request, not a state. It is
  // cleared only by the authoritative projection for the level the user asked
  // for: a projection for any other level (or a refresh that keeps the old
  // level) must not claim the navigation finished, and a failed navigation
  // clears it so the real error message stays readable.
  function settleNavigationStatus() {
    const pending = state.ui.pendingNavigation;
    if (!pending) return;
    // Only the projection for the requested level proves the navigation
    // finished. A refresh of the old level (for example a concurrent save) is
    // not evidence either way, so the request stays pending; a failure is
    // resolved by the host's 'error' message, which keeps its real text.
    if (state.browse.levelId !== pending.objectId) return;
    state.ui.pendingNavigation = null;
    // Replace the transient text only while it is still the visible status, so
    // a newer warning or error keeps its place instead of being overwritten.
    const node = $('statusText');
    if (!node || node.textContent !== pending.text) return;
    const count = structuralChildren().length;
    const boundaries = boundaryReferenceCount();
    const parts = [`In ${levelName()}. ${count} module(s) at this level.`];
    // The arriving level may still be empty apart from context references; say
    // so here instead of relying on an empty-canvas overlay that stays hidden.
    if (boundaries) parts.push(`${boundaries} boundary reference${boundaries === 1 ? '' : 's'} shown as context.`);
    setStatus(parts.join(' '));
  }

  function failNavigationStatus() {
    if (!state.ui.pendingNavigation) return;
    // The host posts 'error' right before it re-reads whichever projection it
    // can still show; the stale "Entering…" text must not outlive the failure.
    state.ui.pendingNavigation = null;
  }

  function renderAll(forceDetail) {
    renderControls();
    renderBreadcrumb();
    renderTree();
    renderLevelPage();
    renderSelectionStatus();
    renderDshContext();
    renderAgentLog();
    renderCompareControls();
    renderCheckpoints();
    renderHistory();
    renderImpact();
    renderCompliance();
    renderExternalChange();
    syncComplianceModule();
    syncCanvas();
    if (canvas) canvas.applySelection(state.browse.selection);
    if (forceDetail) {
      state.ui.detailKey = null;
      state.ui.detailDirty = false;
    }
    renderDetail(forceDetail);
  }

  function renderCheckpoints() {
    const select = $('checkpointSelect');
    if (!select) return;
    const current = select.value;
    select.innerHTML = '<option value="">No checkpoint selected</option>';
    for (const checkpoint of state.model.checkpoints || []) {
      select.appendChild(el('option', {
        value: checkpoint.checkpointId,
        text: `${checkpoint.kind} · ${new Date(checkpoint.createdAt).toLocaleString()} · ${checkpoint.taskId || ''}`,
        selected: current === checkpoint.checkpointId,
      }));
    }
  }

  function syncComplianceModule() {
    const field = $('checkModuleId');
    if (!field) return;
    const moduleId = state.browse.selection.objectId || state.model.projection?.selection?.objectId || '';
    if (moduleId && (!field.value || field.value === state.ui.suggestedComplianceModule)) {
      field.value = moduleId;
      state.ui.suggestedComplianceModule = moduleId;
    }
    const candidateIds = state.model.projection?.selection?.proposalIds || [];
    const candidateOption = [...$('checkScope').options].find((option) => option.value === 'candidate');
    candidateOption.disabled = candidateIds.length === 0;
    updateComplianceForm();
  }

  function updateComplianceForm() {
    const result = $('checkResult')?.value;
    const needsDigest = result === 'pass' || result === 'fail';
    $('checkDigest').disabled = !needsDigest;
    $('checkDigest').placeholder = needsDigest ? 'Required for pass/fail' : 'Optional for insufficient evidence';
  }

  function recordComplianceCheck() {
    if (!writable()) { setStatus('Take over the write lock before recording compliance evidence.', 'warn'); return; }
    const moduleId = $('checkModuleId').value.trim();
    const result = $('checkResult').value;
    const sourceDigest = $('checkDigest').value.trim();
    const summary = $('checkSummary').value.trim();
    const scopeKind = $('checkScope').value;
    if (!moduleId) { setStatus('Select a module or enter its stable module ID.', 'warn'); return; }
    if ((result === 'pass' || result === 'fail') && !/^(?:sha256:)?[a-f0-9]{64}$/i.test(sourceDigest)) {
      setStatus('Pass/fail evidence needs the 64-hex SHA-256 of the exact source you inspected.', 'warn');
      $('checkDigest').focus();
      return;
    }
    const proposalIds = state.model.projection?.selection?.proposalIds || [];
    if (scopeKind === 'candidate' && !proposalIds.length) {
      setStatus('Select a candidate proposal before recording candidate evidence.', 'warn');
      return;
    }
    const scope = scopeKind === 'candidate'
      ? { kind: 'candidate-set', proposalIds }
      : { kind: scopeKind };
    post('runComplianceCheck', {
      check: {
        moduleId, result, sourceDigest, summary, scope,
        parseContext: {
          tool: $('checkTool').value.trim(),
          toolVersion: $('checkToolVersion').value.trim(),
          contextId: state.model.project?.compilationContextId || '',
        },
      },
    });
  }

  function recoverExternal(choice) {
    if (!writable()) { setStatus('Take over the write lock before recovering external architecture files.', 'warn'); return; }
    const inspected = state.model.externalChange;
    if (!inspected?.externalModified || !inspected.recoverable) {
      setStatus('Inspect the external replacement first; there is nothing recoverable yet.', 'warn');
      return;
    }
    if (choice === 'new' && !inspected.disk?.consistentPair) {
      setStatus('The replacement manager/frozen/diff files do not form a verified pair. Loading is disabled.', 'error');
      return;
    }
    post('requestExternalRecovery', {
      choice,
      expectedOldHash: inspected.baseline?.frozen || '',
      expectedNewHash: inspected.current?.frozen || '',
    });
  }

  function renderImpact() {
    const host = $('impactList');
    if (!host) return;
    host.replaceChildren();
    const response = state.model.impact;
    const impacts = response?.impacts || [];
    const missing = response?.missingReferences || [];
    if (!impacts.length && !missing.length) {
      host.appendChild(el('div', { className: 'muted small', text: 'No recorded structural impact.' }));
      return;
    }
    for (const impact of impacts) {
      const summary = impact.summary || {};
      const card = el('article', { className: 'review-card' });
      card.appendChild(el('strong', { text: `${impact.actionLabel || impact.kind || 'Change'} · ${impact.status || 'recorded'}` }));
      card.appendChild(el('div', { className: 'muted small', text: `${impact.impactId || ''} · ${impact.transactionId || ''}` }));
      card.appendChild(el('div', { text: `${summary.movedModules || 0} moved between subsystems · ${summary.deletedModules || 0} removed · ${summary.crossBoundaryConnections || 0} cross-boundary` }));
      const refs = [
        ...(impact.rtlLinks?.missing || []).map((item) => `Missing RTL link: ${item.moduleId || item.linkId || 'unknown'}`),
        ...(impact.connections?.crossBoundary || []).filter((item) => item.mappingRequired || item.mappingExplicit === false).map((item) => `Connection ${item.connectionId}: explicit boundary mapping ${item.mappingExplicit ? 'recorded' : 'required'}`),
      ];
      for (const line of refs) card.appendChild(el('div', { className: 'warn small', text: line }));
      const details = el('details', { className: 'review-raw' });
      details.appendChild(el('summary', { text: 'Recorded impact details' }));
      details.appendChild(el('pre', { text: JSON.stringify(impact, null, 2) }));
      card.appendChild(details);
      host.appendChild(card);
    }
    for (const reference of missing) {
      const card = el('article', { className: 'review-card warn' });
      card.appendChild(el('strong', { text: `Missing reference · ${reference.type || 'record'}` }));
      card.appendChild(el('div', { text: `${reference.recordId || ''} · ${reference.status || 'missing'}` }));
      const details = el('details', { className: 'review-raw' });
      details.appendChild(el('summary', { text: 'Retained tombstone' }));
      details.appendChild(el('pre', { text: JSON.stringify(reference, null, 2) }));
      card.appendChild(details);
      host.appendChild(card);
    }
  }

  function renderCompliance() {
    const host = $('complianceList');
    if (!host) return;
    host.replaceChildren();
    const response = state.model.compliance;
    if (!response) {
      host.appendChild(el('div', { className: 'muted small', text: 'No evidence loaded.' }));
      return;
    }
    if (response.complianceError) host.appendChild(el('div', { className: 'error small', text: response.complianceError }));
    const checks = response.checks || (response.check ? [response.check] : []);
    for (const check of checks) {
      const card = el('article', { className: 'review-card' });
      const resultLabel = ({ pass: 'Pass', fail: 'Fail', insufficient: 'Insufficient evidence' })[check.result] || check.result || 'Unknown result';
      const evidenceState = ({ valid: 'Current', 'needs-review': 'Needs review', superseded: 'Superseded' })[check.status] || check.status || 'Unknown';
      card.appendChild(el('strong', { text: `Result: ${resultLabel} · Evidence state: ${evidenceState} · Module: ${check.moduleId || ''}` }));
      card.appendChild(el('div', { className: 'muted small', text: `${check.id || ''} · ${check.checkedAt || ''} · ${check.scope?.kind || 'confirmed'}` }));
      if (check.summary) card.appendChild(el('div', { text: check.summary }));
      card.appendChild(el('div', { className: 'small', text: `Checked design: ${check.checkedDesign?.designRevision || check.designRevision || 'unknown'}; current design: ${check.currentDesign?.designRevision || 'unknown'}` }));
      card.appendChild(el('div', { className: 'muted small', text: `Source digest: ${check.source?.contentDigest || 'not provided'} · Tool: ${check.source?.parseContext?.tool || 'unspecified'} ${check.source?.parseContext?.toolVersion || ''}` }));
      if (check.status === 'needs-review') {
        const row = el('div', { className: 'button-row' });
        row.appendChild(el('button', { text: 'Accept evidence as reviewed', disabled: !writable(), dataset: { userWrite: '1' }, onclick: () => post('resolveComplianceReview', { checkId: check.id, action: 'accept' }) }));
        row.appendChild(el('button', { text: 'Supersede evidence', disabled: !writable(), dataset: { userWrite: '1' }, onclick: () => post('resolveComplianceReview', { checkId: check.id, action: 'supersede' }) }));
        card.appendChild(row);
      }
      const details = el('details', { className: 'review-raw' });
      details.appendChild(el('summary', { text: 'Versions, links and findings' }));
      details.appendChild(el('pre', { text: JSON.stringify({ checkedDesign: check.checkedDesign, currentDesign: check.currentDesign, dependencies: check.dependencies, findings: check.findings, source: check.source }, null, 2) }));
      card.appendChild(details);
      host.appendChild(card);
    }
    if (!checks.length) host.appendChild(el('div', { className: 'muted small', text: 'No conformance evidence recorded.' }));
  }

  function renderExternalChange() {
    const host = $('externalChangeView');
    if (!host) return;
    const view = state.model.externalChange;
    $('recoverOldButton').classList.toggle('hidden', !view?.recoverable || !view?.externalModified || !view.options?.includes('recover-old'));
    $('loadNewButton').classList.toggle('hidden', !view?.recoverable || !view?.externalModified || !view.options?.includes('load-new'));
    $('loadNewButton').disabled = !view?.disk?.consistentPair || !writable();
    host.replaceChildren();
    if (!view) { host.textContent = 'No inspection performed.'; return; }
    host.appendChild(el('strong', { text: view.externalModified ? 'External replacement detected' : 'No external replacement pending' }));
    if (!view.externalModified) return;
    host.appendChild(el('div', { className: 'small', text: `Current session has unsaved candidate: ${view.local?.hasUnsavedCandidate ? 'yes' : 'no'}` }));
    host.appendChild(el('div', { className: `small ${view.disk?.consistentPair ? '' : 'error'}`, text: `Replacement pair: ${view.disk?.consistentPair ? 'consistent' : 'incomplete or mismatched'}` }));
    for (const key of ['manager', 'frozen', 'diff']) {
      const row = el('div', { className: 'hash-row small' });
      row.appendChild(el('span', { text: key }));
      row.appendChild(el('code', { text: `saved ${view.baseline?.[key] || 'unavailable'}\ncurrent ${view.current?.[key] || 'missing'}` }));
      host.appendChild(row);
    }
    if (view.disk?.designId) host.appendChild(el('div', { className: 'muted small', text: `Replacement design ID: ${view.disk.designId} · frozen revision ${view.disk.frozenRevision}` }));
  }

  function renderHistory() {
    const host = $('historyInfo');
    if (!host) return;
    const history = state.model.overview?.history || { actions: 0, redo: 0 };
    host.textContent = `${history.actions || 0} undoable transaction(s), ${history.redo || 0} redoable. Ordinary edits do not create Git commits.`;
  }

  window.addEventListener('message', (event) => {
    const message = event.data || {};
    switch (message.type) {
      case 'bootstrap':
        applyBootstrap(message);
        break;
      case 'projection':
        applyProjection(message);
        break;
      case 'createdObject': {
        const created = allNodes().find((node) => node.objectId === message.objectId);
        if (!created) break;
        setSelection({ objectId: message.objectId });
        setStatus(`${created.label || message.name || 'Shape'} created and selected. Double-click to rename, or press F2.`);
        break;
      }
      case 'projectionPage': {
        const merged = mergeProjectionPage(state.model.projection, message.projection);
        applyProjection({ ...message, projection: merged });
        const page = merged?.page;
        if (page) {
          setStatus(page.complete
            ? `All ${page.total} direct item(s) loaded.`
            : `${pageLoadedCount(page)} of ${page.total} direct item(s) loaded; more are available.`);
        }
        break;
      }
      case 'projectionPageError':
        state.paging.busy = false;
        state.paging.error = message.message || 'The next page could not be loaded.';
        renderLevelPage();
        setStatus(state.paging.error, 'error');
        break;
      case 'detail':
        if (message.token && message.token !== detailToken) return;
        if (message.detail?.objectId && message.detail.objectId !== state.browse.selection.objectId) return;
        state.model.detail = message.detail;
        state.model.connectionDetail = null;
        state.ui.detailKey = state.ui.detailKey || detailKeyForSelection();
        renderDetail(true);
        break;
      case 'connectionDetail':
        if (message.token && message.token !== detailToken) return;
        if (message.detail?.connectionId && message.detail.connectionId !== state.browse.selection.connectionId) return;
        state.model.connectionDetail = message.detail;
        state.model.detail = null;
        state.ui.detailKey = state.ui.detailKey || detailKeyForSelection();
        renderDetail(true);
        break;
      case 'hoverDetail':
        if (message.token && message.token !== state.gesture.hoverToken) return;
        if (message.kind === 'connection') {
          if (!state.gesture.hover || state.gesture.hover.kind !== 'connection' || state.gesture.hover.id !== message.detail?.connectionId) return;
          renderHoverCard(message.detail, message.position, 'connection');
        } else {
          if (!state.gesture.hover || state.gesture.hover.kind !== 'object' || state.gesture.hover.id !== message.detail?.objectId) return;
          renderHoverCard(message.detail, message.position, 'object');
        }
        break;
      case 'lock':
        setLock(message.lock);
        break;
      case 'diff':
        state.model.diff = message;
        renderDiff();
        renderCandidatePanel();
        activateTab('compare');
        // A comparison for a different candidate is still useful to view, but it
        // must be obvious that the record list on review belongs to the other
        // candidate instead of pretending to be the current one.
        if (message.rightProposalId && currentProposal() && message.rightProposalId !== currentProposal().id) {
          setStatus('The comparison belongs to a different candidate; compare the selected one before confirming records.', 'warn');
        } else {
          setStatus(`Compared ${message.leftLabel || 'left'} with ${message.rightLabel || 'right'}.`);
        }
        break;
      case 'candidateConfirmFailed':
        // Keep the checkbox state and the candidate context: the user still has
        // to review and retry, and nothing entered confirmed architecture.
        renderCandidatePanel();
        setStatus(`Could not confirm the checked records: ${message.message || 'unknown error'}. Your selection is kept.`, 'error');
        break;
      case 'candidateConfirmed': {
        const confirmedCount = asArray(message.confirmedObjectIds).length + asArray(message.confirmedConnectionIds).length;
        const remainingCount = asArray(message.remainingObjectIds).length + asArray(message.remainingConnectionIds).length;
        setStatus(remainingCount
          ? `Confirmed ${confirmedCount} record(s); ${remainingCount} remain in this candidate.`
          : `Confirmed all ${confirmedCount} checked record(s); the candidate is now empty.`);
        if (message.proposalId === (currentProposal()?.id || null) && remainingCount === 0) resetCandidateDiffContext();
        else renderCandidatePanel();
        break;
      }
      case 'agentUpdate':
        state.collab.agentLog.push(message.update || { kind: 'event' });
        if (state.collab.agentLog.length > 80) state.collab.agentLog.shift();
        renderAgentLog();
        setStatus(message.update?.text || message.update?.title || message.update?.kind || 'DSH working…');
        break;
      case 'layoutApplied':
        renderLayoutWarnings(message.levelId, message.routingWarnings);
        // Auto layout rewrote every position; re-frame the diagram so the result
        // is readable instead of inheriting the pre-layout zoom.
        requestAnimationFrame(() => {
          if (canvas && message.levelId === state.browse.levelId) fitCanvas();
        });
        break;
      case 'layoutProgress':
        state.ui.layoutInFlight = message.active === true;
        updateWriteButtons();
        break;
      case 'status':
        if (message.text) setStatus(message.text, message.kind);
        break;
      case 'error':
        // A rejected transaction leaves the pasted ids unknown to the design;
        // drop the pending selection so a later projection cannot select them.
        state.browse.pendingSelection = null;
        // A failed drill-down/back must not keep claiming it is still entering.
        // The error itself stays as the visible, actionable feedback.
        failNavigationStatus();
        if (state.ui.layoutInFlight) {
          state.ui.layoutInFlight = false;
          updateWriteButtons();
        }
        setStatus(message.message || 'Error', 'error');
        break;
      case 'checkpoints':
        state.model.checkpoints = message.checkpoints || [];
        renderCheckpoints();
        if (state.ui.expectDiff) state.ui.expectDiff = false;
        break;
      case 'impact': {
        const incomingImpact = message.impact || message;
        if (Array.isArray(incomingImpact.impacts)) {
          state.model.impact = incomingImpact;
        } else {
          const previous = state.model.impact?.impacts || [];
          const impactId = incomingImpact.impactId;
          state.model.impact = {
            ...(state.model.impact || {}),
            impacts: [incomingImpact, ...previous.filter((entry) => entry.impactId !== impactId)],
            missingReferences: incomingImpact.missingReferences || state.model.impact?.missingReferences || [],
          };
        }
        renderImpact();
        const impact = state.model.impact.impacts?.[0] || state.model.impact;
        if (impact) {
          const summary = impact.summary || {};
          // `movedModules` counts modules moved BETWEEN subsystems (a parent
          // change).  A plain align drag only changes canvas x/y, so "0 moved"
          // is correct but reads as "nothing happened" right after the shapes
          // visibly moved.  Say what is actually counted.
          setStatus(`Impact ${impact.status || 'recorded'} · `
            + `${summary.movedModules || 0} moved between subsystems · `
            + `${summary.crossBoundaryConnections || 0} cross-boundary · `
            + `${(impact.rtlLinks?.missing || []).length} missing RTL link(s).`);
        }
        break;
      }
      case 'compliance': {
        if (message.checks) state.model.compliance = message;
        else if (message.check) {
          const previous = state.model.compliance?.checks || [];
          const checks = [message.check, ...previous.filter((item) => item.id !== message.check.id)];
          state.model.compliance = { ...(state.model.compliance || {}), checks, count: checks.length };
        }
        renderCompliance();
        const check = message.check;
        if (check) setStatus(`Conformance ${check.id}: ${check.result} (${check.status}).`);
        else if (message.checks) setStatus(`${message.count || message.checks.length} conformance record(s); checked design and current RTL are shown separately.`);
        break;
      }
      case 'externalChange':
        state.model.externalChange = message;
        renderExternalChange();
        setStatus(message.externalModified
          ? 'The .airtl/data pair was replaced outside this session. Inspect before choosing exact-old or exact-new recovery.'
          : (message.choice ? `External replacement recovery loaded the ${message.choice} version.` : 'No external .airtl/data replacement is pending.'), message.externalModified ? 'warn' : undefined);
        break;
      case 'sourceNodes':
        state.model.sourceNodes = message;
        state.ui.detailKey = null;
        renderDetail(true);
        setStatus(message.page?.complete === false
          ? `Source tree: ${message.page.returned} of ${message.page.total} node(s); more are available.`
          : `Source tree: ${message.page?.total || 0} node(s) in the current project.`);
        break;
      case 'aiFinished':
        state.gesture.running = false;
        renderAgentLog();
        updateWriteButtons();
        break;
      default:
        break;
    }
  });

  // Boot the workbench once the DOM is ready.
  function boot() {
    applyInitialLayout();
    wireLayoutResize();
    initCanvas();
    wireToolbar();
    applyPanelVisibility();
    renderAgentLog();
    // The panel recreates this webview on an ordinary project switch; restore the
    // clipboard snapshot this page persisted so a Ctrl+C before the switch can be
    // pasted after it. Bounded/validated and confined to this webview's state.
    restoreClipboardFromState();
    if (state.model.projection) renderAll(true);
    post('ready');
  }

  // Read-only diagnostic surface for headless DOM tests. It exposes no host
  // capability beyond the state the workbench already renders.
  window.__airtlWorkbench = {
    state,
    getCanvas: () => canvas,
    getSplitCanvases: () => ({ left: splitLeft, right: splitRight }),
    renderAll,
    syncCanvas,
    setSelection,
    activateTab,
    setPanel,
    openInspectorTab,
    // Diagnostic helpers for headless tests: obstacle rectangles and the measured
    // card height actually used for placement.
    hoverObstacles: () => hoverCardObstacles($('canvasHost').getBoundingClientRect()),
    hoverOverlapArea: (candidate) => overlapArea(candidate, hoverCardObstacles($('canvasHost').getBoundingClientRect())),
    // Zero-overlap predicate used for placement, plus the inflation gap, so tests
    // can assert the exact contract instead of guessing at it.
    hoverOverlapsAny: (candidate) => overlapsAnything(candidate, hoverCardObstacles($('canvasHost').getBoundingClientRect())),
    hoverObstaclePadding: () => HOVER_OBSTACLE_PADDING,
    hoverCardGuard: () => HOVER_CARD_GUARD,
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
