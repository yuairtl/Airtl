/* global X6 */
/*
 * Airtl X6 canvas adapter.
 *
 * The design model and its transaction boundary live in the extension host.
 * This adapter owns only the live drawing mirror, gesture previews and hit
 * testing. Cell IDs are display keys supplied by the projection; stable
 * object/connection IDs live in cell data and are never derived from labels.
 */
(function (global) {
  'use strict';

  const X6 = global.X6;
  if (!X6) throw new Error('X6 engine bundle is missing');

  const SIDES = ['top', 'right', 'bottom', 'left'];
  const SIDE_LABEL = { top: 'Top', right: 'Right', bottom: 'Bottom', left: 'Left', auto: 'Auto' };
  const PORT_MARKUP = [{ tagName: 'circle', selector: 'portBody' }];
  const NODE_PORT_GROUP = {
    top: { position: { name: 'top' }, markup: PORT_MARKUP, attrs: { portBody: { r: 4.5, magnet: true, stroke: '#2563eb', strokeWidth: 1.5, fill: '#ffffff' } } },
    right: { position: { name: 'right' }, markup: PORT_MARKUP, attrs: { portBody: { r: 4.5, magnet: true, stroke: '#2563eb', strokeWidth: 1.5, fill: '#ffffff' } } },
    bottom: { position: { name: 'bottom' }, markup: PORT_MARKUP, attrs: { portBody: { r: 4.5, magnet: true, stroke: '#2563eb', strokeWidth: 1.5, fill: '#ffffff' } } },
    left: { position: { name: 'left' }, markup: PORT_MARKUP, attrs: { portBody: { r: 4.5, magnet: true, stroke: '#2563eb', strokeWidth: 1.5, fill: '#ffffff' } } },
  };
  const PORTS = {
    groups: NODE_PORT_GROUP,
    items: SIDES.map((side) => ({ id: side, group: side })),
  };
  // Practical text readability floor for a whole-level overview.  Airtl node
  // labels are rendered at the projected font size, so below this scale the
  // geometry may still be "contained" while the text is no longer readable.
  // Fit All keeps its full-containment promise and reports the resulting scale
  // instead of silently pretending a sub-threshold overview is a usable fit.
  const READABLE_SCALE = 0.6;

  function clamp(value, low, high) {
    return Math.max(low, Math.min(high, value));
  }

  function sideDirection(side) {
    if (side === 'top') return 'top';
    if (side === 'bottom') return 'bottom';
    if (side === 'left') return 'left';
    return 'right';
  }

  function endpointAnchor(side, ratio) {
    const position = typeof ratio === 'number' && Number.isFinite(ratio) ? clamp(ratio, 0, 1) : 0.5;
    const offset = `${Math.round((position - 0.5) * 10000) / 100}%`;
    if (side === 'top') return { name: 'top', args: { dx: offset } };
    if (side === 'bottom') return { name: 'bottom', args: { dx: offset } };
    if (side === 'left') return { name: 'left', args: { dy: offset } };
    if (side === 'right') return { name: 'right', args: { dy: offset } };
    return { name: 'midSide', args: {} };
  }

  function edgeStyle(edge, selected) {
    const semantic = edge.sourceKind === 'discussion' ? '#7c3aed' : edge.sourceKind === 'idea' ? '#b45309' : edge.conflict ? '#b45309' : '#4b5563';
    const color = edge.conflict ? '#b45309' : semantic;
    const arrow = edge.arrow || 'target';
    return {
      attrs: {
        line: {
          stroke: selected ? '#2563eb' : color,
          strokeWidth: selected ? 2.6 : 1.8,
          strokeDasharray: edge.external ? '5 4' : '',
          targetMarker: arrow === 'target' || arrow === 'both' ? { name: 'block', size: 7, fill: color, stroke: color } : null,
          sourceMarker: arrow === 'source' || arrow === 'both' ? { name: 'block', size: 7, fill: color, stroke: color } : null,
        },
      },
      zIndex: selected ? 20 : 5,
    };
  }

  function parseCssColor(raw) {
    if (typeof raw !== 'string') return null;
    const text = raw.trim();
    if (!text) return null;
    const hex = text.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
    if (hex) {
      const h = hex[1];
      if (h.length === 3 || h.length === 4) {
        const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
        if (a <= 0.05) return null;
        return { r: parseInt(h[0] + h[0], 16), g: parseInt(h[1] + h[1], 16), b: parseInt(h[2] + h[2], 16) };
      }
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      if (a <= 0.05) return null;
      return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
    }
    const rgb = text.match(/^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+))?\s*\)$/i);
    if (rgb) {
      const a = rgb[4] == null ? 1 : Number(rgb[4]);
      if (Number.isFinite(a) && a <= 0.05) return null;
      return { r: clamp(Number(rgb[1]), 0, 255), g: clamp(Number(rgb[2]), 0, 255), b: clamp(Number(rgb[3]), 0, 255) };
    }
    return null;
  }

  function relativeLuminance(rgb) {
    const channel = (value) => {
      const s = clamp(value, 0, 255) / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
  }

  function isDarkCanvasTheme(doc) {
    const targetDoc = doc || (typeof document !== 'undefined' ? document : null);
    if (!targetDoc) return false;
    const body = targetDoc.body;
    const root = targetDoc.documentElement;
    if (body && body.classList) {
      if (body.classList.contains('vscode-light') || body.classList.contains('vscode-high-contrast-light')) return false;
      if (body.classList.contains('vscode-dark') || body.classList.contains('vscode-high-contrast')) return true;
    }
    const kind = body?.dataset?.vscodeThemeKind || root?.dataset?.vscodeThemeKind || '';
    if (kind === 'vscode-light' || kind === 'vscode-high-contrast-light') return false;
    if (kind === 'vscode-dark' || kind === 'vscode-high-contrast') return true;
    const win = targetDoc.defaultView || global;
    const candidates = [
      root?.style?.getPropertyValue?.('--vscode-editor-background'),
      body?.style?.getPropertyValue?.('--vscode-editor-background'),
      root?.style?.getPropertyValue?.('--canvas-bg'),
      body?.style?.backgroundColor,
    ];
    if (win && typeof win.getComputedStyle === 'function') {
      try {
        const rootComputed = root ? win.getComputedStyle(root) : null;
        const bodyComputed = body ? win.getComputedStyle(body) : null;
        candidates.push(
          rootComputed?.getPropertyValue?.('--vscode-editor-background'),
          bodyComputed?.getPropertyValue?.('--vscode-editor-background'),
          bodyComputed?.backgroundColor,
        );
      } catch {}
    }
    for (const raw of candidates) {
      const parsed = parseCssColor(raw);
      if (parsed) return relativeLuminance(parsed) < 0.35;
    }
    return false;
  }

  function nodeStyle(node, selected, darkCanvas = false) {
    const subsystem = node.type === 'subsystem';
    const text = node.shape === 'text';
    const conflict = node.conflict;
    const boundary = isBoundaryNode(node);
    const stroke = boundary
      ? '#9ca3af'
      : text
        ? (node.sourceKind === 'discussion'
          ? (darkCanvas ? '#a78bfa' : '#7c3aed')
          : node.sourceKind === 'idea'
            ? (darkCanvas ? '#fbbf24' : '#b45309')
            : selected
              ? (darkCanvas ? '#60a5fa' : '#2563eb')
              : (darkCanvas ? 'rgba(148, 163, 184, 0.42)' : 'rgba(100, 116, 139, 0.35)'))
        : node.sourceKind === 'discussion'
          ? '#7c3aed'
          : node.sourceKind === 'idea'
            ? '#b45309'
            : selected
              ? '#2563eb'
              : '#374151';
    const fill = boundary
      ? '#f3f4f6'
      : subsystem
        ? '#dbeafe'
        : text
          ? (darkCanvas ? 'rgba(15, 23, 42, 0.78)' : 'rgba(255, 255, 255, 0.84)')
          : node.changeState === 'added'
            ? '#dcfce7'
            : node.changeState === 'removed'
              ? '#fee2e2'
              : '#ffffff';
    const labelFill = boundary
      ? '#6b7280'
      : text
        ? (darkCanvas ? '#f8fafc' : '#0f172a')
        : '#111827';
    return {
      attrs: {
        body: {
          fill,
          stroke,
          strokeWidth: selected ? 2.5 : subsystem ? 2 : 1.2,
          strokeDasharray: boundary || conflict ? '5 4' : '',
          rx: subsystem ? 6 : text ? 4 : 2,
          ry: subsystem ? 6 : text ? 4 : 2,
        },
        label: {
          text: nodeDisplayLabel(node),
          fill: labelFill,
          fontSize: text ? 14 : subsystem ? 13 : 12,
          fontWeight: subsystem ? 600 : text ? 500 : 400,
          textAnchor: text ? 'start' : 'middle',
          textVerticalAnchor: text ? 'top' : 'middle',
          refX: text ? 6 : '50%',
          refY: text ? 4 : '50%',
        },
      },
      zIndex: selected ? 10 : 2,
    };
  }

  // A boundary reference is a module outside this level that a crossing wire
  // touches. Native projections mark it in two ways: `type: 'boundary'` and/or
  // `external: true`. Older or partial payloads may carry only the type, so the
  // predicate has to accept either; every interaction guard must use this one
  // helper so styling, counting and editability can never disagree.
  function isBoundaryNode(node) {
    return Boolean(node && (node.external === true || node.type === 'boundary'));
  }

  // A saved manual route is authored in its connection owner's canvas. When a
  // relationship is shown through boundary references in another level, its
  // saved absolute bend coordinates belong to a different geometry and must
  // not be rendered as though they were local to this projection.
  function usesStoredManualRoute(edge) {
    if (edge?.route?.mode !== 'manual') return false;
    const ownerLevelId = edge.connection?.ownerModuleId || edge.ownerModuleId;
    const projectionLevelId = edge._projectionLevelId;
    if (ownerLevelId && projectionLevelId) return ownerLevelId === projectionLevelId;
    // Compatibility for projections predating route-owner context metadata.
    return edge.external !== true;
  }

  // Same predicate for an X6 cell, which carries the flag in its data payload.
  function isBoundaryCell(cell) {
    if (!cell) return false;
    const data = typeof cell.getData === 'function' ? cell.getData() : null;
    return Boolean(data && (data.external === true || data.type === 'boundary'));
  }

  // The suffix makes the context role explicit on the canvas, where dashed
  // styling alone is easy to miss.
  function nodeDisplayLabel(node) {
    if (!node) return '';
    return isBoundaryNode(node) ? `${node.label} · boundary` : node.label;
  }

  // ------------------------------------------------------------------ routing
  //
  // X6's manhattan router knows nothing about other modules, so an automatic
  // connection between two nodes on the same row can cut straight through
  // unrelated modules sitting between them (the A9 case: Control Plane → Data
  // Plane crossing Ellipse 1 / Rectangle 10). Pure "straight" routing is not
  // acceptable for an engineering diagram, so routes are chosen here, from the
  // same projected geometry the canvas draws, and handed to X6 as explicit
  // polyline points. Nothing about the relation itself changes: only the visual
  // path (and, when needed, the label anchor) does.

  const ROUTE_CLEARANCE = 18;   // gap kept between a route and a module box
  const ROUTE_BEND_COST = 240;  // prefer few bends when several paths are free
  const ROUTE_TRACK_CLEARANCE = 6; // minimum centerline gap, matching Block View's visual track spacing
  const ROUTE_SHARED_TERMINAL_ALLOWANCE = 2; // only tolerate the native router's tiny endpoint join
  const LABEL_HEIGHT = 14;      // approximate rendered label height at 10px
  const LABEL_GAP = 4;          // gap between a label box and any module box

  function rectOf(node) {
    const x = Number(node?.x);
    const y = Number(node?.y);
    const width = Number(node?.width);
    const height = Number(node?.height);
    if (![x, y, width, height].every((value) => Number.isFinite(value))) return null;
    return { left: x, top: y, right: x + width, bottom: y + height, width, height, cx: x + width / 2, cy: y + height / 2, shape: node?.shape };
  }

  // Boundary captions are centered on a fixed-size context box and may extend
  // well beyond its body. The route planner must account for the visible title
  // ink too; otherwise a wire/relationship label can pass through the caption
  // while technically clearing the rectangle. This is a drawing obstacle only:
  // it never changes node dimensions, positions, endpoints, or stored routes.
  function boundaryTitleRect(node) {
    if (!isBoundaryNode(node)) return null;
    const box = rectOf(node);
    if (!box) return null;
    const label = nodeDisplayLabel(node);
    const fontSize = 12;
    let textWidth = 0;
    for (const char of Array.from(label)) {
      if (/\s/.test(char)) textWidth += fontSize * 0.32;
      else if (/[\u2e80-\u9fff\uf900-\ufaff]/u.test(char)) textWidth += fontSize;
      else if (/[ilI.,'`:;|!]/.test(char)) textWidth += fontSize * 0.34;
      else if (/[MW@#%&]/.test(char)) textWidth += fontSize * 0.82;
      else textWidth += fontSize * 0.58;
    }
    if (textWidth <= box.width) return null;
    const width = textWidth + 4;
    const height = fontSize + 4;
    return {
      left: box.cx - width / 2,
      right: box.cx + width / 2,
      top: box.cy - height / 2,
      bottom: box.cy + height / 2,
    };
  }

  function boundaryTitleObstacles(nodeGeometry, excludeKeys = new Set(), padding = LABEL_GAP) {
    const obstacles = [];
    if (!nodeGeometry || typeof nodeGeometry[Symbol.iterator] !== 'function') return obstacles;
    for (const [key, node] of nodeGeometry) {
      if (excludeKeys.has(key)) continue;
      const title = boundaryTitleRect(node);
      if (title) obstacles.push(padding ? inflate(title, padding) : title);
    }
    return obstacles;
  }

  // Inflated rectangle used for clearance tests.
  function inflate(rect, by) {
    return { left: rect.left - by, top: rect.top - by, right: rect.right + by, bottom: rect.bottom + by };
  }

  // Liang–Barsky clip. Touching a boundary from outside does not count as a hit,
  // so a route may run exactly along the clearance line.
  function segmentHitsRect(start, end, rect) {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    let t0 = 0;
    let t1 = 1;
    const p = [-dx, dx, -dy, dy];
    const q = [start.x - rect.left, rect.right - start.x, start.y - rect.top, rect.bottom - start.y];
    for (let i = 0; i < 4; i += 1) {
      if (p[i] === 0) {
        if (q[i] < 0) return false;
      } else {
        const r = q[i] / p[i];
        if (p[i] < 0) {
          if (r > t1) return false;
          if (r > t0) t0 = r;
        } else {
          if (r < t0) return false;
          if (r < t1) t1 = r;
        }
      }
    }
    return t0 <= t1 && t1 > 0;
  }

  function polylineHitsRect(points, rect) {
    for (let i = 0; i + 1 < points.length; i += 1) {
      if (segmentHitsRect(points[i], points[i + 1], rect)) return true;
    }
    return false;
  }

  // Exact boundary point of a module for a given side and endpoint ratio. The
  // ratio matches `endpointAnchor`'s offset convention, so the point computed
  // here is the point X6 actually attaches to.
  function anchorOn(rect, side, ratio) {
    const r = typeof ratio === 'number' && Number.isFinite(ratio) ? clamp(ratio, 0, 1) : 0.5;
    if (rect.shape === 'ellipse') {
      const offset = 2 * r - 1;
      let nx = offset, ny = offset;
      if (side === 'left') nx = -1;
      if (side === 'right') nx = 1;
      if (side === 'top') ny = -1;
      if (side === 'bottom') ny = 1;
      const norm = Math.hypot(nx, ny) || 1;
      return { x: rect.cx + rect.width / 2 * nx / norm, y: rect.cy + rect.height / 2 * ny / norm };
    }
    if (side === 'left') return { x: rect.left, y: rect.top + rect.height * r };
    if (side === 'right') return { x: rect.right, y: rect.top + rect.height * r };
    if (side === 'top') return { x: rect.left + rect.width * r, y: rect.top };
    if (side === 'bottom') return { x: rect.left + rect.width * r, y: rect.bottom };
    return { x: rect.cx, y: rect.cy };
  }

  function pathLength(points) {
    let total = 0;
    for (let i = 0; i + 1 < points.length; i += 1) {
      total += Math.hypot(points[i + 1].x - points[i].x, points[i + 1].y - points[i].y);
    }
    return total;
  }

  // Score shared collinear lengths so separate connections can choose their
  // own tracks. Crossings do not contribute: a crossing remains distinguishable
  // whereas a shared segment makes independent connections look like one wire.
  function sharedRouteLength(points, previousRoutes, terminalAllowance = 0) {
    let shared = 0;
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1], b = points[i];
      const horizontal = Math.abs(a.y - b.y) < 0.5;
      for (const route of previousRoutes) {
        for (let j = 1; j < route.length; j += 1) {
          const c = route[j - 1], d = route[j];
          const parallel = horizontal ? Math.abs(c.y - d.y) < 0.5 && Math.abs(a.y - c.y) < ROUTE_TRACK_CLEARANCE
            : Math.abs(c.x - d.x) < 0.5 && Math.abs(a.x - c.x) < ROUTE_TRACK_CLEARANCE;
          if (!parallel) continue;
          const coord = (p) => horizontal ? p.x : p.y;
          const lo = Math.max(Math.min(coord(a), coord(b)), Math.min(coord(c), coord(d)));
          const hi = Math.min(Math.max(coord(a), coord(b)), Math.max(coord(c), coord(d)));
          let length = Math.max(0, hi - lo);
          if (length && terminalAllowance > 0 && route.length) for (const endpoint of [points[0], points[points.length - 1]]) {
            const matches = [route[0], route[route.length - 1]].some((p) => Math.hypot(endpoint.x - p.x, endpoint.y - p.y) < 0.001);
            const aligned = horizontal ? Math.abs(endpoint.y - a.y) < 0.001 : Math.abs(endpoint.x - a.x) < 0.001;
            if (matches && aligned) length -= Math.max(0, Math.min(hi, coord(endpoint) + terminalAllowance) - Math.max(lo, coord(endpoint) - terminalAllowance));
          }
          shared += Math.max(0, length);
        }
      }
    }
    return shared;
  }

  function crossingRouteCount(points, previousRoutes, manualOnly = true) {
    let count = 0;
    const samePoint = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) < 0.001;
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1], b = points[i];
      const horizontal = Math.abs(a.y - b.y) < 0.5;
      for (const route of previousRoutes) {
        if (manualOnly && !route.isManualRoute) continue;
        for (let j = 1; j < route.length; j += 1) {
        const c = route[j - 1], d = route[j];
        const otherHorizontal = Math.abs(c.y - d.y) < 0.5;
        if (horizontal === otherHorizontal) continue;
        const h0 = horizontal ? a : c, h1 = horizontal ? b : d;
        const v0 = horizontal ? c : a, v1 = horizontal ? d : b;
        const x = v0.x, y = h0.y;
        if (x < Math.min(h0.x, h1.x) - 0.001 || x > Math.max(h0.x, h1.x) + 0.001 ||
            y < Math.min(v0.y, v1.y) - 0.001 || y > Math.max(v0.y, v1.y) + 0.001) continue;
        const point = { x, y };
        const sharedTerminal = [points[0], points[points.length - 1]].some((terminal) =>
          Math.hypot(point.x - terminal.x, point.y - terminal.y) <= ROUTE_SHARED_TERMINAL_ALLOWANCE + 0.001 &&
          [route[0], route[route.length - 1]].some((other) => Math.hypot(terminal.x - other.x, terminal.y - other.y) <= ROUTE_SHARED_TERMINAL_ALLOWANCE + 0.001));
          if (!sharedTerminal) count += 1;
        }
      }
    }
    return count;
  }

  // X6's orth router may add bends before/after these vertices, so only the
  // explicitly aligned interior runs are known here. Reserving them is
  // conservative (rounded corners can shorten a run) and does not claim that
  // the complete manual path has been checked.
  function explicitManualRuns(edges) {
    const runs = [];
    for (const edge of edges) {
      if (!usesStoredManualRoute(edge) || !Array.isArray(edge.route.points)) continue;
      const points = edge.route.points;
      for (let i = 1; i < points.length; i += 1) {
        const a = points[i - 1], b = points[i];
        if (![a?.x, a?.y, b?.x, b?.y].every(Number.isFinite)) continue;
        if (Math.abs(a.x - b.x) < 0.001 || Math.abs(a.y - b.y) < 0.001) {
          const run = [a, b];
          run.isManualRoute = true;
          runs.push(run);
        }
      }
    }
    return runs;
  }

  function routeStrokeBoxes(routes, padding = LABEL_GAP + 2) {
    const boxes = [];
    for (const route of routes) {
      if (!Array.isArray(route)) continue;
      for (let i = 1; i < route.length; i += 1) {
        const a = route[i - 1], b = route[i];
        if (![a?.x, a?.y, b?.x, b?.y].every(Number.isFinite)) continue;
        if (Math.abs(a.y - b.y) < 0.5) {
          boxes.push({ left: Math.min(a.x, b.x), right: Math.max(a.x, b.x), top: a.y - padding, bottom: a.y + padding });
        } else if (Math.abs(a.x - b.x) < 0.5) {
          boxes.push({ left: a.x - padding, right: a.x + padding, top: Math.min(a.y, b.y), bottom: Math.max(a.y, b.y) });
        }
      }
    }
    return boxes;
  }

  function pointAtRatio(points, ratio) {
    const total = pathLength(points);
    if (!total) return points[0] ? { ...points[0] } : null;
    const target = clamp(ratio, 0, 1) * total;
    let walked = 0;
    for (let i = 0; i + 1 < points.length; i += 1) {
      const length = Math.hypot(points[i + 1].x - points[i].x, points[i + 1].y - points[i].y);
      if (walked + length >= target || i === points.length - 2) {
        const t = length > 0 ? (target - walked) / length : 0;
        return {
          x: points[i].x + (points[i + 1].x - points[i].x) * clamp(t, 0, 1),
          y: points[i].y + (points[i + 1].y - points[i].y) * clamp(t, 0, 1),
        };
      }
      walked += length;
    }
    return { ...points[points.length - 1] };
  }

  // True collinearity test for the *drawn* geometry: an automatic route may keep
  // X6's own router only when start and end anchors already form one axis-aligned
  // segment, because then the router's output and the inspected path are the same
  // line. Any other pair produces explicit bend points instead.
  function isAxisAligned(a, b) {
    return Math.abs(a.x - b.x) < 0.5 || Math.abs(a.y - b.y) < 0.5;
  }

  function simplifyPath(points) {
    const out = [];
    for (const point of points) {
      const last = out[out.length - 1];
      if (last && Math.abs(last.x - point.x) < 0.5 && Math.abs(last.y - point.y) < 0.5) continue;
      out.push(point);
    }
    for (let i = out.length - 2; i > 0; i -= 1) {
      const prev = out[i - 1];
      const next = out[i + 1];
      const collinear =
        (Math.abs(prev.x - out[i].x) < 0.5 && Math.abs(out[i].x - next.x) < 0.5) ||
        (Math.abs(prev.y - out[i].y) < 0.5 && Math.abs(out[i].y - next.y) < 0.5);
      if (collinear) out.splice(i, 1);
    }
    return out;
  }

  // Outward stub kept between a module boundary and the first bend, so the first
  // and last leg stay orthogonal to the side the connection leaves/enters.
  const ROUTE_STUB = 14;

  function sideNormal(side) {
    if (side === 'right') return { x: 1, y: 0 };
    if (side === 'left') return { x: -1, y: 0 };
    if (side === 'bottom') return { x: 0, y: 1 };
    return { x: 0, y: -1 };
  }

  function stubFrom(anchor, side) {
    const normal = sideNormal(side);
    return { x: anchor.x + normal.x * ROUTE_STUB, y: anchor.y + normal.y * ROUTE_STUB };
  }

  // Natural sides for the pair, most readable first. These are only a preference:
  // an explicitly declared endpoint side always wins.
  function naturalSides(from, to) {
    const toTheRight = from.cx <= to.cx;
    const down = from.cy <= to.cy;
    const startFirst = toTheRight ? ['right', 'left'] : ['left', 'right'];
    const endFirst = toTheRight ? ['left', 'right'] : ['right', 'left'];
    const vertical = down ? ['bottom', 'top'] : ['top', 'bottom'];
    return {
      start: [...startFirst, ...vertical],
      end: [...endFirst, ...vertical],
    };
  }

  function samePolyline(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    return a.every((point, index) => Math.abs(point.x - b[index].x) < 0.5
      && Math.abs(point.y - b[index].y) < 0.5);
  }

  // A side's normal points away from the module. A route is only valid when its
  // first leg leaves along that normal and its last leg arrives from the facing
  // outward half-plane. Axis alignment alone proves neither condition: a bottom
  // anchor and a left anchor can share an x, yet the direct vertical segment
  // would arrive at the left side tangentially (and leave/enter semantics would
  // be lost if X6's own router re-derived the path).
  function normalLegMatches(from, to, normal) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    if (normal.x) {
      return Math.abs(dx) >= 0.5 && Math.abs(dy) < 0.5 && dx * normal.x > 0;
    }
    return Math.abs(dy) >= 0.5 && Math.abs(dx) < 0.5 && dy * normal.y > 0;
  }

  function routeRespectsSides(points, startSide, endSide) {
    if (!Array.isArray(points) || points.length < 2) return false;
    const start = points[0];
    const afterStart = points[1];
    const beforeEnd = points[points.length - 2];
    const end = points[points.length - 1];
    const startNormal = sideNormal(startSide);
    const endNormal = sideNormal(endSide);
    if (!normalLegMatches(start, afterStart, startNormal)) return false;
    // Approach the end anchor from the side its normal points away from.
    return normalLegMatches(beforeEnd, end, { x: -endNormal.x, y: -endNormal.y });
  }

  // Endpoint bodies are not clearance obstacles (their anchors sit on the
  // boundary), but a route must not turn back through them either. Shrink the
  // body slightly so a leg that only touches the boundary still counts as clear.
  function routeCrossesBody(points, rect, inset = 1) {
    if (rect.shape === 'ellipse') {
      const rx = rect.width / 2 - inset, ry = rect.height / 2 - inset;
      if (rx <= 0 || ry <= 0) return false;
      for (let i = 1; i < points.length; i += 1) {
        const a = points[i - 1], b = points[i];
        if (Math.abs(a.y - b.y) < 0.5) {
          const ny = (a.y - rect.cy) / ry;
          if (Math.abs(ny) >= 1) continue;
          const extent = rx * Math.sqrt(Math.max(0, 1 - ny * ny));
          if (Math.max(Math.min(a.x, b.x), rect.cx - extent + 0.001) <
              Math.min(Math.max(a.x, b.x), rect.cx + extent - 0.001)) return true;
        } else if (Math.abs(a.x - b.x) < 0.5) {
          const nx = (a.x - rect.cx) / rx;
          if (Math.abs(nx) >= 1) continue;
          const extent = ry * Math.sqrt(Math.max(0, 1 - nx * nx));
          if (Math.max(Math.min(a.y, b.y), rect.cy - extent + 0.001) <
              Math.min(Math.max(a.y, b.y), rect.cy + extent - 0.001)) return true;
        }
      }
      return false;
    }
    const inner = {
      left: rect.left + inset,
      top: rect.top + inset,
      right: rect.right - inset,
      bottom: rect.bottom - inset,
    };
    if (inner.right <= inner.left || inner.bottom <= inner.top) return false;
    return polylineHitsRect(points, inner);
  }

  // Build every concrete route for a specific side pair. Each returned polyline
  // starts/ends exactly on the anchors computed from the declared side and ratio,
  // every leg is axis aligned, and the first/last legs leave/enter along the two
  // side normals. Candidates that fail a normal or that cross either endpoint
  // body are discarded instead of being misclassified as a safe straight line.
  //   [anchor, stub, ...middle..., stub, anchor]
  // Both a direct stub-to-stub run and a lattice detour are offered; the caller
  // scores them, so a direct run that is orthogonal but blocked never wins over a
  // free detour.
  function routesForSides(from, to, startSide, startRatio, endSide, endRatio, obstacles, occupied = []) {
    const routes = [];
    const a = anchorOn(from, startSide, startRatio);
    const b = anchorOn(to, endSide, endRatio);
    const meta = { startSide, startRatio, endSide, endRatio };
    let bodyBlocked = null;
    const push = (points, straight) => {
      const clean = simplifyPath(points);
      if (clean.length < 2) return;
      // Every leg must be orthogonal and the endpoint normals must be honoured.
      if (!clean.every((point, index) => index === 0 || isAxisAligned(clean[index - 1], point))) return;
      if (!routeRespectsSides(clean, startSide, endSide)) return;
      if (routeCrossesBody(clean, from) || routeCrossesBody(clean, to)) {
        // Remember one normal-respecting candidate that turns back through its
        // own module. It is only used as an explicit degradation when no clean
        // candidate exists, so clear=false stays truthful.
        if (!bodyBlocked) bodyBlocked = clean;
        return;
      }
      if (routes.some((route) => samePolyline(route.points, clean))) return;
      routes.push({ ...meta, points: clean, straight: clean.length === 2 && straight });
    };
    // A direct anchor-to-anchor segment is only a valid straight route when it
    // also satisfies both side normals (opposite, correctly facing sides). An
    // axis-aligned pair with incompatible normals needs an explicit elbow, so it
    // must not take the old early-return "straight" shortcut.
    if (isAxisAligned(a, b)) push([a, b], true);
    const stubA = stubFrom(a, startSide);
    const stubB = stubFrom(b, endSide);
    // Direct stub-to-stub run when both stubs are already aligned.
    if (isAxisAligned(stubA, stubB)) push([a, stubA, stubB, b]);
    // The two orthogonal dog-legs between the stubs.
    for (const middlePoint of [
      { x: stubB.x, y: stubA.y },
      { x: stubA.x, y: stubB.y },
    ]) {
      push([a, stubA, middlePoint, stubB, b]);
    }
    // Detour around obstacles between the two stubs. The endpoint bodies join the
    // lattice (uninflated, because the stub already keeps the normal gap) so the
    // middle path can never come back through its own module.
    const middle = latticeRoute(stubA, stubB, [...obstacles, from, to], occupied);
    if (middle && middle.length >= 2) push([a, ...middle, b]);
    if (!routes.length && bodyBlocked) {
      routes.push({ ...meta, points: bodyBlocked, straight: false, bodyConflict: true });
    }
    return routes;
  }

  function uniqueAxis(values) {
    const sorted = [...values].sort((p, q) => p - q);
    const out = [];
    for (const value of sorted) {
      if (out.length && Math.abs(out[out.length - 1] - value) < 0.75) continue;
      out.push(value);
    }
    return out;
  }

  // General orthogonal path search on a visibility lattice built from every
  // obstacle edge: this cannot run out of candidates the way a fixed list can.
  // Returns a bend-minimal axis-aligned polyline that touches no obstacle, or
  // null when the lattice offers no route at all.
  function latticeRoute(start, end, obstacles, occupied = []) {
    const EPS = 0.6;
    const laneGap = 12;
    const xs = uniqueAxis([start.x, end.x, ...obstacles.flatMap((rect) => [rect.left - EPS, rect.right + EPS]), ...occupied.flatMap((route) => route.flatMap((p) => [p.x - laneGap, p.x + laneGap]))]);
    const ys = uniqueAxis([start.y, end.y, ...obstacles.flatMap((rect) => [rect.top - EPS, rect.bottom + EPS]), ...occupied.flatMap((route) => route.flatMap((p) => [p.y - laneGap, p.y + laneGap]))]);
    const pointInObstacle = (point) => obstacles.some((rect) => point.x > rect.left + 0.01 && point.x < rect.right - 0.01
      && point.y > rect.top + 0.01 && point.y < rect.bottom - 0.01);
    const clear = (p, q) => !obstacles.some((rect) => segmentHitsRect(p, q, rect));

    const indexOf = (xi, yi) => `${xi}#${yi}`;
    const nodePoint = (xi, yi) => ({ x: xs[xi], y: ys[yi] });
    const startXi = xs.findIndex((value) => Math.abs(value - start.x) < 0.75);
    const startYi = ys.findIndex((value) => Math.abs(value - start.y) < 0.75);
    const endXi = xs.findIndex((value) => Math.abs(value - end.x) < 0.75);
    const endYi = ys.findIndex((value) => Math.abs(value - end.y) < 0.75);
    if (startXi < 0 || startYi < 0 || endXi < 0 || endYi < 0) return null;
    if (pointInObstacle(start) || pointInObstacle(end)) return null;

    const startId = indexOf(startXi, startYi);
    const endId = indexOf(endXi, endYi);
    if (startId === endId) return [{ x: start.x, y: start.y }, { x: end.x, y: end.y }];

    // Direction-aware Dijkstra: 1 = horizontal, 2 = vertical, 0 = start.
    const dist = new Map();
    const prev = new Map();
    const open = [];
    const key = (id, dir) => `${id}|${dir}`;
    dist.set(key(startId, 0), 0);
    const pushOpen = (item) => {
      open.push(item);
      let i = open.length - 1;
      while (i > 0) {
        const parent = Math.floor((i - 1) / 2);
        if (open[parent].cost <= item.cost) break;
        open[i] = open[parent]; i = parent;
      }
      open[i] = item;
    };
    const popOpen = () => {
      const first = open[0], last = open.pop();
      if (open.length) {
        let i = 0;
        while (i * 2 + 1 < open.length) {
          let child = i * 2 + 1;
          if (child + 1 < open.length && open[child + 1].cost < open[child].cost) child += 1;
          if (open[child].cost >= last.cost) break;
          open[i] = open[child]; i = child;
        }
        open[i] = last;
      }
      return first;
    };
    pushOpen({ id: startId, dir: 0, cost: 0 });

    const relax = (id, dir, cost, fromKey) => {
      const k = key(id, dir);
      const current = dist.has(k) ? dist.get(k) : Number.POSITIVE_INFINITY;
      if (cost < current) {
        dist.set(k, cost);
        prev.set(k, fromKey);
        pushOpen({ id, dir, cost });
      }
    };

    while (open.length) {
      const current = popOpen();
      if (current.cost !== dist.get(key(current.id, current.dir))) continue;
      if (current.id === endId) {
        // Reconstruct the node sequence.
        let walkKey = key(current.id, current.dir);
        const ids = [];
        while (walkKey) {
          ids.unshift(walkKey.split('|')[0]);
          walkKey = prev.get(walkKey);
        }
        const idsOnly = ids.filter((id, index) => index === 0 || id !== ids[index - 1]);
        const points = idsOnly.map((id) => {
          const [xi, yi] = id.split('#').map(Number);
          return nodePoint(xi, yi);
        });
        points[0] = { x: start.x, y: start.y };
        points[points.length - 1] = { x: end.x, y: end.y };
        return simplifyPath(points);
      }
      const [xi, yi] = current.id.split('#').map(Number);
      const here = nodePoint(xi, yi);
      const horizontal = [];
      if (xi > 0) horizontal.push(xi - 1);
      if (xi + 1 < xs.length) horizontal.push(xi + 1);
      for (const nextXi of horizontal) {
        const nextPoint = nodePoint(nextXi, yi);
        const nextId = indexOf(nextXi, yi);
        if (pointInObstacle(nextPoint) || !clear(here, nextPoint)) continue;
        const length = Math.abs(nextPoint.x - here.x);
        const bend = current.dir === 0 || current.dir === 1 ? 0 : ROUTE_BEND_COST;
        if (sharedRouteLength([here, nextPoint], occupied) > 0.001) continue;
        relax(nextId, 1, current.cost + length + bend, key(current.id, current.dir));
      }
      const vertical = [];
      if (yi > 0) vertical.push(yi - 1);
      if (yi + 1 < ys.length) vertical.push(yi + 1);
      for (const nextYi of vertical) {
        const nextPoint = nodePoint(xi, nextYi);
        const nextId = indexOf(xi, nextYi);
        if (pointInObstacle(nextPoint) || !clear(here, nextPoint)) continue;
        const length = Math.abs(nextPoint.y - here.y);
        const bend = current.dir === 0 || current.dir === 2 ? 0 : ROUTE_BEND_COST;
        if (sharedRouteLength([here, nextPoint], occupied) > 0.001) continue;
        relax(nextId, 2, current.cost + length + bend, key(current.id, current.dir));
      }
    }
    return null;
  }

  // Label boxes are chosen along the *drawn* polyline: prefer the midpoint, then
  // points further along, and only accept a box that clears every non-endpoint
  // module. The returned ratio is the same fraction of the same polyline X6 uses,
  // so the rendered label sits exactly where the clearance test was made.
  function chooseLabelAnchor(points, text, obstacles) {
    if (!text) return null;
    const width = Math.max(28, text.length * 5.4 + 12);
    const total = pathLength(points);
    if (!total) return null;
    const ratioSet = new Set([0.5, 0.35, 0.65, 0.25, 0.75, 0.15, 0.85, 0.1, 0.9]);
    const ratioStep = Math.max(12, Math.min(28, width / 2));
    for (let distance = ratioStep; distance < total / 2; distance += ratioStep) {
      ratioSet.add(0.5 - distance / total);
      ratioSet.add(0.5 + distance / total);
    }
    const ratios = [...ratioSet].filter((ratio) => ratio > 0 && ratio < 1)
      .sort((a, b) => Math.abs(a - 0.5) - Math.abs(b - 0.5));
    let fallback = null;
    for (const offset of [{ x: 0, y: 0 }, { x: 0, y: -18 }, { x: 0, y: 18 }, { x: 0, y: -36 }, { x: 0, y: 36 }, { x: -36, y: 0 }, { x: 36, y: 0 }, { x: 0, y: -54 }, { x: 0, y: 54 }, { x: 0, y: -72 }, { x: 0, y: 72 }, { x: -72, y: 0 }, { x: 72, y: 0 }, { x: 0, y: -90 }, { x: 0, y: 90 }]) {
      for (const ratio of ratios) {
        const point = pointAtRatio(points, ratio);
        const x = point.x + offset.x, y = point.y + offset.y;
        const box = {
          left: x - width / 2 - LABEL_GAP, top: y - LABEL_HEIGHT / 2 - LABEL_GAP,
          right: x + width / 2 + LABEL_GAP, bottom: y + LABEL_HEIGHT / 2 + LABEL_GAP,
        };
        const clear = obstacles.every((rect) => !(box.left < rect.right && box.right > rect.left && box.top < rect.bottom && box.bottom > rect.top));
        const candidate = { x, y, ratio, offset, width, height: LABEL_HEIGHT, clear };
        if (clear) return candidate;
        if (!fallback) fallback = candidate;
      }
    }
    return fallback;
  }

  class CanvasAdapter {
    constructor(container, options = {}) {
      if (!container) throw new Error('CanvasAdapter requires a container');
      this.container = container;
      this.readOnly = Boolean(options.readOnly);
      this.callbacks = options.callbacks || {};
      this.graph = null;
      this.syncing = false;
      this.writable = !this.readOnly;
      this.levelId = null;
      this.nodeData = new Map();
      this.edgeData = new Map();
      this.pendingMoves = new Map();
      this.pendingEdges = new Set();
      // Automatic routes whose existing vertices X6 translated along with a
      // dragged node. Their geometry is stale, so they are re-planned from the
      // live cells instead of being persisted as if the user had authored them.
      this.translatedEdges = new Set();
      this.pointerDown = false;
      this.gestureActive = false;
      this.hoverTimer = null;
      this.hoverTarget = null;
      this.hoverSuspended = false;
      this.inlineEditor = null;
      this.connectMode = false;
      this.connectSourceObjectId = null;
      this.rightInset = 0;
      this.leftInset = 0;
      // Published so the workbench can phrase its "readable scale" guidance
      // with the same threshold the adapter enforces, instead of duplicating a
      // second constant that could drift.
      this.readableScale = READABLE_SCALE;
      this._alignmentGuides = null;
      this._lastNodeClick = null;
      this._doubleHandled = null;
      this.sourceKey = null;
      this._destroyed = false;
      this._syncEpoch = 0;
      this._lastViewport = null;
      this._viewportTimer = null;
      this._tempEdges = new Set();
      this._tempGesture = null;
      this._gestureStart = null;
      this._activationPairs = {};
      this._activationTimers = {};
      this._lastPointer = null;
      this._onDocumentMouseUp = () => this._documentMouseUp();
      this.host = container.parentElement || container;
      this._onHostClick = (event) => this._handleHostClick(event);
      this._onHostDblClick = (event) => this._handleHostDblClick(event);
      this._lastHostClick = null;
      this._onDocumentMouseDown = (event) => {
        this.pointerDown = true;
        this._lastPointer = { clientX: event.clientX, clientY: event.clientY };
        this._gestureStart = { clientX: event.clientX, clientY: event.clientY };
        if (!this._tempEdges.size) this._tempGesture = null;
      };
      this._onDocumentMouseMove = (event) => {
        if (event && Number.isFinite(event.clientX)) this._lastPointer = { clientX: event.clientX, clientY: event.clientY };
        // A magnet mousedown immediately creates a preview edge in X6 even
        // when the user only intends to click. The wire (and cancelling a
        // pending two-click source) must start on real pointer movement, not
        // on the click itself.
        if (this.pointerDown && this._tempGesture && !this._tempGesture.announced &&
          this._movedFromGestureStart()) {
          this._announceConnecting();
        }
      };
      this.mount();
    }

    mount() {
      const Graph = X6.Graph;
      const Selection = X6.Selection;
      const Transform = X6.Transform;
      const self = this;
      this.graph = new Graph({
        container: this.container,
        autoResize: true,
        width: this.container.clientWidth || 900,
        height: this.container.clientHeight || 600,
        grid: { visible: true, size: 10, type: 'dot', args: { color: '#d7dbe3' } },
        background: { color: 'transparent' },
        panning: { enabled: true, modifiers: 'space', eventTypes: ['leftMouseDown', 'rightMouseDown'] },
        mousewheel: { enabled: true, modifiers: null, minScale: 0.25, maxScale: 2.4, zoomAtMousePosition: true, factor: 1.12 },
        // X6 invokes this hook with `this` bound to the graph and the cell view
        // as the first (only) argument, so it must not be written as
        // (graph, view). Boundary references are context drawings for modules
        // that belong to another level: they must not be dragged, wired or
        // deleted here, so the affordance is disabled per cell instead of
        // leaving a shape that looks editable but silently rejects the gesture.
        interacting: function interactingForCell(view) {
          const cell = view && view.cell;
          const data = cell && typeof cell.getData === 'function' ? cell.getData() : null;
          const boundary = Boolean(data && data.external);
          return {
            // Connect mode is a drawing mode: dragging a shape must pull a wire,
            // not move the shape. Select mode keeps ordinary direct manipulation.
            nodeMovable: !boundary && self.writable && !self.readOnly && !self.connectMode,
            edgeMovable: false,
            arrowheadMovable: self.writable && !self.readOnly,
            vertexMovable: self.writable && !self.readOnly,
            vertexAddable: self.writable && !self.readOnly,
            vertexDeletable: self.writable && !self.readOnly,
            magnetConnectable: !boundary && self.writable && !self.readOnly,
            toolsAddable: self.writable && !self.readOnly,
          };
        },
        connecting: {
          snap: { radius: 28 },
          allowBlank: false,
          allowLoop: false,
          allowNode: true,
          allowEdge: false,
          allowPort: true,
          allowMulti: true,
          highlight: true,
          anchor: 'center',
          connectionPoint: 'boundary',
          router: { name: 'manhattan', args: { padding: 22 } },
          connector: { name: 'rounded', args: { radius: 6 } },
          createEdge: () => this.graph.createEdge({
            shape: 'edge',
            attrs: { line: { stroke: '#2563eb', strokeWidth: 2, strokeDasharray: '4 3', targetMarker: null } },
          }),
          validateMagnet: ({ magnet, e }) => {
            if (!this.writable || this.readOnly || e.button !== 0) return false;
            if (!magnet || !magnet.closest) return false;
            // Side control points always start a connection.
            if (magnet.closest('[port]')) return true;
            // In Connect mode the shape body itself is a magnet, so a user can
            // draw from anywhere on the shape instead of hunting a 9px dot.
            if (this.connectMode && magnet.closest('.x6-node')) return true;
            return false;
          },
          validateConnection: ({ sourceCell, targetCell }) => {
            if (!this.writable || this.readOnly) return false;
            if (!sourceCell || !targetCell) return false;
            return sourceCell.id !== targetCell.id;
          },
          validateEdge: ({ edge }) => {
            const source = edge.getSourceCellId();
            const target = edge.getTargetCellId();
            return Boolean(source && target && source !== target);
          },
        },
      });
      // Keep the visible 10px dot grid, but do not hard-snap dragged nodes to
      // it: Visio-style alignment guides provide the light, intentional snap.
      this.graph.getGridSize = () => 1;
      if (Selection) {
        this.graph.use(new Selection({
          enabled: true,
          multiple: true,
          // Shift/Ctrl-click extends the selection; a plain click replaces it.
          multipleSelectionModifiers: ['shift', 'ctrl', 'meta'],
          rubberband: true,
          strict: false,
          movable: true,
          showNodeSelectionBox: true,
          showEdgeSelectionBox: true,
          pointerEvents: 'none',
          selectNodeOnMoved: true,
          selectEdgeOnMoved: true,
          // Boundary references are context drawings, not modules of this level,
          // so they never take part in a selection (and therefore cannot be
          // deleted, aligned, duplicated or opened from the keyboard shortcuts).
          filter: (cell) => {
            if (!cell) return false;
            return !isBoundaryCell(cell);
          },
        }));
      }
      if (Transform) {
        // X6 resolves function-valued resizing options per cell. Boundary
        // references are derived context drawings and cannot be resized, so do
        // not create Transform handles for them. Structural modules retain the
        // normal handles used by the canvas editor.
        this.graph.use(new Transform({
          resizing: {
            enabled: (cell) => !isBoundaryCell(cell),
            minWidth: 40,
            minHeight: 24,
            orthogonal: false,
          },
          rotating: false,
        }));
      }
      this._wireGraphEvents();
      this._wireThemeObserver();
      document.addEventListener('mousedown', this._onDocumentMouseDown, true);
      document.addEventListener('mousemove', this._onDocumentMouseMove, true);
      // Bubble phase: X6 applies the final resize/translate on mouseup before
      // Airtl reads the resulting geometry and submits one transaction.
      document.addEventListener('mouseup', this._onDocumentMouseUp, false);
      this.container.addEventListener('click', this._onHostClick, true);
      this.host.addEventListener('dblclick', this._onHostDblClick, true);
      if (this.readOnly) this.setWritable(false);
    }

    _call(name, payload) {
      const fn = this.callbacks[name];
      if (typeof fn === 'function') {
        try { fn(payload); } catch (error) { this._status(`Canvas callback failed: ${error.message}`, 'error'); }
      }
    }

    _status(text, kind) {
      this._call('onStatus', { text, kind });
    }

    _wireGraphEvents() {
      const graph = this.graph;
      const self = this;

      graph.on('blank:mousedown', () => {
        this.pointerDown = true;
        this.gestureActive = true;
        this._hideHover();
        this._clearAlignmentGuides();
      });
      graph.on('blank:click', ({ e, x, y }) => {
        this._lastNodeClick = null;
        if (this.readOnly) return;
        // Thin connection lines are hard to hit. A click close to a line
        // selects that connection instead of clearing the selection, and
        // overlapping lines open the disambiguation chooser.
        if (!this.connectMode && Number.isFinite(x) && Number.isFinite(y)) {
          const near = this.edgesNear({ x, y }, 9);
          if (near.length) {
            const nearest = this._nearestEdgeAt({ x, y }, 9) || { cellId: near[0].key };
            this._selectEdgeCell(nearest.cellId);
            if (near.length > 1) {
              const rect = this.container.getBoundingClientRect();
              this._call('onAmbiguousConnections', {
                connectionIds: near.map((item) => item.connectionId),
                labels: near.map((item) => item.label || item.connectionId),
                position: {
                  x: Number.isFinite(e?.clientX) ? e.clientX - rect.left : x,
                  y: Number.isFinite(e?.clientY) ? e.clientY - rect.top : y,
                },
              });
            }
            return;
          }
        }
        // A blank click is the user explicitly cancelling; selection-plugin
        // churn (for example deselecting on mousedown) must not cancel a
        // pending two-click connection source.
        this._call('onSelection', { selection: null, source: 'blank' });
      });
      graph.on('node:click', ({ node, e }) => {
        // A magnet click dispatches both node:magnet:click and node:click for
        // the same physical click. Both handlers must not run the intent twice
        // (the second would toggle the pending source back off).
        this._activateOnce(node, 'click', 'node', () => this._activateNode(node, e));
      });
      // A magnet (port, or the shape body while Connect is active) reports a
      // magnet click instead of a node click; both must reach the same intent.
      graph.on('node:magnet:click', ({ node, e }) => {
        this._activateOnce(node, 'click', 'magnet', () => this._activateNode(node, e));
      });
      graph.on('node:dblclick', ({ node, e }) => {
        this._activateOnce(node, 'dblclick', 'node', () => this._activateNodeDouble(node, e));
      });
      graph.on('node:magnet:dblclick', ({ node, e }) => {
        this._activateOnce(node, 'dblclick', 'magnet', () => this._activateNodeDouble(node, e));
      });
      graph.on('edge:dblclick', ({ edge, e }) => {
        if (this.readOnly || !edge) return;
        this.startLabelEditor(edge, e);
      });
      graph.on('node:contextmenu', ({ node, e }) => {
        if (this.readOnly || !node) return;
        if (e && e.preventDefault) e.preventDefault();
        const info = this.nodeData.get(node.id);
        if (!info || info.external) return;
        this._call('onContextMenu', {
          kind: 'object',
          objectId: info.objectId,
          clientX: e?.clientX || 0,
          clientY: e?.clientY || 0,
        });
      });
      graph.on('edge:contextmenu', ({ edge, e }) => {
        if (this.readOnly || !edge) return;
        if (e && e.preventDefault) e.preventDefault();
        const info = this.edgeData.get(edge.id);
        if (!info) return;
        this._call('onContextMenu', {
          kind: 'connection',
          connectionId: info.connectionId,
          clientX: e?.clientX || 0,
          clientY: e?.clientY || 0,
        });
      });
      graph.on('blank:contextmenu', ({ e }) => {
        if (e && e.preventDefault) e.preventDefault();
        // The blank-canvas menu needs the pointer position so a paste can land
        // where the user right-clicked instead of at a fixed offset.
        this._call('onContextMenu', {
          kind: 'blank',
          clientX: e?.clientX || 0,
          clientY: e?.clientY || 0,
        });
      });
      graph.on('edge:click', ({ edge, e, x, y }) => {
        if (this.readOnly || !edge) return;
        const local = { x, y };
        const candidates = this.edgesNear(local, 10);
        if (candidates.length > 1) {
          const rect = this.container.getBoundingClientRect();
          this._call('onAmbiguousConnections', {
            connectionIds: candidates.map((item) => item.connectionId),
            labels: candidates.map((item) => item.label || item.connectionId),
            position: { x: (e?.clientX || 0) - rect.left, y: (e?.clientY || 0) - rect.top },
          });
        }
        this._emitSelection();
      });
      graph.on('edge:mouseenter', ({ edge, e }) => {
        if (this.pointerDown || this.gestureActive) return;
        const info = this.edgeData.get(edge.id);
        if (!info) return;
        this._scheduleHover({ kind: 'connection', id: info.connectionId }, e);
      });
      graph.on('edge:mouseleave', () => this._hideHover());
      graph.on('node:mouseenter', ({ node, e }) => {
        if (this.pointerDown || this.gestureActive) return;
        const info = this.nodeData.get(node.id);
        if (!info || info.external) return;
        this._scheduleHover({ kind: 'object', id: info.objectId }, e);
      });
      graph.on('node:mousemove', ({ node, e }) => {
        if (this.pointerDown || this.gestureActive) return;
        const info = this.nodeData.get(node.id);
        if (!info || info.external) return;
        if (!this.hoverTimer && this.hoverTarget && this.hoverTarget.id === info.objectId) return;
        this._scheduleHover({ kind: 'object', id: info.objectId }, e);
      });
      graph.on('node:mouseleave', () => this._hideHover());

      graph.on('node:change:position', ({ node, options }) => {
        if (this.syncing || this.readOnly || !this.writable) return;
        if (options && (options.ui === false || options.silent)) return;
        this._queueGeometry(node);
      });
      graph.on('node:change:size', ({ node, options }) => {
        if (this.syncing || this.readOnly || !this.writable) return;
        if (options && (options.ui === false || options.silent)) return;
        this._queueGeometry(node);
      });
      // Programmatic re-projection (sync) also moves cells. Those moves must not
      // be mistaken for a user drag: a stale gestureActive flag suppressed every
      // later hover until another mousedown/mouseup happened, which looked like
      // "hover shows nothing while Details is open".
      graph.on('node:move', () => {
        if (this.syncing) return;
        this.gestureActive = true;
        this._hideHover();
      });
      graph.on('node:moving', ({ node }) => {
        if (this.syncing) return;
        this.gestureActive = true;
        this._hideHover();
        this._applyAlignmentGuides(node);
      });
      graph.on('node:moved', () => {
        if (this.syncing) return;
        this.gestureActive = true;
        this._clearAlignmentGuides();
      });
      graph.on('node:resizing', () => {
        if (this.syncing) return;
        this.gestureActive = true;
        this._hideHover();
        this._clearAlignmentGuides();
      });

      graph.on('edge:change:vertices', ({ edge, options }) => {
        if (this.syncing || this.readOnly || !this.writable) return;
        if (options && (options.ui === false || options.silent)) return;
        // X6's selection plugin translates an edge's existing vertices together
        // with the node a user drags (options.translateBy names that node). For
        // an automatic route those are the *old* bends moved by the drag delta,
        // not a user-authored path: persisting them as a manual route freezes a
        // stale detour whose vertical leg can cross a module the endpoint has
        // been dragged next to. Automatic routes therefore stay automatic and are
        // re-planned from the new geometry when the projection arrives. A
        // genuinely manual route keeps following its node (that is the user's
        // chosen shape).
        const translated = Boolean(options && options.translateBy);
        const info = this.edgeData.get(edge.id);
        if (translated && (!info || !usesStoredManualRoute(info))) {
          this.translatedEdges.add(edge.id);
          return;
        }
        this.pendingEdges.add(edge.id);
      });
      graph.on('edge:added', ({ edge }) => {
        if (edge && !this.edgeData.has(edge.id) && !edge.getTargetCellId()) {
          this._tempEdges.add(edge.id);
          if (!this._tempGesture) this._tempGesture = { start: this._gestureStart, announced: false };
          // With the default magnet threshold X6 adds the preview edge on
          // mousedown; with an on-leave threshold it appears after movement.
          if (this.pointerDown && !this._tempGesture.announced && this._movedFromGestureStart()) this._announceConnecting();
        }
      });
      graph.on('edge:removed', ({ edge }) => {
        if (!edge) return;
        if (this._tempEdges.delete(edge.id)) {
          const wasDragging = Boolean(this._tempGesture && this._tempGesture.announced);
          this._tempGesture = null;
          // A click that never moved is not a cancelled wire: the following
          // magnet click still starts/completes the two-click connection.
          if (wasDragging) {
            // A deliberate Escape is a user cancel, not a failure; only an
            // unintended drop (release over empty canvas) reports a problem.
            // The reason travels with the event so the host owns the wording.
            this._call('onConnectingChange', {
              active: false,
              reason: this._suppressWireStatus ? 'user-cancel' : 'invalid-target',
            });
          }
        }
      });
      graph.on('edge:connected', (args) => {
        if (this.syncing || this.readOnly || !this.writable) return;
        this._onEdgeConnected(args);
      });
      graph.on('edge:mouseenter', ({ edge }) => {
        if (this.readOnly || !this.writable) return;
        this._attachEdgeTools(edge);
      });
      graph.on('edge:mouseleave', ({ edge }) => {
        if (!edge) return;
        try { edge.removeTools(); } catch {}
      });
      graph.on('edge:selected', ({ edge }) => { if (edge) this._attachEdgeTools(edge); });
      graph.on('edge:unselected', ({ edge }) => { if (edge) { try { edge.removeTools(); } catch {} } });
      graph.on('selection:changed', () => {
        if (this._selectedCellCount() > 1) this._hideHover();
        if (!this.syncing) this._emitSelection();
      });
      graph.on('scale', () => { this._clearAlignmentGuides(); this._queueViewport(); });
      graph.on('translate', () => { this._clearAlignmentGuides(); this._queueViewport(); });
    }

    _isDarkTheme() {
      return isDarkCanvasTheme(this.container?.ownerDocument || document);
    }

    _wireThemeObserver() {
      const doc = this.container?.ownerDocument || (typeof document !== 'undefined' ? document : null);
      const Observer = doc?.defaultView?.MutationObserver || global.MutationObserver;
      if (!doc || typeof Observer !== 'function') return;
      this._lastDarkTheme = this._isDarkTheme();
      this._themeObserver = new Observer(() => {
        if (this._destroyed) return;
        const next = this._isDarkTheme();
        if (next === this._lastDarkTheme) return;
        this._lastDarkTheme = next;
        this.refreshThemeStyles();
      });
      if (doc.body) {
        this._themeObserver.observe(doc.body, {
          attributes: true,
          attributeFilter: ['class', 'style', 'data-vscode-theme-kind'],
        });
      }
      if (doc.documentElement) {
        this._themeObserver.observe(doc.documentElement, {
          attributes: true,
          attributeFilter: ['class', 'style', 'data-vscode-theme-kind'],
        });
      }
    }

    refreshThemeStyles() {
      if (!this.graph) return;
      const dark = this._isDarkTheme();
      this._lastDarkTheme = dark;
      const wasSyncing = this.syncing;
      this.syncing = true;
      try {
        for (const [cellId, info] of this.nodeData) {
          const cell = this.graph.getCellById(cellId);
          if (!cell) continue;
          const style = nodeStyle(info, false, dark);
          cell.attr(style.attrs);
        }
        this._applyConnectSourceHighlight();
      } finally {
        this.syncing = wasSyncing;
      }
    }

    _hostRect() {
      const docBody = this.container?.ownerDocument?.body;
      const host = this.host && this.host !== docBody ? this.host : null;
      const hostRect = host?.getBoundingClientRect?.();
      if (hostRect && Number(hostRect.width) > 0 && Number(hostRect.height) > 0) return hostRect;
      const containerRect = this.container?.getBoundingClientRect?.();
      if (containerRect && Number(containerRect.width) > 0 && Number(containerRect.height) > 0) return containerRect;
      return hostRect || containerRect || {};
    }

    syncSize() {
      if (!this.graph) return null;
      const area = this._visibleArea();
      const width = Math.round(area.width);
      const height = Math.round(area.height);
      if (width > 0 && height > 0 && (this.graph.options.width !== width || this.graph.options.height !== height)) {
        this.graph.resize(width, height);
      }
      return area;
    }

    // Side drawers can cover part of the canvas in compact layout. Keep
    // new/moved shapes inside the still-visible part. Insets are measured by
    // the workbench in CSS pixels.
    setRightInset(px) {
      this.rightInset = Math.max(0, Number(px) || 0);
    }

    setLeftInset(px) {
      this.leftInset = Math.max(0, Number(px) || 0);
    }

    getVisibleLocalBounds() {
      if (!this.graph) return null;
      const rect = this._hostRect();
      if (!rect || !Number.isFinite(rect.width) || rect.width <= 0) return null;
      this.syncSize();
      const leftInset = Math.min(this.leftInset, Math.max(0, rect.width - 40));
      const rightInset = Math.min(this.rightInset, Math.max(0, rect.width - leftInset - 40));
      const topLeft = this.graph.clientToLocal(rect.left + leftInset, rect.top);
      const bottomRight = this.graph.clientToLocal(rect.left + rect.width - rightInset, rect.top + rect.height);
      return {
        left: Math.min(topLeft.x, bottomRight.x),
        top: Math.min(topLeft.y, bottomRight.y),
        right: Math.max(topLeft.x, bottomRight.x),
        bottom: Math.max(topLeft.y, bottomRight.y),
      };
    }

    clampLocalBox(x, y, width, height) {
      const bounds = this.getVisibleLocalBounds();
      if (!bounds) return { x, y };
      return {
        x: Math.min(Math.max(x, bounds.left), Math.max(bounds.left, bounds.right - width)),
        y: Math.min(Math.max(y, bounds.top), Math.max(bounds.top, bounds.bottom - height)),
      };
    }

    ensureObjectVisible(objectId) {
      if (!objectId || !this.graph || (!this.rightInset && !this.leftInset)) return;
      for (const [id, info] of this.nodeData) {
        if (info.objectId !== objectId) continue;
        const cell = this.graph.getCellById(id);
        if (!cell) return;
        const area = this.syncSize();
        if (!area || !area.width) return;
        const bbox = cell.getBBox();
        const matrix = this.graph.matrix();
        const left = matrix.a * bbox.x + matrix.e;
        const right = matrix.a * (bbox.x + bbox.width) + matrix.e;
        const visibleLeft = area.leftInset + 8;
        const visibleRight = area.leftInset + area.visibleWidth - 8;
        const visibleSpan = visibleRight - visibleLeft;
        if (visibleSpan <= 0 || right - left > visibleSpan) return;
        let dx = 0;
        if (left < visibleLeft) dx = visibleLeft - left;
        else if (right > visibleRight) dx = visibleRight - right;
        if (Math.abs(dx) < 0.5) return;
        const allScreen = this.getContentScreenBounds();
        if (allScreen && allScreen.width <= visibleSpan) {
          if (allScreen.left + dx < visibleLeft) dx = visibleLeft - allScreen.left;
          if (allScreen.right + dx > visibleRight) dx = visibleRight - allScreen.right;
        }
        if (Math.abs(dx) < 0.5) return;
        this.graph.translateBy(dx, 0);
        this._queueViewport(true);
        return;
      }
    }

    _ensureAlignmentGuides() {
      if (this._alignmentGuides) return this._alignmentGuides;
      const host = this.container.parentElement;
      if (!host) return null;
      const root = document.createElement('div');
      root.className = 'alignment-guides';
      const vertical = document.createElement('div');
      vertical.className = 'alignment-guide vertical';
      const horizontal = document.createElement('div');
      horizontal.className = 'alignment-guide horizontal';
      root.appendChild(vertical);
      root.appendChild(horizontal);
      host.appendChild(root);
      this._alignmentGuides = { root, vertical, horizontal };
      return this._alignmentGuides;
    }

    _clearAlignmentGuides() {
      const guides = this._alignmentGuides;
      if (!guides) return;
      guides.vertical.classList.remove('visible');
      guides.horizontal.classList.remove('visible');
    }

    _showAlignmentGuide(axis, localPosition) {
      const guides = this._ensureAlignmentGuides();
      if (!guides || !this.graph) return;
      const host = this.container.parentElement;
      const hostRect = host.getBoundingClientRect();
      const point = axis === 'vertical'
        ? this.graph.localToClient(localPosition, 0)
        : this.graph.localToClient(0, localPosition);
      const line = axis === 'vertical' ? guides.vertical : guides.horizontal;
      if (axis === 'vertical') {
        line.style.left = `${point.x - hostRect.left}px`;
        line.style.top = '0';
        line.style.bottom = '0';
      } else {
        line.style.top = `${point.y - hostRect.top}px`;
        line.style.left = '0';
        line.style.right = '0';
      }
      line.classList.add('visible');
    }

    // Light Visio-style alignment: only near-edge/near-centre snapping, no
    // fixed grid snap. Guides exist only while the pointer drags a single node.
    // Centre-to-centre matching is primary on each axis: when an eligible centre
    // pair is within the threshold it is chosen even if an edge-only match is
    // closer, so dragging makes centres line up first. Edge matching remains the
    // fallback when no centre pair is eligible. Both axes stay independent.
    _applyAlignmentGuides(node) {
      if (!this.graph || !node || this.readOnly || !this.writable) return;
      const selection = this.graph.getPlugin('selection');
      const selected = selection ? selection.getSelectedCells() : [];
      if (selected.length > 1) { this._clearAlignmentGuides(); return; }
      const zoom = this.graph.zoom() || 1;
      const threshold = 6 / zoom;
      const bbox = node.getBBox();
      // Anchor order is [start, centre, end]; index 1 is the centre anchor.
      const CENTER = 1;
      const movingX = [bbox.x, bbox.x + bbox.width / 2, bbox.x + bbox.width];
      const movingY = [bbox.y, bbox.y + bbox.height / 2, bbox.y + bbox.height];
      // Per axis, keep the closest centre pair and the closest edge-only pair
      // separately, so a far centre match can still win over a near edge match.
      const closest = { X: { center: null, edge: null }, Y: { center: null, edge: null } };
      const consider = (moving, other, axis) => {
        for (let fromIndex = 0; fromIndex < moving.length; fromIndex += 1) {
          for (let toIndex = 0; toIndex < other.length; toIndex += 1) {
            const from = moving[fromIndex];
            const to = other[toIndex];
            const delta = to - from;
            if (Math.abs(delta) > threshold) continue;
            // Only the anchor pair (centre, centre) is a centre-to-centre match;
            // every other anchor pair is an edge/edge-adjacent fallback.
            const kind = fromIndex === CENTER && toIndex === CENTER ? 'center' : 'edge';
            const best = closest[axis][kind];
            if (!best || Math.abs(delta) < Math.abs(best.delta)) closest[axis][kind] = { delta, line: to };
          }
        }
      };
      for (const [id, info] of this.nodeData) {
        if (id === node.id || info.external) continue;
        const other = this.graph.getCellById(id);
        if (!other) continue;
        const otherBox = other.getBBox();
        consider(movingX, [otherBox.x, otherBox.x + otherBox.width / 2, otherBox.x + otherBox.width], 'X');
        consider(movingY, [otherBox.y, otherBox.y + otherBox.height / 2, otherBox.y + otherBox.height], 'Y');
      }
      const bestX = closest.X.center || closest.X.edge;
      const bestY = closest.Y.center || closest.Y.edge;
      if (!bestX && !bestY) { this._clearAlignmentGuides(); return; }
      const position = node.position();
      const nextX = position.x + (bestX?.delta || 0);
      const nextY = position.y + (bestY?.delta || 0);
      if (bestX || bestY) node.position(nextX, nextY);
      const finalBox = node.getBBox();
      const finalX = [finalBox.x, finalBox.x + finalBox.width / 2, finalBox.x + finalBox.width];
      const finalY = [finalBox.y, finalBox.y + finalBox.height / 2, finalBox.y + finalBox.height];
      const xMatched = bestX && finalX.some((value) => Math.abs(value - bestX.line) <= 0.75);
      const yMatched = bestY && finalY.some((value) => Math.abs(value - bestY.line) <= 0.75);
      this._clearAlignmentGuides();
      if (xMatched) this._showAlignmentGuide('vertical', bestX.line);
      if (yMatched) this._showAlignmentGuide('horizontal', bestY.line);
    }

    _queueGeometry(node) {
      const info = this.nodeData.get(node.id);
      if (!info) return;
      let x = Math.round(node.position().x);
      let y = Math.round(node.position().y);
      const width = Math.round(node.size().width);
      const height = Math.round(node.size().height);
      const clamped = this.clampLocalBox(x, y, width, height);
      if (clamped.x !== x || clamped.y !== y) {
        x = Math.round(clamped.x);
        y = Math.round(clamped.y);
        this.syncing = true;
        try {
          node.position(x, y);
        } finally {
          this.syncing = false;
        }
      }
      this.pendingMoves.set(node.id, {
        objectId: info.objectId,
        x,
        y,
        width,
        height,
      });
    }

    _documentMouseUp() {
      this._clearAlignmentGuides();
      if (this.pointerDown) {
        this.pointerDown = false;
        setTimeout(() => { this.gestureActive = false; }, 0);
      }
      if (this.readOnly || !this.writable) return;
      this._flushGesture();
    }

    _collectMoves() {
      if (!this.pendingMoves.size) return [];
      const moves = [...this.pendingMoves.values()].filter((move) => {
        const info = [...this.nodeData.values()].find((item) => item.objectId === move.objectId);
        if (!info) return false;
        return Math.abs(info.x - move.x) > 0.5 || Math.abs(info.y - move.y) > 0.5 ||
          Math.abs(info.width - move.width) > 0.5 || Math.abs(info.height - move.height) > 0.5;
      });
      this.pendingMoves.clear();
      return moves;
    }

    // Current node geometry as the planner sees it, including positions the
    // user has just dragged (the committed projection may not have arrived yet).
    _liveGeometry() {
      const geometry = new Map();
      for (const [key, info] of this.nodeData) {
        const cell = this.graph.getCellById(key);
        const bbox = cell && cell.getBBox();
        geometry.set(key, bbox
          ? { ...info, x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height }
          : info);
      }
      return geometry;
    }

    // Some X6 builds translate bend vertices without including translateBy in
    // the event options. When a connected auto edge also emitted a vertex
    // change, distinguish that translation from an explicit route edit by
    // comparing it with the old projected route plus the endpoint drag delta.
    _isTranslatedAutoRoute(id, info, cell, movedNodeKeys, liveGeometry) {
      if (!cell) return false;
      const baseline = info._autoPlan || this._planAutoRoute(
        info,
        this.nodeData,
        info.sourceEndpoint?.side || 'auto',
        info.targetEndpoint?.side || 'auto',
      );
      if (!baseline) return false;
      const current = cell.getVertices() || [];
      const original = baseline.vertices || [];
      if (current.length !== original.length) return false;
      const candidates = [info.source, info.target]
        .filter((key, index, all) => all.indexOf(key) === index && movedNodeKeys.has(key))
        .map((key) => {
          const before = this.nodeData.get(key);
          const after = liveGeometry.get(key);
          return before && after ? { x: after.x - before.x, y: after.y - before.y } : null;
        })
        .filter(Boolean);
      return candidates.some((delta) => current.every((point, index) =>
        Math.abs(point.x - (original[index].x + delta.x)) <= 2 &&
        Math.abs(point.y - (original[index].y + delta.y)) <= 2));
    }

    // Re-plan automatic routes whose vertices were translated by a node drag.
    // The route must be recomputed against the modules' new positions; keeping
    // the translated detour would draw a stale segment through any module that
    // happens to sit under it. A plan that cannot avoid every module keeps its
    // honest clear=false so callers never treat it as a guaranteed-clear route.
    _replanTranslatedRoutes(movedObjects = []) {
      const ids = [...this.translatedEdges];
      this.translatedEdges.clear();
      // Do not depend on a particular X6 event option to identify translated
      // bends. A node move is the authoritative event: all automatic edges
      // touching a moved endpoint must be routed against the new geometry.
      const movedObjectIds = new Set(movedObjects.map((move) => move.objectId));
      let movedNodeKeys = new Set();
      let liveGeometry = null;
      if (movedObjectIds.size) {
        movedNodeKeys = new Set([...this.nodeData]
          .filter(([, node]) => movedObjectIds.has(node.objectId))
          .map(([key]) => key));
        liveGeometry = this._liveGeometry();
        for (const [id, edge] of this.edgeData) {
          if (usesStoredManualRoute(edge)) continue;
          if (!movedNodeKeys.has(edge.source) && !movedNodeKeys.has(edge.target)) continue;
          const cell = this.graph.getCellById(id);
          // If X6 reported an ordinary vertex edit and it does not exactly
          // represent the endpoint's automatic route translated by its drag,
          // it is a user-authored route and must retain manual semantics.
          if (this.pendingEdges.has(id) && !this.translatedEdges.has(id) &&
              !this._isTranslatedAutoRoute(id, edge, cell, movedNodeKeys, liveGeometry)) continue;
          ids.push(id);
        }
      }
      const plans = [];
      const pendingIds = new Set(ids);
      const liveManualEdges = [...this.edgeData].map(([id, info]) => {
        if (!usesStoredManualRoute(info)) return info;
        const cell = this.graph.getCellById(id);
        const points = cell?.getVertices?.();
        return Array.isArray(points) ? { ...info, route: { ...info.route, points } } : info;
      });
      const occupied = [...explicitManualRuns(liveManualEdges),
        ...[...this.edgeData].filter(([id, info]) => !pendingIds.has(id) && info._autoPlan?.points).map(([, info]) => info._autoPlan.points)];
      for (const id of pendingIds) {
        const cell = this.graph.getCellById(id);
        const info = this.edgeData.get(id);
        if (!cell || !info || usesStoredManualRoute(info)) continue;
        // An automatic route must never become a manual route just because X6
        // emitted its vertex translation without the translateBy marker.
        this.pendingEdges.delete(id);
        const geometry = liveGeometry || this._liveGeometry();
        const plan = this._planAutoRoute(info, geometry, info.sourceEndpoint?.side || 'auto', info.targetEndpoint?.side || 'auto', occupied);
        if (!plan) {
          plans.push({ connectionId: info.connectionId, plan: null });
          continue;
        }
        occupied.push(plan.points);
        info._autoPlan = plan;
        this._applyPlanToCell(cell, plan);
        plans.push({ connectionId: info.connectionId, plan, route: cell.getVertices() });
      }
      const warnings = plans.filter((entry) => !entry.plan || !entry.plan.clear);
      if (warnings.length) {
        this._call('onStatus', {
          text: `No clear automatic route exists for ${warnings.length} connection(s); inspect the highlighted route.`,
          kind: 'warn',
        });
      }
      return plans;
    }

    // Deliver one planned route to the existing cell without touching the
    // connection's identity, endpoints or declared sides: cells stay bound, the
    // checked vertices are the only interior geometry. X6's `normal` router
    // must preserve these planner-checked bends; the `orth` router may reroute
    // around them and invalidate the obstacle-clearance result.
    _applyPlanToCell(cell, plan) {
      if (!cell || !plan) return;
      this.syncing = true;
      try {
        cell.setSource({ cell: cell.getSourceCellId(), anchor: endpointAnchor(plan.startSide, plan.startRatio) });
        cell.setTarget({ cell: cell.getTargetCellId(), anchor: endpointAnchor(plan.endSide, plan.endRatio) });
        cell.setVertices(plan.vertices || [], { silent: true });
        cell.setRouter({ name: 'normal' }, { silent: true });
        cell.setConnector({ name: 'normal' }, { silent: true });
        const labels = cell.getLabels();
        if (plan.label && labels.length) {
          cell.setLabelAt(0, {
            ...labels[0],
            position: {
              distance: plan.label.ratio,
              angle: 0,
              offset: plan.label.offset,
              options: { keepGradient: false, ensureLegibility: false },
            },
          }, { silent: true });
        }
      } finally {
        this.syncing = false;
      }
    }

    // After all routes in a projection are known, place labels against the full
    // set of routes and labels. Doing this as a separate pass keeps labels from
    // changing the checked route geometry or causing valid native routes to fall
    // back to a second router.
    _reflowAutomaticLabels(extraManualRoutes = []) {
      const entries = [...this.edgeData].filter(([, info]) => !usesStoredManualRoute(info) && info._autoPlan?.points);
      const autoRoutes = entries.map(([id, info]) => ({ id, points: info._autoPlan.points }));
      const manualRuns = explicitManualRuns([...this.edgeData.values()]);
      const placedBoxes = [];
      const liveNodes = this._liveGeometry();
      const nodeBoxes = [...liveNodes.values()].flatMap((node) => [
        rectOf(node),
        boundaryTitleRect(node) ? inflate(boundaryTitleRect(node), LABEL_GAP) : null,
      ]).filter(Boolean);
      const blocked = [];
      const wasSyncing = this.syncing;
      this.syncing = true;
      try {
        for (const [id, info] of entries) {
          const cell = this.graph.getCellById(id);
          if (!cell || !info.label) continue;
          const others = [
            ...manualRuns,
            ...extraManualRoutes,
            ...autoRoutes.filter((route) => route.id !== id).map((route) => route.points),
          ];
          const selected = chooseLabelAnchor(info._autoPlan.points, info.label,
            [...nodeBoxes, ...routeStrokeBoxes(others), ...placedBoxes]);
          const label = selected ? {
            anchor: { x: selected.x, y: selected.y }, ratio: selected.ratio, offset: selected.offset,
            width: selected.width, height: selected.height, clear: selected.clear,
          } : null;
          const plan = { ...info._autoPlan, label };
          info._autoPlan = plan;
          const labelBlocked = Boolean(info.label && (!label || !label.clear));
          const routeWarning = !plan.clear || plan.shared > 0 || labelBlocked;
          if (routeWarning) blocked.push(info.connectionId || id);
          const data = cell.getData() || {};
          cell.setData({ ...data, autoPlan: plan, routeWarning,
            routeDiagnostics: { ...(data.routeDiagnostics || {}), labelBlocked } });
          const labels = cell.getLabels();
          if (label?.clear) {
            const positionedLabel = {
              ...(labels[0] || { attrs: { label: { text: info.label, fill: '#4b5563', fontSize: 10 } } }),
              position: {
                distance: label.ratio, angle: 0, offset: label.offset,
                options: { keepGradient: false, ensureLegibility: false },
              },
            };
            // The label has to be re-rendered by X6 after its model position
            // changes. `silent: true` updates getLabels() but leaves the SVG text
            // at its old coordinates, so a late manual route can still pass
            // through the visible label even though the planned label box moved.
            if (labels.length) cell.setLabelAt(0, positionedLabel);
            else cell.setLabels([positionedLabel]);
          }
          else if (labelBlocked && labels.length) cell.setLabels([]);
          if (label?.clear) placedBoxes.push({ left: label.anchor.x - label.width / 2 - LABEL_GAP,
            right: label.anchor.x + label.width / 2 + LABEL_GAP, top: label.anchor.y - label.height / 2 - LABEL_GAP,
            bottom: label.anchor.y + label.height / 2 + LABEL_GAP });
        }
      } finally {
        this.syncing = wasSyncing;
      }
      return blocked;
    }

    _collectRoutes(movedObjects = []) {
      if (!this.pendingEdges.size && !this.translatedEdges.size && !movedObjects.length) return [];
      // A translated automatic route is re-planned rather than persisted: the
      // new projection is the single owner of the automatic path.
      this._replanTranslatedRoutes(movedObjects);
      if (!this.pendingEdges.size) return [];
      const ids = [...this.pendingEdges];
      this.pendingEdges.clear();
      const routes = [];
      for (const id of ids) {
        const edge = this.graph.getCellById(id);
        if (!edge) continue;
        const info = this.edgeData.get(id);
        if (!info) continue;
        const points = (edge.getVertices() || []).map((point) => ({ x: Math.round(point.x), y: Math.round(point.y) }));
        routes.push({ connectionId: info.connectionId, points, mode: points.length ? 'manual' : 'auto' });
      }
      return routes;
    }

    _flushGesture() {
      const moves = this._collectMoves();
      const routes = this._collectRoutes(moves);
      if (moves.length && routes.length) {
        // A multi-selection move can translate connected edges. Submit the
        // geometry and resulting routes as one transaction, not two.
        this._call('onBatchGesture', { moves, routes });
      } else if (moves.length) {
        this._call('onMoveObjects', { moves });
      } else if (routes.length) {
        for (const route of routes) this._call('onRouteChanged', route);
      }
    }

    _attachEdgeTools(edge) {
      if (!edge || this.readOnly || !this.writable) return;
      // No tool is mounted at the terminals. X6's arrowhead tools render a
      // ~20px path centred on the endpoint, i.e. directly over the side port
      // magnet. While an edge is selected that overlay swallowed the mousedown
      // meant for the port, so a port already used by one edge could never
      // start a second relationship — the reported generic bug. Wiring is the
      // higher-value interaction here, so the endpoint stays clear and the edge
      // remains selectable/editable through its label, bend points and segments
      // (and through the connection inspector, where the sides can be changed).
      try {
        edge.addTools([
          { name: 'vertices', args: { snapRadius: 8, addable: true, removable: true } },
          { name: 'segments', args: { snapRadius: 8 } },
        ]);
      } catch {
        try { edge.addTools([{ name: 'vertices', args: { snapRadius: 8 } }]); } catch {}
      }
    }

    _onEdgeConnected({ edge, isNew, type, previousCell, previousPort, currentCell, currentPort, e }) {
      if (!edge) return;
      const sourceId = edge.getSourceCellId();
      const targetId = edge.getTargetCellId();
      if (!sourceId || !targetId || sourceId === targetId) {
        if (isNew) { try { this.graph.removeEdge(edge); } catch {} }
        const nodeInfo = this.nodeData.get(sourceId) || this.nodeData.get(targetId);
        const label = nodeInfo?.label || 'This module';
        const sameModule = Boolean(sourceId && targetId && sourceId === targetId);
        this._call('onConnectRefused', {
          reason: sameModule ? 'same-module' : 'invalid-target',
          sourceObjectId: this.nodeData.get(sourceId)?.objectId || null,
          targetObjectId: this.nodeData.get(targetId)?.objectId || null,
          label,
        });
        this._call('onConnectingChange', { active: false, reason: sameModule ? 'same-module' : 'invalid-target' });
        return;
      }
      const sourcePoint = edge.getSourcePoint();
      const targetPoint = edge.getTargetPoint();
      const sourceInfo = this.nodeData.get(sourceId);
      const targetInfo = this.nodeData.get(targetId);
      if (!sourceInfo || !targetInfo) return;
      let sourceEndpoint = this._endpointFromPoint(sourceId, sourcePoint, edge.getSourcePortId());
      let targetEndpoint = this._endpointFromPoint(targetId, targetPoint, edge.getTargetPortId());
      if (isNew) {
        this._tempEdges.delete(edge.id);
        this._tempGesture = null;
        try { this.graph.removeEdge(edge); } catch {}
        this._call('onConnectingChange', { active: false });
        this._call('onCreateConnection', {
          source: sourceInfo.objectId,
          target: targetInfo.objectId,
          sourceEndpoint,
          targetEndpoint,
          arrow: 'target',
        });
        return;
      }
      const info = this.edgeData.get(edge.id);
      if (!info) return;
      const end = type === 'target' ? 'target' : 'source';
      if (end === 'source') {
        sourceEndpoint = { ...sourceEndpoint, manual: true };
        targetEndpoint = info.targetEndpoint || targetEndpoint;
      } else {
        targetEndpoint = { ...targetEndpoint, manual: true };
        sourceEndpoint = info.sourceEndpoint || sourceEndpoint;
      }
      const next = {
        connectionId: info.connectionId,
        end,
        source: sourceInfo.objectId,
        target: targetInfo.objectId,
        sourceEndpoint,
        targetEndpoint,
      };
      this._call('onReconnectConnection', next);
    }

    _endpointFromPoint(cellId, point, portId) {
      const node = this.graph.getCellById(cellId);
      if (!node) return { side: 'auto', ratio: null, manual: false };
      const bbox = node.getBBox();
      const side = SIDES.includes(portId) ? portId : this._nearestSide(bbox, point);
      if (SIDES.includes(portId)) {
        return { side, ratio: this._nextAutoRatio(cellId, side), manual: false };
      }
      return { side, ratio: this._ratioForSide(bbox, side, point), manual: true };
    }

    // Ports are stable side handles. Successive edges on the same side receive
    // distributed automatic positions; existing positions are never reflowed
    // when another edge is added. Users can drag an endpoint to make it manual.
    _nextAutoRatio(cellId, side) {
      let count = 0;
      for (const edgeInfo of this.edgeData.values()) {
        if (edgeInfo.sourceObjectId === cellId && edgeInfo.sourceEndpoint?.side === side) count += 1;
        if (edgeInfo.targetObjectId === cellId && edgeInfo.targetEndpoint?.side === side) count += 1;
      }
      return (count + 1) / (count + 2);
    }

    _nearestSide(bbox, point) {
      const distances = [
        { side: 'top', value: Math.abs(point.y - bbox.y) },
        { side: 'bottom', value: Math.abs(point.y - (bbox.y + bbox.height)) },
        { side: 'left', value: Math.abs(point.x - bbox.x) },
        { side: 'right', value: Math.abs(point.x - (bbox.x + bbox.width)) },
      ];
      distances.sort((a, b) => a.value - b.value);
      return distances[0].side;
    }

    _ratioForSide(bbox, side, point) {
      if (side === 'top' || side === 'bottom') return clamp((point.x - bbox.x) / Math.max(1, bbox.width), 0, 1);
      if (side === 'left' || side === 'right') return clamp((point.y - bbox.y) / Math.max(1, bbox.height), 0, 1);
      return 0.5;
    }

    // X6 turns a magnet mousedown into a preview edge immediately. Only a real
    // pointer move counts as "drawing a wire", so a click can still act as the
    // first/second click of a two-click connection.
    _movedFromGestureStart() {
      const start = this._gestureStart || this._tempGesture?.start;
      const pointer = this._lastPointer;
      if (!start || !pointer) return false;
      return Math.hypot(pointer.clientX - start.clientX, pointer.clientY - start.clientY) > 4;
    }

    _announceConnecting() {
      if (!this._tempGesture || this._tempGesture.announced) return;
      this._tempGesture.announced = true;
      let sourceObjectId = null;
      for (const id of this._tempEdges) {
        const edge = this.graph.getCellById(id);
        if (!edge) continue;
        sourceObjectId = this.nodeData.get(edge.getSourceCellId())?.objectId || null;
        if (sourceObjectId) break;
      }
      this._call('onConnectingChange', { active: true, sourceObjectId });
    }

    // node:magnet:click and node:click describe the same physical click when
    // the body is a magnet. Collapse only that opposite-source duplicate in the
    // same event turn; two genuine clicks (even two quick ones) both run.
    _activateOnce(node, kind, source, run) {
      if (!node) return;
      const now = Date.now();
      const pairs = this._activationPairs || (this._activationPairs = {});
      const timers = this._activationTimers || (this._activationTimers = {});
      const previous = pairs[kind];
      pairs[kind] = { cellId: node.id, source, at: now };
      clearTimeout(timers[kind]);
      timers[kind] = setTimeout(() => { pairs[kind] = null; }, 0);
      if (previous && previous.cellId === node.id && previous.source !== source && now - previous.at < 80) return;
      run();
    }

    // DOM clicks are more reliable than X6's movement-threshold click synthesis
    // in VS Code Webviews. Resolve the node by canvas coordinates instead of the
    // event target so a hover card/selection decoration cannot hide the shape.
    _nodeAtClientPoint(clientX, clientY) {
      if (!this.graph || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
      let point;
      try {
        point = this.graph.clientToLocal(clientX, clientY);
      } catch {
        return null;
      }
      let found = null;
      for (const id of this.nodeData.keys()) {
        const cell = this.graph.getCellById(id);
        if (!cell) continue;
        const bbox = cell.getBBox();
        if (point.x >= bbox.x && point.x <= bbox.x + bbox.width &&
          point.y >= bbox.y && point.y <= bbox.y + bbox.height) {
          found = cell;
        }
      }
      return found;
    }

    _isCanvasChrome(target) {
      return Boolean(target && target.closest &&
        target.closest('.zoom-controls, .panel-reopen, .hover-card, .edge-chooser, .canvas-help, .tool-badge'));
    }

    _handleHostClick(event) {
      if (!this.graph || this.readOnly || this._isCanvasChrome(event.target)) return;
      const cell = this._nodeAtClientPoint(event.clientX, event.clientY);
      if (!cell) {
        this._lastHostClick = null;
        return;
      }
      const now = Date.now();
      const previous = this._lastHostClick;
      this._lastHostClick = { cellId: cell.id, at: now };
      if (previous && previous.cellId === cell.id && now - previous.at <= 500 &&
        (!this.connectMode || this._canDrillNode(cell))) {
        this._lastHostClick = null;
        this._activateNodeDouble(cell, event);
      }
    }

    _handleHostDblClick(event) {
      if (!this.graph || this.readOnly || this._isCanvasChrome(event.target)) return;
      const cell = this._nodeAtClientPoint(event.clientX, event.clientY);
      if (cell) this._activateNodeDouble(cell, event);
    }

    _canDrillNode(node) {
      const info = this.nodeData.get(node.id);
      // Hierarchy is the managed child reference plus an explicit container
      // declaration. A node typed `subsystem` with neither is a leaf and must
      // never open a fabricated level.
      return Boolean(info && (info.hasChildren || info.childDesign || (Array.isArray(info.childIds) && info.childIds.length)));
    }

    _activateNode(node, e) {
      if (this.readOnly || !node) return;
      const now = Date.now();
      if (this.connectMode) {
        const previous = this._lastNodeClick;
        this._lastNodeClick = { cellId: node.id, at: now };
        // Connect mode uses repeated clicks for source/target. Two rapid clicks
        // on the same subsystem still mean "enter it", not "toggle source".
        if (previous && previous.cellId === node.id && now - previous.at <= 500 && this._canDrillNode(node)) {
          this._lastNodeClick = null;
          this._activateNodeDouble(node, e || null);
          return;
        }
        this._call('onConnectClick', { objectId: this._objectId(node) });
        return;
      }
      const previous = this._lastNodeClick;
      this._lastNodeClick = { cellId: node.id, at: now };
      // Real Webview double clicks normally arrive as node:dblclick, but some
      // environments only deliver two click sequences. Treat two clicks on the
      // same node inside the standard double-click window as the same intent.
      if (previous && previous.cellId === node.id && now - previous.at <= 500) {
        this._lastNodeClick = null;
        this._activateNodeDouble(node, e || null);
        return;
      }
      this._emitSelection();
    }

    _activateNodeDouble(node, e) {
      if (this.readOnly || !node) return;
      const now = Date.now();
      // A single physical double click can be reported by the native click
      // pair, X6's click pair and node:dblclick. Only the first may act.
      const handled = this._doubleHandled;
      if (handled && handled.cellId === node.id && now < handled.until) return;
      this._doubleHandled = { cellId: node.id, until: now + 800 };
      if (e && e.altKey) {
        this.startLabelEditor(node);
        return;
      }
      const info = this.nodeData.get(node.id);
      if (!info) return;
      if (this._canDrillNode(node)) this._call('onDrillDown', { objectId: info.objectId });
      else this.startLabelEditor(node);
    }

    _objectId(cell) {
      return this.nodeData.get(cell.id)?.objectId || null;
    }

    setHoverSuspended(suspended) {
      this.hoverSuspended = Boolean(suspended);
      if (this.hoverSuspended) this._hideHover();
    }

    _selectedCellCount() {
      const selection = this.graph?.getPlugin('selection');
      return selection ? selection.getSelectedCells().length : 0;
    }

    _scheduleHover(target, event) {
      if (this.hoverSuspended) return;
      // A leftover drag flag from a projection/sync must not silence hover
      // forever: when no button is down, no gesture can still be active.
      if (!this.pointerDown && this.gestureActive) this.gestureActive = false;
      // A multi-selection shows the Align/Distribute toolbar at the same top
      // edge; a single-object hover card would cover those controls.
      if (this._selectedCellCount() > 1) {
        if (this.hoverTarget || this.hoverTimer) this._hideHover();
        return;
      }
      const rect = this.container.getBoundingClientRect();
      const position = { x: (event?.clientX || 0) - rect.left + 14, y: (event?.clientY || 0) - rect.top + 14 };
      const same = this.hoverTarget && this.hoverTarget.kind === target.kind && this.hoverTarget.id === target.id;
      this.hoverTarget = target;
      if (same && this.hoverTimer) {
        this.hoverPosition = position;
        return;
      }
      clearTimeout(this.hoverTimer);
      this.hoverPosition = position;
      this.hoverTimer = setTimeout(() => {
        this.hoverTimer = null;
        if (this.pointerDown || this.gestureActive || this.readOnly) return;
        if (this._selectedCellCount() > 1) return;
        if (!this.hoverTarget || this.hoverTarget.kind !== target.kind || this.hoverTarget.id !== target.id) return;
        this._call('onHover', { ...target, position: this.hoverPosition || position });
      }, 350);
    }

    _hideHover() {
      this.hoverTarget = null;
      clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
      this._call('onHoverEnd', {});
    }

    _emitSelection() {
      if (this.syncing) return;
      const selection = this.graph.getPlugin('selection');
      const cells = selection ? selection.getSelectedCells() : [];
      const objectIds = [];
      const connectionIds = [];
      for (const cell of cells) {
        const node = this.nodeData.get(cell.id);
        if (node && !node.external) objectIds.push(node.objectId);
        const edge = this.edgeData.get(cell.id);
        if (edge) connectionIds.push(edge.connectionId);
      }
      const uniqueObjects = [...new Set(objectIds)];
      const uniqueConnections = [...new Set(connectionIds)];
      if (!uniqueObjects.length && !uniqueConnections.length) {
        this._call('onSelection', { selection: null, source: 'selection' });
        return;
      }
      const selectionValue = {
        objectIds: uniqueObjects,
        connectionIds: uniqueConnections,
        objectId: uniqueObjects[uniqueObjects.length - 1] || null,
        connectionId: uniqueConnections[uniqueConnections.length - 1] || null,
      };
      this._call('onSelection', { selection: selectionValue, source: 'selection' });
    }

    applySelection(selection) {
      if (!this.graph) return;
      const plugin = this.graph.getPlugin('selection');
      if (!plugin) return;
      const cells = [];
      const objectIds = new Set([].concat(selection?.objectIds || [], selection?.objectId || []).filter(Boolean));
      const connectionIds = new Set([].concat(selection?.connectionIds || [], selection?.connectionId || []).filter(Boolean));
      for (const [cellId, info] of this.nodeData) {
        if (objectIds.has(info.objectId) && !info.external) cells.push(cellId);
      }
      for (const [cellId, info] of this.edgeData) {
        if (connectionIds.has(info.connectionId)) cells.push(cellId);
      }
      this.syncing = true;
      try {
        plugin.reset(cells);
      } finally {
        this.syncing = false;
      }
    }

    edgesNear(point, tolerance = 10) {
      const result = [];
      for (const edge of this.graph.getEdges()) {
        const info = this.edgeData.get(edge.id);
        if (!info) continue;
        if (this._distanceToPolyline(point, this._polylineForEdge(edge)) <= tolerance) result.push(info);
      }
      return result;
    }

    _nearestEdgeAt(point, tolerance = 9) {
      let best = null;
      for (const edge of this.graph.getEdges()) {
        const info = this.edgeData.get(edge.id);
        if (!info) continue;
        const distance = this._distanceToPolyline(point, this._polylineForEdge(edge));
        if (distance <= tolerance && (!best || distance < best.distance)) {
          best = { ...info, cellId: edge.id, distance };
        }
      }
      return best;
    }

    _selectEdgeCell(cellId) {
      const plugin = this.graph?.getPlugin('selection');
      if (!plugin) return;
      this.syncing = true;
      try {
        plugin.reset([cellId]);
      } catch {
        return;
      } finally {
        this.syncing = false;
      }
      this._emitSelection();
    }

    // The routed path, not the straight source→target line, decides proximity.
    // Real Chromium exposes getPointAtLength; tests and old engines fall back
    // to the vertex polyline.
    _polylineForEdge(edge) {
      try {
        const view = this.graph.getCellView ? this.graph.getCellView(edge) : null;
        const path = view && view.container ? view.container.querySelector('path') : null;
        if (path && typeof path.getTotalLength === 'function') {
          const length = path.getTotalLength();
          if (Number.isFinite(length) && length > 0) {
            const steps = Math.max(2, Math.min(80, Math.round(length / 10)));
            const points = [];
            for (let index = 0; index <= steps; index += 1) {
              const point = path.getPointAtLength((length * index) / steps);
              if (point) points.push({ x: point.x, y: point.y });
            }
            if (points.length > 1) return points;
          }
        }
      } catch {
        // Fall through to the geometric approximation.
      }
      return [edge.getSourcePoint(), ...(edge.getVertices() || []), edge.getTargetPoint()];
    }

    _distanceToPolyline(point, points) {
      let best = Infinity;
      for (let index = 0; index < points.length - 1; index += 1) {
        best = Math.min(best, this._distanceToSegment(point, points[index], points[index + 1]));
      }
      return best;
    }

    _distanceToSegment(point, start, end) {
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const length = dx * dx + dy * dy;
      if (!length) return Math.hypot(point.x - start.x, point.y - start.y);
      let t = ((point.x - start.x) * dx + (point.y - start.y) * dy) / length;
      t = clamp(t, 0, 1);
      return Math.hypot(point.x - (start.x + t * dx), point.y - (start.y + t * dy));
    }

    _nodeMetadata(node, selected) {
      const style = nodeStyle(node, selected, this._isDarkTheme());
      const boundary = isBoundaryNode(node);
      return {
        id: node.key,
        shape: node.shape === 'ellipse' ? 'ellipse' : 'rect',
        x: node.x,
        y: node.y,
        width: Math.max(20, node.width),
        height: Math.max(16, node.height),
        label: nodeDisplayLabel(node),
        attrs: style.attrs,
        zIndex: style.zIndex,
        // A boundary reference has no connection ports: its wires belong to the
        // owning level and cannot be re-authored from this context drawing.
        ports: { groups: NODE_PORT_GROUP, items: boundary ? [] : PORTS.items },
        data: {
          kind: 'object',
          objectId: node.objectId,
          nodeKey: node.key,
          type: node.type,
          shape: node.shape,
          sourceKey: node.sourceKey,
          external: boundary,
          hasChildren: Boolean(node.hasChildren),
          childDesign: Boolean(node.childDesign),
        },
      };
    }

    _edgeMetadata(edge, nodeGeometry, previousRoutes = []) {
      const sourceEndpoint = edge.sourceEndpoint || { side: 'auto' };
      const targetEndpoint = edge.targetEndpoint || { side: 'auto' };
      const style = edgeStyle(edge, false);
      const metadata = {
        id: edge.key,
        shape: 'edge',
        source: {
          cell: edge.source,
          anchor: endpointAnchor(sourceEndpoint.side, sourceEndpoint.ratio),
        },
        target: {
          cell: edge.target,
          anchor: endpointAnchor(targetEndpoint.side, targetEndpoint.ratio),
        },
        attrs: style.attrs,
        zIndex: style.zIndex,
        data: {
          kind: 'connection',
          connectionId: edge.connectionId,
          edgeKey: edge.key,
          sourceKey: edge.sourceKey,
          external: Boolean(edge.external),
        },
        labels: edge.label ? [{
          position: { distance: 0.5, angle: 0, options: { keepGradient: false, ensureLegibility: true } },
          attrs: {
            label: { text: edge.label, fill: '#4b5563', fontSize: 10 },
          },
        }] : [],
      };
      const sourceSide = sourceEndpoint.side;
      const targetSide = targetEndpoint.side;
      const manual = usesStoredManualRoute(edge) && Array.isArray(edge.route.points) && edge.route.points.length;
      if (manual) {
        metadata.vertices = edge.route.points.map((point) => ({ x: point.x, y: point.y }));
        metadata.router = { name: 'orth', args: { padding: 18 } };
      } else {
        const hideUnverifiedRoute = (diagnostics) => {
          metadata.attrs = {
            ...(metadata.attrs || {}),
            line: {
              ...((metadata.attrs && metadata.attrs.line) || {}),
              stroke: 'transparent',
              strokeOpacity: 0,
              sourceMarker: null,
              targetMarker: null,
            },
          };
          metadata.labels = [];
          metadata.vertices = [];
          metadata.router = { name: 'normal' };
          metadata.data.routeWarning = true;
          metadata.data.routeDiagnostics = { unresolved: true, labelBlocked: false, ...diagnostics };
        };
        // Route away from unrelated modules with geometry from the same
        // projection the canvas draws, and move the label off any module title.
        const plan = this._computedRoutePlan(edge, nodeGeometry, previousRoutes)
          || this._planAutoRoute(edge, nodeGeometry, sourceSide, targetSide, previousRoutes);
        if (!plan) {
          // Without both endpoint bounds, collision checks are impossible. Keep
          // the relation discoverable but never let X6 invent an unchecked path.
          hideUnverifiedRoute({ geometryUnavailable: true });
        } else if (plan.unresolved) {
          // Preserve the model relation and its cell endpoints, but don't let
          // X6 invent a Manhattan path that reintroduces the collision we just
          // rejected. The existing route-warning list exposes this connection
          // by ID until a later projection can route it clearly.
          hideUnverifiedRoute({
            hits: plan.hits,
            shared: plan.shared,
            crossings: plan.crossings,
          });
        } else {
          previousRoutes.push(plan.points);
          metadata.data.autoPlan = plan;
          if (plan.label) {
            if (!previousRoutes.labelBoxes) previousRoutes.labelBoxes = [];
            previousRoutes.labelBoxes.push({ left: plan.label.anchor.x - plan.label.width / 2 - LABEL_GAP, right: plan.label.anchor.x + plan.label.width / 2 + LABEL_GAP, top: plan.label.anchor.y - plan.label.height / 2 - LABEL_GAP, bottom: plan.label.anchor.y + plan.label.height / 2 + LABEL_GAP });
          }
          metadata.data.routeWarning = !plan.clear || plan.shared > 0 || Boolean(plan.label && !plan.label.clear);
          metadata.data.routeDiagnostics = { hits: plan.hits, shared: plan.shared, crossings: plan.crossings || 0, labelBlocked: Boolean(plan.label && !plan.label.clear) };
          // Use the checked anchors even for a straight line. Leaving them as
          // midSide lets X6 choose different sides from the ones checked above.
          // Keep X6's cell endpoints so the edge stays bound to the module and
          // follows it when the user drags it. The side/ratio anchors are the
          // exact boundary points the clearance test measured, and every interior
          // point of the checked polyline is handed over as a vertex. The normal
          // router preserves those vertices verbatim; the orth router can alter
          // them and send the visible edge through an obstacle the planner avoided.
          metadata.source = {
            cell: edge.source,
            anchor: endpointAnchor(plan.startSide, plan.startRatio),
          };
          metadata.target = {
            cell: edge.target,
            anchor: endpointAnchor(plan.endSide, plan.endRatio),
          };
          metadata.vertices = plan.vertices;
          metadata.router = { name: 'normal' };
          if (plan.label && metadata.labels.length) {
            metadata.labels[0].position = {
              distance: plan.label.ratio, angle: 0,
              offset: plan.label.offset,
              options: { keepGradient: false, ensureLegibility: false },
            };
          }
        }
      }
      // Every automatic route has been collision-checked as an exact orthogonal
      // polyline. Rounding it here changes the checked geometry and can merge
      // separate tracks; keep the SVG path identical to the planned vertices.
      // User-authored manual paths retain their existing rounded presentation.
      metadata.connector = metadata.data.autoPlan
        ? { name: 'normal' }
        : { name: 'rounded', args: { radius: 6 } };
      return metadata;
    }

    // Geometry-driven automatic routing. Returns explicit bend points that avoid
    // every non-endpoint module, plus a label anchor that does not sit on a
    // module title. Returns null when the endpoints have no geometry, in which
    // case X6's own router stays in charge.
    _computedRoutePlan(edge, nodeGeometry, previousRoutes = []) {
      const route = edge.computedRoute;
      if (!route || route.status !== 'ok' || route.source !== edge.sourceObjectId || route.target !== edge.targetObjectId) return null;
      const names = { L: 'left', R: 'right', T: 'top', B: 'bottom' };
      const startSide = names[route.sourceSide], endSide = names[route.targetSide];
      const from = rectOf(nodeGeometry?.get(edge.source)), to = rectOf(nodeGeometry?.get(edge.target));
      const points = Array.isArray(route.points) ? route.points : [];
      if (!from || !to || !startSide || !endSide || points.length < 2 ||
          points.some((point) => !Number.isFinite(point.x) || !Number.isFinite(point.y))) return null;
      const ratioOf = (rect, side, point) => {
        if (rect.shape === 'ellipse') {
          const nx = (point.x - rect.cx) / (rect.width / 2);
          const ny = (point.y - rect.cy) / (rect.height / 2);
          const offset = side === 'left' || side === 'right'
            ? ny / Math.max(0.000001, Math.abs(nx))
            : nx / Math.max(0.000001, Math.abs(ny));
          return (offset + 1) / 2;
        }
        return side === 'left' || side === 'right'
          ? (point.y - rect.top) / rect.height : (point.x - rect.left) / rect.width;
      };
      const startRatio = ratioOf(from, startSide, points[0]);
      const endRatio = ratioOf(to, endSide, points[points.length - 1]);
      if (startRatio < 0 || startRatio > 1 || endRatio < 0 || endRatio > 1) return null;
      const start = anchorOn(from, startSide, startRatio), end = anchorOn(to, endSide, endRatio);
      if (Math.hypot(start.x - points[0].x, start.y - points[0].y) > 0.1 ||
          Math.hypot(end.x - points[points.length - 1].x, end.y - points[points.length - 1].y) > 0.1 ||
          !points.every((point, index) => !index || isAxisAligned(points[index - 1], point)) ||
          !routeRespectsSides(points, startSide, endSide) || routeCrossesBody(points, from) || routeCrossesBody(points, to)) return null;
      const obstacles = [];
      for (const [key, node] of nodeGeometry) {
        if (key === edge.source || key === edge.target) continue;
        const rect = rectOf(node);
        if (rect) obstacles.push(rect);
      }
      const titleObstacles = boundaryTitleObstacles(nodeGeometry, new Set([edge.source, edge.target]));
      if ([...obstacles, ...titleObstacles].some((rect) => polylineHitsRect(points, rect)) || sharedRouteLength(points, previousRoutes, 2) > 0.001) return null;
      const endpointTitles = boundaryTitleObstacles(nodeGeometry, new Set(), LABEL_GAP);
      const label = chooseLabelAnchor(points, edge.label, [...obstacles, from, to, ...endpointTitles, ...(previousRoutes.labelBoxes || [])]);
      return {
        points, vertices: points.slice(1, -1), startSide, endSide, startRatio, endRatio, isNative: true,
        clear: true, hits: 0, shared: 0,
        label: label ? { anchor: { x: label.x, y: label.y }, ratio: label.ratio, offset: label.offset, width: label.width, height: label.height, clear: label.clear } : null,
      };
    }

    _planAutoRoute(edge, nodeGeometry, sourceSide, targetSide, previousRoutes = []) {
      if (!nodeGeometry) return null;
      const fromNode = nodeGeometry.get(edge.source);
      const toNode = nodeGeometry.get(edge.target);
      const from = rectOf(fromNode);
      const to = rectOf(toNode);
      if (!from || !to) return null;
      const fromRatio = edge.sourceEndpoint?.ratio;
      const toRatio = edge.targetEndpoint?.ratio;
      // Obstacles: every other module, inflated so the stroke keeps a visible gap.
      const obstacles = [];
      for (const [key, node] of nodeGeometry) {
        if (key === edge.source || key === edge.target) continue;
        const rect = rectOf(node);
        if (!rect) continue;
        obstacles.push(inflate(rect, ROUTE_CLEARANCE));
      }
      obstacles.push(...boundaryTitleObstacles(nodeGeometry, new Set([edge.source, edge.target]), LABEL_GAP));

      // A declared endpoint side stays authoritative. Otherwise every side pair is
      // tried (cheapest-first), so the route can leave any boundary that works.
      const forcedStart = sourceSide && sourceSide !== 'auto' ? sourceSide : null;
      const forcedEnd = targetSide && targetSide !== 'auto' ? targetSide : null;
      const preference = naturalSides(from, to);
      const startSides = forcedStart ? [forcedStart] : preference.start;
      const endSides = forcedEnd ? [forcedEnd] : preference.end;

      const analysed = [];
      const consider = (route) => {
        if (!route || !route.points || route.points.length < 2) return;
        const clean = simplifyPath(route.points);
        // Every leg must be orthogonal: a diagonal would not be drawable by the
        // orth router and would silently become a different path.
        const orthogonal = clean.every((point, index) => index === 0 || isAxisAligned(clean[index - 1], point));
        if (!orthogonal) return;
        // The endpoint normals are part of the contract, not a rendering nicety:
        // an axis-aligned line that arrives tangentially is not a valid route for
        // the declared side pair, even when it crosses no obstacle.
        if (!routeRespectsSides(clean, route.startSide, route.endSide)) return;
        const hits = obstacles.reduce((count, rect) => count + (polylineHitsRect(clean, rect) ? 1 : 0), 0);
        analysed.push({
          points: clean,
          startSide: route.startSide,
          endSide: route.endSide,
          startRatio: route.startRatio,
          endRatio: route.endRatio,
          straight: Boolean(route.straight),
          // A candidate that turns back through its own endpoint body is a real
          // clearance failure, not a clean route. It is only reachable as the
          // explicit degradation when no clean candidate exists.
          hits: hits + (route.bodyConflict ? 1 : 0),
          length: pathLength(clean),
          bends: Math.max(0, clean.length - 2),
          // ROUTE_STUB is the distance needed to escape a node. It is not a
          // license for independent connections to share that whole segment.
          shared: sharedRouteLength(clean, previousRoutes, ROUTE_SHARED_TERMINAL_ALLOWANCE),
          crossings: crossingRouteCount(clean, previousRoutes),
        });
      };

      for (const startSide of startSides) {
        for (const endSide of endSides) {
          for (const route of routesForSides(from, to, startSide, fromRatio, endSide, toRatio, obstacles, previousRoutes)) {
            consider(route);
          }
        }
      }

      let obstacleFree = analysed.filter((item) => item.hits === 0);
      // A perpendicular crossing does not join two architecture relationships.
      // Only a shared collinear run makes separate relations look like one wire.
      let free = obstacleFree.filter((item) => item.shared <= 0.001);
      // Only do the extra search if every clear candidate shares a segment.
      // Preserve a manually placed ratio when it is clear; if it duplicates an
      // occupied endpoint, try nearby visual fan-out anchors without rewriting
      // the stored endpoint fact.
      const availableRatios = (rect, side, fixed, manual) => {
          const endpoints = previousRoutes.flatMap((route) => [route[0], route[route.length - 1]]);
          if (typeof fixed === 'number' && manual) {
            const anchor = anchorOn(rect, side, fixed);
            if (!endpoints.some((point) => Math.hypot(anchor.x - point.x, anchor.y - point.y) < ROUTE_TRACK_CLEARANCE)) return [fixed];
          }
          return [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]
            .map((ratio) => {
              const point = anchorOn(rect, side, ratio);
              const distance = endpoints.reduce((min, other) => Math.min(min, Math.hypot(point.x - other.x, point.y - other.y)), Infinity);
              return { ratio, distance };
            })
            .sort((a, b) => b.distance - a.distance || a.ratio - b.ratio)
            .slice(0, 2).map((item) => item.ratio);
      };
      if (previousRoutes.length && obstacleFree.length && !free.length) {
        for (const startSide of startSides.slice(0, 2)) {
          for (const endSide of endSides.slice(0, 2)) {
            for (const startRatio of availableRatios(from, startSide, fromRatio, Boolean(edge.sourceEndpoint?.manual))) {
              for (const endRatio of availableRatios(to, endSide, toRatio, Boolean(edge.targetEndpoint?.manual))) {
                for (const route of routesForSides(from, to, startSide, startRatio, endSide, endRatio, obstacles, previousRoutes)) consider(route);
              }
            }
          }
        }
        obstacleFree = analysed.filter((item) => item.hits === 0);
        free = obstacleFree.filter((item) => item.shared <= 0.001);
      }
      if (previousRoutes.length && obstacleFree.length && !free.length) {
        const best = [...obstacleFree].sort((a, b) => a.shared - b.shared || a.crossings - b.crossings || a.length - b.length)[0];
        if (best) {
          const startRatio = availableRatios(from, best.startSide, fromRatio, Boolean(edge.sourceEndpoint?.manual))[0];
          const endRatio = availableRatios(to, best.endSide, toRatio, Boolean(edge.targetEndpoint?.manual))[0];
          const start = anchorOn(from, best.startSide, startRatio);
          const end = anchorOn(to, best.endSide, endRatio);
          if (start && end) {
            const middle = latticeRoute(stubFrom(start, best.startSide), stubFrom(end, best.endSide), [...obstacles, from, to], previousRoutes);
            if (middle) {
              const points = [start, ...middle, end];
              if (!routeCrossesBody(points, from) && !routeCrossesBody(points, to)) {
                consider({ points, startSide: best.startSide, endSide: best.endSide, startRatio, endRatio });
                obstacleFree = analysed.filter((item) => item.hits === 0);
                free = obstacleFree.filter((item) => item.shared <= 0.001);
              }
            }
          }
        }
      }
      let chosen = null;
      if (free.length) {
        // Prefer shortest, then fewest bends, then the earlier (more natural) side pair.
        free.sort((p, q) => p.shared - q.shared || (p.length + p.bends * ROUTE_BEND_COST) - (q.length + q.bends * ROUTE_BEND_COST));
        chosen = free[0];
      }
      if (!chosen) {
        // A relation remains in the model, but an unverified overlapping path
        // must never be rendered as if it were a valid connection. The caller
        // keeps the edge cell for diagnostics and hides its SVG line until a
        // later layout/geometry change yields a collision-free route.
        const leastBad = [...analysed].sort((a, b) => a.hits - b.hits || a.shared - b.shared || a.length - b.length)[0];
        return {
          unresolved: true,
          clear: false,
          hits: leastBad?.hits ?? 0,
          shared: leastBad?.shared ?? 0,
          crossings: leastBad?.crossings ?? 0,
          startSide: leastBad?.startSide || startSides[0],
          endSide: leastBad?.endSide || endSides[0],
          startRatio: leastBad?.startRatio ?? fromRatio,
          endRatio: leastBad?.endRatio ?? toRatio,
          points: [],
          vertices: [],
          label: null,
        };
      }

      // A fully straight, clear pair can safely keep X6's own router only when the
      // single segment itself leaves/enters along both declared normals (i.e. the
      // sides face each other). Everything else hands X6 the cell endpoints plus
      // the interior vertices, so the drawn polyline is the checked one *and* the
      // edge stays bound to its cells.
      const fullyStraight = chosen.points.length === 2;
      const keepRouter = fullyStraight && chosen.hits === 0
        && routeRespectsSides(chosen.points, chosen.startSide, chosen.endSide);
      const vertices = keepRouter ? [] : chosen.points.slice(1, -1).map((point) => ({ x: point.x, y: point.y }));
      const titleObstacles = boundaryTitleObstacles(nodeGeometry, new Set(), LABEL_GAP);
      const labelAt = chooseLabelAnchor(chosen.points, edge.label, [...obstacles, from, to, ...titleObstacles, ...(previousRoutes.labelBoxes || [])]);
      return {
        points: chosen.points,
        vertices,
        startSide: chosen.startSide,
        endSide: chosen.endSide,
        startRatio: chosen.startRatio,
        endRatio: chosen.endRatio,
        keepRouter,
        clear: chosen.hits === 0,
        hits: chosen.hits,
        shared: chosen.shared,
        crossings: chosen.crossings,
        label: labelAt ? { anchor: { x: labelAt.x, y: labelAt.y }, ratio: labelAt.ratio, offset: labelAt.offset, width: labelAt.width, height: labelAt.height, clear: labelAt.clear } : null,
      };
    }

    // Read X6's expanded manual route only after its view has computed actual
    // endpoints and router-inserted bends. Missing SVG geometry is not guessed.
    _reconcileRenderedManualRoutes() {
      const manual = [];
      let pending = 0;
      for (const [id, info] of this.edgeData) {
        if (!usesStoredManualRoute(info)) continue;
        const cell = this.graph.getCellById(id);
        const view = cell && this.graph.findViewByCell(cell);
        if (!view?.sourcePoint || !view?.targetPoint || !Array.isArray(view.routePoints)) { pending += 1; continue; }
        const points = [view.sourcePoint, ...view.routePoints, view.targetPoint].map((p) => ({ x: p.x, y: p.y }));
        if (points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)) &&
            points.every((p, i) => !i || isAxisAligned(points[i - 1], p))) {
          points.isManualRoute = true;
          manual.push(points);
        }
        else pending += 1;
      }
      if (!manual.length) return { replanned: 0, unresolved: 0, pending };
      const geometry = this._liveGeometry();
      const autos = [...this.edgeData].filter(([, info]) => !usesStoredManualRoute(info) && info._autoPlan?.points);
      const affected = new Set(autos.filter(([, info]) => sharedRouteLength(info._autoPlan.points, manual) > 0.001).map(([id]) => id));
      if (!affected.size) {
        this._reflowAutomaticLabels(manual);
        return { replanned: 0, unresolved: 0, pending };
      }
      // Keep unchanged auto paths fixed first. Conflicting paths are removed
      // from the occupied set and replaced in deterministic edge order, so each
      // later path sees every earlier replacement instead of stale geometry.
      const occupied = [...manual, ...autos.filter(([id]) => !affected.has(id)).map(([, edge]) => edge._autoPlan.points)];
      let replanned = 0, unresolved = 0;
      for (const [id, info] of autos) {
        if (!affected.has(id)) continue;
        const cell = this.graph.getCellById(id);
        if (!cell) { unresolved += 1; occupied.push(info._autoPlan.points); continue; }
        const plan = this._planAutoRoute(info, geometry, info.sourceEndpoint?.side || 'auto', info.targetEndpoint?.side || 'auto', occupied);
        if (!plan || !plan.clear || plan.shared > 0.001) {
          unresolved += 1;
          occupied.push(info._autoPlan.points);
          continue;
        }
        info._autoPlan = plan;
        this._applyPlanToCell(cell, plan);
        occupied.push(plan.points);
        replanned += 1;
      }
      const blockedLabels = this._reflowAutomaticLabels(manual);
      if (blockedLabels.length) this._call('onStatus', { text: `Connection labels have no clear location and were hidden: ${blockedLabels.slice(0, 5).join(', ')}${blockedLabels.length > 5 ? ', …' : ''}.`, kind: 'warn' });
      if (unresolved) this._call('onStatus', { text: `${unresolved} automatic connection(s) still overlap a manual route.`, kind: 'warn' });
      return { replanned, unresolved, pending };
    }

    sync(diagram, meta = {}) {
      if (!this.graph || !diagram) return;
      const epoch = ++this._syncEpoch;
      this._clearAlignmentGuides();
      const levelChanged = this.levelId !== meta.levelId;
      this.levelId = meta.levelId || this.levelId;
      const nodes = Array.isArray(diagram.nodes) ? diagram.nodes : [];
      const edges = (Array.isArray(diagram.edges) ? diagram.edges : [])
        .map((edge) => ({ ...edge, _projectionLevelId: this.levelId }));
      const nodeKeys = new Set(nodes.map((node) => node.key));
      const edgeKeys = new Set(edges.map((edge) => edge.key));
      let blockedRoutes = 0;
      let blockedRouteIds = [];
      this.syncing = true;
      try {
        const update = () => {
          // Remove stale cells first so edges that reference removed nodes are
          // disconnected deterministically.
          for (const id of [...this.edgeData.keys()]) {
            if (!edgeKeys.has(id)) {
              this.graph.removeEdge(id);
              this.edgeData.delete(id);
            }
          }
          for (const id of [...this.nodeData.keys()]) {
            if (!nodeKeys.has(id)) {
              this.graph.removeNode(id);
              this.nodeData.delete(id);
            }
          }
          for (const node of nodes) {
            // Normalise the context role once, at ingestion: a node typed
            // `boundary` without `external: true` is still a context reference.
            // Every later guard (interacting, selection filter, hover, menus,
            // label editors, delete/duplicate) reads `info.external`, so the
            // normalized copy keeps them all in agreement with the styling and
            // the wording helper. The projection payload itself is not changed.
            const entry = isBoundaryNode(node) && node.external !== true ? { ...node, external: true } : node;
            let cell = this.graph.getCellById(entry.key);
            const nodeInfo = this.nodeData.get(entry.key);
            if (cell && (!cell.isNode() || (nodeInfo && nodeInfo.shape !== entry.shape))) {
              this.graph.removeNode(entry.key);
              this.nodeData.delete(entry.key);
              cell = null;
            }
            if (!cell) {
              cell = this.graph.addNode(this._nodeMetadata(entry, false));
            } else {
              cell.setPosition(entry.x, entry.y);
              cell.resize(Math.max(20, entry.width), Math.max(16, entry.height));
              const style = nodeStyle(entry, false, this._isDarkTheme());
              cell.attr(style.attrs);
              const displayLabel = nodeDisplayLabel(entry);
              if (cell.getLabel() !== displayLabel) cell.setLabel(displayLabel, { silent: true });
              // A cell can change role across levels (the same object is a real
              // module on one level and a boundary reference on another), so the
              // port set is synchronised, not only set at creation time.
              const boundaryNow = isBoundaryNode(entry);
              const portCount = cell.getPorts().length;
              if (boundaryNow && portCount) cell.setPropByPath('ports/items', []);
              else if (!boundaryNow && !portCount) cell.setPropByPath('ports/items', PORTS.items.map((item) => ({ ...item })));
              cell.setData({
                kind: 'object', objectId: entry.objectId, nodeKey: entry.key, type: entry.type,
                shape: entry.shape, sourceKey: entry.sourceKey, external: boundaryNow,
                hasChildren: Boolean(entry.hasChildren), childDesign: Boolean(entry.childDesign),
              });
            }
            this.nodeData.set(entry.key, entry);
          }
          const nodeGeometry = new Map(
            nodes.map((node) => [node.key, node]),
          );
          const previousRoutes = explicitManualRuns(edges);
          for (const edge of edges) {
            let cell = this.graph.getCellById(edge.key);
            if (cell && !cell.isEdge()) {
              this.graph.removeEdge(edge.key);
              this.edgeData.delete(edge.key);
              cell = null;
            }
            const metadata = this._edgeMetadata(edge, nodeGeometry, previousRoutes);
            if (metadata.data.routeWarning) blockedRoutes += 1;
            if (!cell) {
              cell = this.graph.addEdge(metadata);
            } else {
              cell.setSource(metadata.source);
              cell.setTarget(metadata.target);
              cell.attr(metadata.attrs);
              cell.setRouter(metadata.router);
              cell.setConnector(metadata.connector);
              cell.setVertices(metadata.vertices || []);
              cell.setLabels(metadata.labels);
              cell.setData(metadata.data);
              cell.setZIndex(metadata.zIndex);
            }
            this.edgeData.set(edge.key, { ...edge, _autoPlan: metadata.data.autoPlan || null });
          }
          this._reflowAutomaticLabels();
          blockedRouteIds = [...this.edgeData].filter(([id]) => this.graph.getCellById(id)?.getData()?.routeWarning)
            .map(([id, info]) => info.connectionId || id);
          blockedRoutes = blockedRouteIds.length;
        };
        if (typeof this.graph.batchUpdate === 'function') this.graph.batchUpdate(update);
        else update();
      } finally {
        this.syncing = false;
      }
      if (blockedRoutes) {
        this._call('onStatus', {
          text: `Automatic connections need route or label review: ${blockedRouteIds.slice(0, 5).join(', ')}${blockedRoutes > 5 ? ', …' : ''}.`,
          kind: 'warn',
        });
      }
      this._applyConnectAffordance();
      this._applyConnectSourceHighlight();
      if (meta.selection) this.applySelection(meta.selection);
      requestAnimationFrame(() => {
        if (this._destroyed || epoch !== this._syncEpoch) return;
        if (!this.gestureActive && !this.pointerDown) {
          const routeGeometryDeadline = Date.now() + 1500;
          const inspect = () => {
            if (this._destroyed || epoch !== this._syncEpoch || this.gestureActive || this.pointerDown) return;
            const result = this._reconcileRenderedManualRoutes();
            if (result.pending && Date.now() < routeGeometryDeadline) {
              // X6 may create the edge view before its orth-router has expanded
              // the manual route into source/target points and bends. Three
              // animation frames were not enough for larger diagrams, which
              // left automatic labels on top of the late-rendered manual path.
              // Retry asynchronously without blocking input, and stop when the
              // current projection changes or the bounded geometry window ends.
              setTimeout(() => requestAnimationFrame(inspect), 50);
            } else if (result.pending && [...this.edgeData.values()].some((edge) => !usesStoredManualRoute(edge))) {
              this._call('onStatus', { text: 'Some manual routes have no rendered geometry yet; automatic-route clearance is unverified.', kind: 'warn' });
            }
          };
          inspect();
        }
        if (meta.selection) this.applySelection(meta.selection);
        if (levelChanged || meta.forceViewport) {
          if (meta.viewport) this.setViewport(meta.viewport);
          else this.fitContent();
        }
        this._queueViewport(true);
      });
    }

    _contentBounds() {
      if (!this.graph || !this.graph.getNodes().length) return null;
      const base = this.graph.getContentArea();
      if (!base || !(base.width > 0) || !(base.height > 0)) return null;
      let left = base.x;
      let top = base.y;
      let right = base.x + base.width;
      let bottom = base.y + base.height;
      const include = (l, t, r, b) => {
        if (![l, t, r, b].every((value) => Number.isFinite(value)) || r <= l || b <= t) return;
        if (l < left) left = l;
        if (t < top) top = t;
        if (r > right) right = r;
        if (b > bottom) bottom = b;
      };
      for (const [id, info] of this.nodeData) {
        const cell = this.graph.getCellById(id);
        const bbox = cell?.getBBox?.();
        const liveNode = bbox ? { ...info, x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height } : info;
        const title = boundaryTitleRect(liveNode);
        if (title) include(title.left, title.top, title.right, title.bottom);
      }
      for (const [id, info] of this.edgeData) {
        const cell = this.graph.getCellById(id);
        if (!cell) continue;
        const labels = typeof cell.getLabels === 'function' ? cell.getLabels() : [];
        if (!labels || !labels.length) continue;
        const planned = info._autoPlan?.label;
        if (planned && planned.anchor && Number.isFinite(planned.width) && Number.isFinite(planned.height)) {
          include(
            planned.anchor.x - planned.width / 2,
            planned.anchor.y - planned.height / 2,
            planned.anchor.x + planned.width / 2,
            planned.anchor.y + planned.height / 2,
          );
          continue;
        }
        const raw = labels[0];
        const text = raw?.attrs?.label?.text || info.label || '';
        if (!text) continue;
        const poly = this._polylineForEdge(cell);
        if (!Array.isArray(poly) || !poly.length) continue;
        const pos = raw?.position;
        const distance = typeof pos === 'number' ? pos : (typeof pos?.distance === 'number' ? pos.distance : 0.5);
        const anchor = distance <= 1 ? pointAtRatio(poly, distance) : pointAtRatio(poly, 0.5);
        if (!anchor) continue;
        const ox = typeof pos?.offset === 'object' ? (Number(pos.offset?.x) || 0) : 0;
        const oy = typeof pos?.offset === 'object' ? (Number(pos.offset?.y) || 0) : (Number(pos?.offset) || 0);
        const w = Math.max(28, String(text).length * 5.4 + 12);
        const h = LABEL_HEIGHT;
        include(anchor.x + ox - w / 2, anchor.y + oy - h / 2, anchor.x + ox + w / 2, anchor.y + oy + h / 2);
      }
      return { x: left, y: top, width: right - left, height: bottom - top };
    }

    getContentScreenBounds() {
      const content = this._contentBounds();
      if (!content || !this.graph) return null;
      const matrix = this.graph.matrix();
      const left = matrix.a * content.x + matrix.e;
      const top = matrix.d * content.y + matrix.f;
      const right = matrix.a * (content.x + content.width) + matrix.e;
      const bottom = matrix.d * (content.y + content.height) + matrix.f;
      return { left, top, right, bottom, width: right - left, height: bottom - top };
    }

    fitContent() {
      const result = this.fitAll();
      return result;
    }

    // Fit All keeps the hard promise: every module and connection stays inside
    // the *unobscured* drawing area (drawer insets included), never magnified
    // past 105%.  When that promise needs a scale below the practical text
    // threshold the result reports it, so the workbench can offer a readable
    // alternative instead of presenting the overview as a successful fit.
    fitAll() {
      if (!this.graph) return { scale: 1, readable: true, contained: true };
      const area = this.syncSize();
      if (!this.graph.getNodes().length) {
        this._setMatrix(1, 0, 0);
        this._queueViewport(true);
        return { scale: 1, readable: true, contained: true, empty: true };
      }
      const base = this.graph.getContentArea();
      const content = this._contentBounds() || base;
      if (!base || !(base.width > 0) || !(base.height > 0)) {
        this._setMatrix(1, 0, 0);
        this._queueViewport(true);
        return { scale: 1, readable: true, contained: true, empty: true };
      }
      // Fit the projected content into the usable drawing area. Respect any
      // overlaid panels (such as the compact Details or Library drawers) and
      // padding. Full containment is guaranteed: no minimum zoom floor is
      // enforced that would clip sparse or large content, while preserving the
      // 1.05 upper zoom cap, centering the cell geometry in the visible canvas,
      // and keeping protruding edge/boundary labels inside the unobscured strip.
      const cx = base.x + base.width / 2;
      const cy = base.y + base.height / 2;
      const halfSpanX = Math.max(base.width / 2, cx - content.x, (content.x + content.width) - cx);
      const halfSpanY = Math.max(base.height / 2, cy - content.y, (content.y + content.height) - cy);
      const padding = 48;
      const padX = Math.min(padding, Math.max(8, Math.floor((area.visibleWidth - 40) / 2)));
      const padY = Math.min(padding, Math.max(8, Math.floor((area.height - 40) / 2)));
      const usableWidth = Math.max(24, area.visibleWidth - padX * 2);
      const usableHeight = Math.max(24, area.height - padY * 2);
      const labelPadX = Math.min(16, padX);
      const labelPadY = Math.min(16, padY);
      const labelHalfWidth = Math.max(12, area.visibleWidth / 2 - labelPadX);
      const labelHalfHeight = Math.max(12, area.height / 2 - labelPadY);
      const scale = Math.min(
        1.05,
        usableWidth / base.width,
        usableHeight / base.height,
        labelHalfWidth / halfSpanX,
        labelHalfHeight / halfSpanY,
      );
      const tx = area.leftInset + area.visibleWidth / 2 - scale * cx;
      const ty = area.height / 2 - scale * cy;
      this._setMatrix(scale, tx, ty);
      this._queueViewport(true);
      return {
        scale,
        readable: scale >= READABLE_SCALE,
        contained: true,
        visibleWidth: area.visibleWidth,
        leftInset: area.leftInset,
        rightInset: area.rightInset,
        contentWidth: content.width,
        contentHeight: content.height,
      };
    }

    // Locate one object at a readable scale: centre it in the unobscured area
    // without dropping below the readability floor.  This is the concrete
    // recovery action offered when a whole-level Fit All is too small to read.
    focusObject(objectId, { scale = READABLE_SCALE } = {}) {
      if (!this.graph) return null;
      const entry = [...this.nodeData.entries()].find(([, info]) => info.objectId === objectId);
      if (!entry) return null;
      const cell = this.graph.getCellById(entry[0]);
      if (!cell) return null;
      const area = this.syncSize();
      const next = Math.min(1.05, Math.max(READABLE_SCALE, Number(scale) || READABLE_SCALE));
      const bbox = cell.getBBox();
      // Same container-relative frame Fit uses: graph matrix e/f are offsets
      // inside the host, and _visibleArea() reports insets in that frame too.
      const tx = area.leftInset + area.visibleWidth / 2 - next * (bbox.x + bbox.width / 2);
      const ty = area.height / 2 - next * (bbox.y + bbox.height / 2);
      this._setMatrix(next, tx, ty);
      this._queueViewport(true);
      return { scale: next, readable: next >= READABLE_SCALE, objectId };
    }

    // The honest alternative to a sub-threshold Fit All: keep the readability
    // floor and centre the content, so the middle of the level is legible and
    // the rest is reachable by panning instead of pretending 12% is usable.
    zoomReadable() {
      if (!this.graph) return null;
      const area = this.syncSize();
      if (!this.graph.getNodes().length) return { scale: 1, readable: true, contained: true, empty: true };
      const content = this._contentBounds();
      if (!content || !(content.width > 0) || !(content.height > 0)) return null;
      const next = READABLE_SCALE;
      const tx = area.leftInset + area.visibleWidth / 2 - next * (content.x + content.width / 2);
      const ty = area.height / 2 - next * (content.y + content.height / 2);
      this._setMatrix(next, tx, ty);
      this._queueViewport(true);
      return { scale: next, readable: true, contained: false, visibleWidth: area.visibleWidth };
    }

    hasObject(objectId) {
      if (!objectId) return false;
      for (const [, info] of this.nodeData) if (info.objectId === objectId) return true;
      return false;
    }

    // Client-space description of the canvas not hidden by a side drawer.
    // `visibleWidth` is what Fit/zoom/insertion should target; the host width
    // alone includes any overlaid panels. Read `_hostRect()` (`#canvasHost`)
    // rather than `#canvas` directly because X6's `transform.resize()` stamps
    // inline pixel dimensions onto `#canvas`, which lag layout changes until
    // X6's debounced ResizeObserver runs.
    _visibleArea() {
      const rect = this._hostRect();
      const docBody = this.container?.ownerDocument?.body;
      const host = this.host && this.host !== docBody ? this.host : this.container;
      const width = Number(rect.width) > 0 ? Number(rect.width) : (host?.clientWidth || this.container.clientWidth || 900);
      const height = Number(rect.height) > 0 ? Number(rect.height) : (host?.clientHeight || this.container.clientHeight || 600);
      const leftInset = Math.min(Math.max(0, this.leftInset || 0), Math.max(0, width - 40));
      const rightInset = Math.min(Math.max(0, this.rightInset || 0), Math.max(0, width - leftInset - 40));
      return {
        left: Number(rect.left) || 0,
        top: Number(rect.top) || 0,
        width,
        height,
        inset: leftInset + rightInset,
        leftInset,
        rightInset,
        visibleWidth: Math.max(40, width - leftInset - rightInset),
      };
    }

    _setMatrix(scale, tx, ty) {
      this.syncing = true;
      try {
        this.graph.matrix({ a: scale, b: 0, c: 0, d: scale, e: tx, f: ty });
      } finally {
        this.syncing = false;
      }
    }

    // Panel toggles change the visible strip without changing zoom or layout.
    // Pan minimally so content hidden under a drawer becomes visible;
    // leave zoom alone, and never move content that does not fit anyway.
    revealContentInVisibleArea(margin = 8) {
      if (!this.graph) return false;
      const area = this.syncSize();
      if (!this.graph.getNodes().length) return false;
      const content = this._contentBounds();
      if (!content || !(content.width > 0) || !(content.height > 0)) return false;
      // Convert through the graph matrix directly: the drawing rectangle is
      // `matrix * local + container origin`, so this works in both the real
      // webview and headless environments.
      const matrix = this.graph.matrix();
      const left = matrix.a * content.x + matrix.e;
      const right = matrix.a * (content.x + content.width) + matrix.e;
      const onScreenWidth = right - left;
      const visibleLeft = area.leftInset + margin;
      const visibleRight = area.leftInset + area.visibleWidth - margin;
      if (onScreenWidth > visibleRight - visibleLeft) return false;
      let dx = 0;
      if (right > visibleRight) dx = visibleRight - right;
      else if (left < visibleLeft) dx = Math.min(visibleLeft - left, visibleRight - right);
      if (Math.abs(dx) < 0.5) return false;
      this.graph.translateBy(dx, 0);
      this._queueViewport(true);
      return true;
    }

    getViewport() {
      if (!this.graph) return { scale: 1, tx: 0, ty: 0 };
      const scale = this.graph.zoom();
      const translate = this.graph.translate();
      return { scale, tx: translate.tx, ty: translate.ty };
    }

    setViewport(viewport) {
      if (!this.graph || !viewport) return;
      const scale = clamp(Number(viewport.scale) || 1, 0.25, 2.4);
      this.syncing = true;
      try {
        if (typeof this.graph.matrix === 'function') {
          this.graph.matrix({ a: scale, b: 0, c: 0, d: scale, e: Number(viewport.tx) || 0, f: Number(viewport.ty) || 0 });
        } else {
          this.graph.zoom(scale, { absolute: true });
          this.graph.translate(Number(viewport.tx) || 0, Number(viewport.ty) || 0);
        }
      } finally {
        this.syncing = false;
      }
      this._queueViewport(true);
    }

    _queueViewport(immediate) {
      if (this.syncing) return;
      const report = () => {
        const viewport = this.getViewport();
        this._lastViewport = viewport;
        this._call('onViewport', { levelId: this.levelId, viewport });
      };
      clearTimeout(this._viewportTimer);
      if (immediate) report();
      else this._viewportTimer = setTimeout(report, 180);
    }

    selectAll() {
      if (!this.graph) return;
      const plugin = this.graph.getPlugin('selection');
      if (!plugin) return;
      const cells = [...this.nodeData.keys()].filter((id) => !this.nodeData.get(id).external);
      plugin.reset(cells);
    }

    clearSelection() {
      const plugin = this.graph?.getPlugin('selection');
      if (plugin) plugin.clean();
    }

    cancelGesture() {
      if (!this.graph) return false;
      this._clearAlignmentGuides();
      const tempIds = [...this._tempEdges];
      // Escape is an explicit user cancel: suppress the "released over empty
      // canvas" warning the removal handler would otherwise emit.
      this._suppressWireStatus = tempIds.length > 0;
      for (const id of tempIds) {
        try { this.graph.removeEdge(id); } catch {}
      }
      this._tempEdges.clear();
      this._tempGesture = null;
      this._suppressWireStatus = false;
      if (tempIds.length && this._lastPointer) {
        // Let X6's own connecting controller finish and clear its highlight
        // state; removing only the temporary edge would leave a live gesture.
        try {
          document.dispatchEvent(new MouseEvent('mouseup', {
            bubbles: true,
            clientX: this._lastPointer.clientX,
            clientY: this._lastPointer.clientY,
          }));
        } catch {}
      }
      const hadEditor = Boolean(this.inlineEditor);
      if (hadEditor) this.closeLabelEditor(false);
      return tempIds.length > 0 || hadEditor;
    }

    locate({ objectId, connectionId }) {
      if (!this.graph) return;
      const plugin = this.graph.getPlugin('selection');
      const cells = [];
      for (const [id, info] of this.nodeData) if (objectId && info.objectId === objectId) cells.push(id);
      for (const [id, info] of this.edgeData) if (connectionId && info.connectionId === connectionId) cells.push(id);
      if (plugin && cells.length) plugin.reset(cells);
      if (cells.length) {
        const cell = this.graph.getCellById(cells[0]);
        if (cell) this.graph.centerCell(cell);
      }
    }

    setWritable(writable) {
      this.writable = Boolean(writable) && !this.readOnly;
      this._clearAlignmentGuides();
      const transform = this.graph?.getPlugin('transform');
      const selection = this.graph?.getPlugin('selection');
      if (transform) {
        if (this.writable) transform.enable();
        else transform.clearWidgets(), transform.disable();
      }
      if (selection) {
        if (this.writable) { selection.enable(); selection.enableSelectionMovable(); }
        else selection.disableSelectionMovable();
      }
      this.container.classList.toggle('canvas-locked', !this.writable);
      this._applyConnectAffordance();
      this._applyConnectSourceHighlight();
    }

    setConnectMode(enabled) {
      this.connectMode = Boolean(enabled);
      this._lastNodeClick = null;
      this._clearAlignmentGuides();
      if (!this.connectMode) this.connectSourceObjectId = null;
      this._applyConnectAffordance();
      this._applyConnectSourceHighlight();
    }

    // A pending two-click source needs a persistent canvas mark; the hint text
    // alone is easy to lose while moving the pointer to the target.
    setConnectSource(objectId) {
      this.connectSourceObjectId = objectId || null;
      this._applyConnectSourceHighlight();
    }

    _applyConnectSourceHighlight() {
      if (!this.graph) return;
      const dark = this._isDarkTheme();
      for (const [cellId, info] of this.nodeData) {
        const cell = this.graph.getCellById(cellId);
        if (!cell) continue;
        const style = nodeStyle(info, false, dark);
        const isSource = Boolean(this.connectSourceObjectId) && info.objectId === this.connectSourceObjectId;
        try {
          cell.attr('body/stroke', isSource ? (dark ? '#60a5fa' : '#2563eb') : style.attrs.body.stroke);
          cell.attr('body/strokeWidth', isSource ? 2.5 : style.attrs.body.strokeWidth);
          cell.attr('body/strokeDasharray', isSource ? '7 3' : style.attrs.body.strokeDasharray);
        } catch {
          // Ignore cells removed during a sync.
        }
      }
    }

    // The whole shape becomes a connectable magnet only while the Connect tool
    // is active. In Select mode the body stays draggable, like Visio's pointer
    // versus connector tools.
    _applyConnectAffordance() {
      if (!this.graph) return;
      const connectable = Boolean(this.connectMode) && this.writable && !this.readOnly;
      for (const node of this.graph.getNodes()) {
        try {
          // Removing the attribute (null) restores ordinary dragging; keeping a
          // literal false would leave X6 treating the body as a magnet target.
          node.attr('body/magnet', connectable ? true : null);
          node.attr('body/cursor', connectable ? 'crosshair' : this.writable ? 'move' : 'default');
        } catch {
          // Ignore cells that were removed during a sync.
        }
      }
      this.container.classList.toggle('connect-mode', Boolean(this.connectMode));
    }

    zoomBy(factor, center) {
      if (!this.graph) return;
      this._zoomTo(clamp(this.graph.zoom() * Number(factor || 1), 0.25, 2.4), center);
    }

    zoomReset() {
      if (!this.graph) return;
      this._zoomTo(1);
    }

    // Zoom around the centre of the visible canvas (or the pointer) without
    // moving the point under that anchor, so drawing does not drift off-screen
    // or recentre under the Details drawer.
    _zoomTo(next, center) {
      if (!this.graph) return;
      const scale = this.graph.zoom() || 1;
      const translate = this.graph.translate();
      const area = this._visibleArea();
      const anchorX = center && Number.isFinite(center.x) ? center.x - area.left : area.leftInset + area.visibleWidth / 2;
      const anchorY = center && Number.isFinite(center.y) ? center.y - area.top : area.height / 2;
      const tx = anchorX - ((anchorX - translate.tx) * next) / scale;
      const ty = anchorY - ((anchorY - translate.ty) * next) / scale;
      this._setMatrix(next, tx, ty);
      this._queueViewport(true);
    }

    startLabelEditorForObject(objectId) {
      if (!objectId || !this.graph) return false;
      for (const [id, info] of this.nodeData) {
        if (info.objectId !== objectId) continue;
        // Boundary references are derived context; they have no editable label
        // at this level, so the caller gets false instead of a silent no-op.
        if (info.external) return false;
        const cell = this.graph.getCellById(id);
        if (!cell) return false;
        this.startLabelEditor(cell);
        return true;
      }
      return false;
    }

    _connectionEditorRect(anchorClient, value) {
      const rect = this._hostRect();
      const ax = anchorClient.x - rect.left;
      const ay = anchorClient.y - rect.top;
      const textWidth = String(value || '').length * 7 + 28;
      const width = Math.min(280, Math.max(140, textWidth));
      const height = 36;
      const visibleLeft = Math.max(4, (this.leftInset || 0) + 4);
      const visibleRight = Math.max(visibleLeft + width + 4, rect.width - (this.rightInset || 0));
      const editorWidth = Math.min(width, Math.max(100, visibleRight - visibleLeft - 4));
      const obstacles = [];
      for (const [id, info] of this.nodeData) {
        if (info.external) continue;
        const cell = this.graph.getCellById(id);
        if (!cell) continue;
        const bbox = cell.getBBox();
        const topLeft = this.graph.localToClient(bbox.x, bbox.y);
        const bottomRight = this.graph.localToClient(bbox.x + bbox.width, bbox.y + bbox.height);
        const left = Math.min(topLeft.x, bottomRight.x) - rect.left - 8;
        const top = Math.min(topLeft.y, bottomRight.y) - rect.top - 8;
        obstacles.push({
          left,
          top,
          width: Math.abs(bottomRight.x - topLeft.x) + 16,
          height: Math.abs(bottomRight.y - topLeft.y) + 16,
        });
      }
      const overlapArea = (a, b) => {
        const width = Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left));
        const height = Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top));
        return width * height;
      };
      const candidates = [];
      for (const gap of [12, 28, 48, 72]) {
        candidates.push({ left: ax - editorWidth / 2, top: ay - height - gap });
        candidates.push({ left: ax - editorWidth / 2, top: ay + gap });
        candidates.push({ left: ax + gap, top: ay - height / 2 });
        candidates.push({ left: ax - editorWidth - gap, top: ay - height / 2 });
        candidates.push({ left: ax + gap, top: ay - height - gap });
        candidates.push({ left: ax - editorWidth - gap, top: ay - height - gap });
        candidates.push({ left: ax + gap, top: ay + gap });
        candidates.push({ left: ax - editorWidth - gap, top: ay + gap });
      }
      candidates.push({ left: ax - editorWidth / 2, top: ay - height / 2 });
      let best = null;
      candidates.forEach((candidate, index) => {
        const left = Math.min(Math.max(visibleLeft, candidate.left), Math.max(visibleLeft, visibleRight - editorWidth - 4));
        const top = Math.min(Math.max(4, candidate.top), Math.max(4, rect.height - height - 4));
        const box = { left, top, width: editorWidth, height };
        const overlap = obstacles.reduce((sum, obstacle) => sum + overlapArea(box, obstacle), 0);
        const distance = Math.hypot((left + editorWidth / 2) - ax, (top + height / 2) - ay);
        const score = overlap * 1e6 + distance + index * 0.01;
        if (!best || score < best.score) best = { ...box, score };
      });
      return best || { left: Math.max(visibleLeft, ax - editorWidth / 2), top: Math.max(4, ay + 12), width: editorWidth, height };
    }

    startConnectionLabelEditor(connectionId, clientPoint = null) {
      if (!connectionId || !this.graph) return false;
      for (const [id, info] of this.edgeData) {
        if (info.connectionId !== connectionId) continue;
        const cell = this.graph.getCellById(id);
        if (!cell) return false;
        let anchor = null;
        if (clientPoint && Number.isFinite(clientPoint.clientX) && Number.isFinite(clientPoint.clientY)) {
          const local = this.graph.clientToLocal(clientPoint.clientX, clientPoint.clientY);
          anchor = this._nearestPointOnEdge(cell, local);
        }
        const client = anchor ? this.graph.localToClient(anchor.x, anchor.y) : null;
        this.startLabelEditor(cell, client ? { clientX: client.x, clientY: client.y } : null);
        return true;
      }
      return false;
    }

    _closestPointOnSegment(point, start, end) {
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const length = dx * dx + dy * dy;
      if (!length) return { x: start.x, y: start.y };
      const t = clamp(((point.x - start.x) * dx + (point.y - start.y) * dy) / length, 0, 1);
      return { x: start.x + t * dx, y: start.y + t * dy };
    }

    _nearestPointOnEdge(edge, point) {
      const points = this._polylineForEdge(edge);
      let best = { point: points[0], distance: Infinity };
      for (let index = 0; index < points.length - 1; index += 1) {
        const candidate = this._closestPointOnSegment(point, points[index], points[index + 1]);
        const distance = Math.hypot(point.x - candidate.x, point.y - candidate.y);
        if (distance < best.distance) best = { point: candidate, distance };
      }
      return best.point;
    }

    startLabelEditor(cell, event) {
      if (!cell || this.readOnly || !this.writable) return;
      this.closeLabelEditor(false);
      const isNode = cell.isNode();
      const info = isNode ? this.nodeData.get(cell.id) : this.edgeData.get(cell.id);
      if (!info) return;
      // Boundary references belong to another level's module; their label is
      // derived context and must not be renamed from this level's canvas.
      if (isNode && info.external) return;
      const value = isNode ? cell.getLabel() : cell.getLabels()?.[0]?.attrs?.label?.text || '';
      const rect = this._hostRect();
      let left = 0; let top = 0; let width = 220; let height = 38;
      if (isNode) {
        const bbox = cell.getBBox();
        const client = this.graph.localToClient(bbox.x, bbox.y);
        left = client.x - rect.left;
        top = client.y - rect.top;
        width = Math.max(90, bbox.width * this.graph.zoom());
        height = Math.max(30, Math.min(80, bbox.height * this.graph.zoom()));
      } else {
        // Anchor to the clicked point/nearest point on the routed line, never
        // the connection bbox centre (which sits on top of module labels).
        let anchor = null;
        if (event && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
          const local = this.graph.clientToLocal(event.clientX, event.clientY);
          anchor = this._nearestPointOnEdge(cell, local);
        } else {
          const points = this._polylineForEdge(cell);
          anchor = points[Math.floor(points.length / 2)] || cell.getSourcePoint();
        }
        const client = this.graph.localToClient(anchor.x, anchor.y);
        const box = this._connectionEditorRect(client, value);
        left = box.left;
        top = box.top;
        width = box.width;
        height = box.height;
      }
      const editorWidth = Math.max(90, Math.min(320, width));
      const editorHeight = Math.max(24, Math.min(60, height));
      const visibleLeft = Math.max(4, (this.leftInset || 0) + 4);
      const visibleRight = Math.max(visibleLeft + 90, rect.width - (this.rightInset || 0));
      left = Math.min(Math.max(visibleLeft, left), Math.max(visibleLeft, visibleRight - editorWidth - 4));
      top = Math.min(Math.max(4, top), Math.max(4, rect.height - editorHeight - 4));
      const editor = document.createElement('input');
      editor.className = 'inline-editor';
      editor.value = value;
      editor.style.left = `${left}px`;
      editor.style.top = `${top}px`;
      editor.style.width = `${editorWidth}px`;
      editor.style.height = `${editorHeight}px`;
      this.container.appendChild(editor);
      this.inlineEditor = { element: editor, cell, info, isNode, original: value };
      editor.focus();
      editor.select();
      const commit = () => this.closeLabelEditor(true);
      editor.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
        else if (ev.key === 'Escape') { ev.preventDefault(); this.closeLabelEditor(false); }
        ev.stopPropagation();
      });
      editor.addEventListener('blur', commit);
    }

    closeLabelEditor(commit) {
      const editor = this.inlineEditor;
      if (!editor) return;
      this.inlineEditor = null;
      const { element, cell, info, isNode, original } = editor;
      const value = element.value;
      element.remove();
      if (!commit) {
        if (isNode) cell.setLabel(original, { silent: true });
        else cell.setLabels(original ? [{ attrs: { label: { text: original } } }] : []);
        return;
      }
      if (value === original) return;
      if (isNode) {
        this._call('onEditLabel', { objectId: info.objectId, value });
      } else {
        this._call('onEditConnectionLabel', { connectionId: info.connectionId, value });
      }
    }

    centerOnObject(objectId) {
      for (const [id, info] of this.nodeData) {
        if (info.objectId === objectId) {
          const cell = this.graph.getCellById(id);
          if (cell) this.graph.centerCell(cell);
          return;
        }
      }
    }

    destroy() {
      this._destroyed = true;
      if (this._themeObserver) {
        try { this._themeObserver.disconnect(); } catch {}
        this._themeObserver = null;
      }
      clearTimeout(this.hoverTimer);
      clearTimeout(this._viewportTimer);
      for (const timer of Object.values(this._activationTimers || {})) clearTimeout(timer);
      this._activationTimers = {};
      document.removeEventListener('mousedown', this._onDocumentMouseDown, true);
      document.removeEventListener('mousemove', this._onDocumentMouseMove, true);
      document.removeEventListener('mouseup', this._onDocumentMouseUp, false);
      this.container.removeEventListener('click', this._onHostClick, true);
      this.host.removeEventListener('dblclick', this._onHostDblClick, true);
      if (this.inlineEditor) this.closeLabelEditor(false);
      if (this._alignmentGuides?.root) this._alignmentGuides.root.remove();
      this._alignmentGuides = null;
      if (this.graph) {
        try { this.graph.dispose(); } catch {}
      }
      this.graph = null;
      this.container.innerHTML = '';
    }
  }

  global.AirtlX6Canvas = CanvasAdapter;
  global.AirtlCanvasSides = { SIDES, SIDE_LABEL, endpointAnchor, sideDirection };
})(window);
