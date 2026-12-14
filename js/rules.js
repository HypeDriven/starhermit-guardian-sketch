/* Guardian Sketch — pure deterministic rules engine.
 * No rendering, no DOM, no Date.now(): every transition derives from
 * (state, command) only. Usable from browser (window.GSRules) and Node.
 *
 * Core loop: inspect the hazard emitters, draw ink barriers within a
 * budget, then release the storm. The whole hazard simulation resolves
 * deterministically at release (fixed 60 Hz step, quantized inputs);
 * rendering later replays the recorded trace for cosmetics. The little
 * ink creature(s) must stay untouched for the full hazard timer.
 *
 * Physics notes: 2D page plane, +y up, floor at y=0. Only IEEE-754
 * primitives whose results ECMAScript pins down exactly (+ - * / and
 * the correctly-rounded Math.sqrt) are used, so replays agree across
 * engines. No Math.sin/cos/atan2 anywhere in this file.
 */
(function (root, factory) {
  var RNG = (typeof module === 'object' && module.exports) ? require('./rng.js') : root.GSRNG;
  var api = factory(RNG);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GSRules = api;
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this, function (RNG) {
  'use strict';

  var STATE_VERSION = 1;
  var DT = 1 / 60;            // fixed simulation step (seconds)
  var TRACE_SAMPLE = 2;       // record a trace frame every N ticks
  var MAX_POINTS = 160;       // per stroke
  var MIN_SEG = 2;            // min distance between consecutive stroke points
  var MIN_STROKE = 10;        // min total stroke length (units)
  var BOUNDS_PAD = 24;        // strokes may touch slightly outside the page
  var DESPAWN_MARGIN = 90;    // hazards leaving the page by this much vanish

  var SURVIVE_BASE = 500;     // win: kept every creature safe
  var ENDURANCE_PT = 1;       // per survived tick
  var BLOCK_PT = 40;          // per hazard that touched a barrier
  var INK_PT = 2;             // win: per unspent ink unit
  var CLEARANCE_CAP = 300;    // win: cap on the clearance bonus

  var TERMINAL = {
    SURVIVED: 'survived',
    MISSED_STAR: 'star-missed',
    HIT: 'creature-hit',
    RESIGN: 'resigned'
  };

  var INVALID = {
    ENDED: 'game-ended',
    BAD_CMD: 'unknown-command',
    BAD_SHAPE: 'malformed-command',
    PHASE: 'wrong-phase',
    BOUNDS: 'out-of-bounds',
    TOO_SHORT: 'stroke-too-short',
    TOO_MANY_POINTS: 'too-many-points',
    STROKE_LIMIT: 'stroke-limit',
    INK: 'ink-exhausted',
    LOOP: 'loop-required',
    KIND: 'tool-not-allowed'
  };

  var KINDS = ['wall', 'hinge', 'rope', 'rocket'];
  var CHAIN_STEP = 22;        // node spacing of hinge / rope strokes
  var ROCKET_R = 14;          // rocket body radius
  var ROCKET_DELAY = 24;      // ticks before ignition
  var ROCKET_BURN = 40;       // ticks of thrust
  var ROCKET_THRUST = 1100;   // units / s^2 along the aim line
  var ROCKET_MASS = 6;        // against a hazard's 1

  // ---------- helpers ----------

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  // Stable stringify: object keys sorted recursively → canonical hashing.
  function stableStringify(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) {
      var out = '[';
      for (var i = 0; i < v.length; i++) out += (i ? ',' : '') + stableStringify(v[i]);
      return out + ']';
    }
    var keys = Object.keys(v).sort(), s = '{';
    for (var k = 0; k < keys.length; k++) {
      s += (k ? ',' : '') + JSON.stringify(keys[k]) + ':' + stableStringify(v[keys[k]]);
    }
    return s + '}';
  }

  function hashState(state) {
    var copy = clone(state);
    delete copy.events;
    delete copy.trace;
    return RNG.hashString(stableStringify(copy));
  }

  function polyLength(pts) {
    var len = 0;
    for (var i = 1; i < pts.length; i++) {
      var dx = pts[i][0] - pts[i - 1][0], dy = pts[i][1] - pts[i - 1][1];
      len += Math.sqrt(dx * dx + dy * dy);
    }
    return len;
  }

  // ---------- config normalization ----------

  // cfg: { id, version, kind, name, seed,
  //   world:{w,h,gravity}, creatures:[{x,y,r}],
  //   obstacles:[{x1,y1,x2,y2,th}], emitters:[{x,y,dx,dy,speed,r,start,
  //   every,count,grav,rest,type}], ink:{budget,maxStrokes,thickness},
  //   simTicks, par:{score2,score3}, mechanics:{undo,hint}, theme, intro }
  function normalizeCfg(cfg) {
    if (!cfg || typeof cfg !== 'object') throw new Error('bad cfg');
    var c = clone(cfg);
    c.world = Object.assign({ w: 1000, h: 700, gravity: 1400 }, c.world || {});
    if (!Array.isArray(c.creatures) || !c.creatures.length) throw new Error('cfg needs creatures');
    c.creatures.forEach(function (cr) {
      if (!isFinite(cr.x) || !isFinite(cr.y) || !(cr.r > 0)) throw new Error('bad creature');
    });
    c.obstacles = (c.obstacles || []).map(function (o) {
      return { x1: o.x1, y1: o.y1, x2: o.x2, y2: o.y2, th: o.th || 16 };
    });
    if (!Array.isArray(c.emitters)) c.emitters = [];
    c.emitters.forEach(function (e) {
      var len = Math.sqrt(e.dx * e.dx + e.dy * e.dy);
      if (len > 0) { e.dx = e.dx / len; e.dy = e.dy / len; }
      else { e.dx = 0; e.dy = -1; }
      e.speed = e.speed == null ? 0 : e.speed;
      e.r = e.r || 15;
      e.start = e.start || 0;
      e.every = Math.max(1, e.every || 30);
      e.count = Math.max(1, e.count || 1);
      e.grav = e.grav == null ? 1 : e.grav;
      e.rest = e.rest == null ? 0.2 : e.rest;
      e.type = e.type || 'drop';
    });
    c.ink = Object.assign({ budget: 600, maxStrokes: 4, thickness: 12 }, c.ink || {});
    if (Array.isArray(c.ink.kinds)) {
      var kinds = c.ink.kinds.filter(function (k) { return KINDS.indexOf(k) >= 0; });
      c.ink.kinds = kinds.length ? kinds : ['wall'];
    } else delete c.ink.kinds;
    if (c.goal) {
      if (!isFinite(c.goal.x) || !isFinite(c.goal.y)) throw new Error('bad goal');
      c.goal = { x: c.goal.x, y: c.goal.y, r: c.goal.r > 0 ? c.goal.r : 34 };
    } else delete c.goal;
    c.simTicks = Math.max(60, Math.min(1800, c.simTicks || 360));
    c.mechanics = Object.assign({ undo: true, hint: true }, c.mechanics || {});
    return c;
  }

  // ---------- game creation ----------

  function createGame(cfg) {
    var c = normalizeCfg(cfg);
    return {
      v: STATE_VERSION,
      cfg: c,
      seed: (c.seed >>> 0) || 0,
      tick: 0,                 // monotonic command counter
      phase: 'draw',           // draw → done
      strokes: [],             // [{pts:[[x,y]..], len}]
      inkUsed: 0,
      elapsedDrawMs: 0,
      sim: null,               // {survivedTicks, blocked, minClear, hitCreature}
      trace: null,             // cosmetic replay data (excluded from hash)
      score: { survival: 0, endurance: 0, blocks: 0, clearance: 0, ink: 0, total: 0 },
      terminal: null,
      events: []
    };
  }

  // ---------- legality ----------

  function inkRemaining(state) {
    return Math.max(0, state.cfg.ink.budget - state.inkUsed);
  }

  // Sanitize a proposed stroke: quantize to ints, drop tiny segments.
  function turn(a, b, c) {
    return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  }

  function edgesMeet(a, b, c, d) {
    for (var axis = 0; axis < 2; axis++) {
      if (Math.max(a[axis], b[axis]) < Math.min(c[axis], d[axis]) ||
          Math.max(c[axis], d[axis]) < Math.min(a[axis], b[axis])) return false;
    }
    return turn(a, b, c) * turn(a, b, d) <= 0 && turn(c, d, a) * turn(c, d, b) <= 0;
  }

  function closeLoop(points) {
    if (points.length < 4) return false;
    var first = points[0];
    function distanceSquared(point) {
      var dx = first[0] - point[0], dy = first[1] - point[1];
      return dx * dx + dy * dy;
    }
    var distance = distanceSquared(points[points.length - 1]);
    if (distance > 28 * 28) return false;
    // A pen that travels slightly past the join still closes at the join.
    while (points.length > 4) {
      var previous = distanceSquared(points[points.length - 2]);
      if (previous >= distance) break;
      points.pop();
      distance = previous;
    }
    points[points.length - 1] = first;
    var edges = points.length - 1, twiceArea = 0;
    for (var i = 0; i < edges; i++) {
      var a = points[i], b = points[i + 1];
      if (a[0] === b[0] && a[1] === b[1]) return false;
      twiceArea += a[0] * b[1] - a[1] * b[0];
      for (var j = i + 2; j < edges; j++) {
        if (i === 0 && j === edges - 1) continue;
        if (edgesMeet(a, b, points[j], points[j + 1])) return false;
      }
    }
    return Math.abs(twiceArea) >= 800;
  }

  // Returns {pts, len} or a reason string.
  function sanitizeStroke(state, points) {
    if (!Array.isArray(points)) return INVALID.BAD_SHAPE;
    if (points.length > MAX_POINTS) return INVALID.TOO_MANY_POINTS;
    var w = state.cfg.world.w, h = state.cfg.world.h;
    var pts = [];
    for (var i = 0; i < points.length; i++) {
      var p = points[i];
      if (!Array.isArray(p) || p.length < 2 || !isFinite(p[0]) || !isFinite(p[1])) return INVALID.BAD_SHAPE;
      var x = Math.round(p[0]), y = Math.round(p[1]);
      if (x < -BOUNDS_PAD || x > w + BOUNDS_PAD || y < -BOUNDS_PAD || y > h + BOUNDS_PAD) return INVALID.BOUNDS;
      if (pts.length) {
        var dx = x - pts[pts.length - 1][0], dy = y - pts[pts.length - 1][1];
        if (dx * dx + dy * dy < MIN_SEG * MIN_SEG) continue; // dedupe jitter
      }
      pts.push([x, y]);
    }
    if (pts.length < 2) return INVALID.TOO_SHORT;
    if (state.cfg.closedLoop && !closeLoop(pts)) return INVALID.LOOP;
    var len = polyLength(pts);
    if (len < MIN_STROKE) return INVALID.TOO_SHORT;
    return { pts: pts, len: Math.round(len) };
  }

  function kindOf(stroke) { return stroke.kind || 'wall'; }
  function allowedKinds(state) { return state.cfg.ink.kinds || ['wall']; }

  function checkStroke(state, points, kind) {
    if (state.terminal) return INVALID.ENDED;
    if (state.phase !== 'draw') return INVALID.PHASE;
    if (kind != null && typeof kind !== 'string') return INVALID.KIND;
    if (allowedKinds(state).indexOf(kind || 'wall') < 0) return INVALID.KIND;
    var s = sanitizeStroke(state, points);
    if (typeof s === 'string') return s;
    if (state.strokes.length >= state.cfg.ink.maxStrokes) return INVALID.STROKE_LIMIT;
    if (s.len > inkRemaining(state)) return INVALID.INK;
    return null;
  }

  function legalActions(state) {
    if (state.terminal || state.phase !== 'draw') return [];
    var out = [{ type: 'resign' }];
    if (!state.cfg.closedLoop || state.strokes.length) out.unshift({ type: 'release' });
    if (state.strokes.length < state.cfg.ink.maxStrokes && inkRemaining(state) >= MIN_STROKE) {
      out.push({ type: 'stroke', inkRemaining: inkRemaining(state), strokesRemaining: state.cfg.ink.maxStrokes - state.strokes.length });
    }
    return out;
  }

  // ---------- simulation ----------

  // Collect the static collision segments (obstacles first, then strokes,
  // in stable order). Stroke thickness comes from the ink config.
  function collectSegments(state) {
    var segs = [];
    state.cfg.obstacles.forEach(function (o) {
      segs.push({ x1: o.x1, y1: o.y1, x2: o.x2, y2: o.y2, rad: o.th / 2, barrier: false });
    });
    var r = state.cfg.ink.thickness / 2;
    state.strokes.forEach(function (st) {
      if (kindOf(st) !== 'wall') return;
      for (var i = 1; i < st.pts.length; i++) {
        segs.push({
          x1: st.pts[i - 1][0], y1: st.pts[i - 1][1],
          x2: st.pts[i][0], y2: st.pts[i][1], rad: r, barrier: true
        });
      }
    });
    return segs;
  }

  // Circle (hazard h) vs segment; pushes out and reflects. Returns the
  // segment on contact, else null. Deterministic: sqrt is correctly rounded.
  function collideSeg(h, seg) {
    var dx = seg.x2 - seg.x1, dy = seg.y2 - seg.y1;
    var len2 = dx * dx + dy * dy;
    var t = 0;
    if (len2 > 0) {
      t = ((h.x - seg.x1) * dx + (h.y - seg.y1) * dy) / len2;
      if (t < 0) t = 0; else if (t > 1) t = 1;
    }
    var px = seg.x1 + t * dx, py = seg.y1 + t * dy;
    var ox = h.x - px, oy = h.y - py;
    var R = h.r + seg.rad;
    var d2 = ox * ox + oy * oy;
    if (d2 >= R * R) return null;
    var d = Math.sqrt(d2);
    var nx, ny;
    if (d > 1e-9) { nx = ox / d; ny = oy / d; }
    else { nx = 0; ny = 1; }
    h.x = px + nx * R;
    h.y = py + ny * R;
    var vn = h.vx * nx + h.vy * ny;
    if (vn < 0) {
      var k = (1 + h.rest) * vn;
      h.vx -= k * nx;
      h.vy -= k * ny;
      // tangential friction
      h.vx *= 0.995;
      h.vy *= 0.995;
    }
    return seg;
  }

  // ---------- moving ink: hinge / rope chains and rockets ----------

  // Points every `step` units along a polyline, ending on its last point.
  function resample(pts, step) {
    var out = [[pts[0][0], pts[0][1]]];
    var carry = 0;
    for (var i = 1; i < pts.length; i++) {
      var ax = pts[i - 1][0], ay = pts[i - 1][1];
      var dx = pts[i][0] - ax, dy = pts[i][1] - ay;
      var len = Math.sqrt(dx * dx + dy * dy);
      if (len === 0) continue;
      var at = step - carry;
      while (at <= len) {
        out.push([ax + dx * at / len, ay + dy * at / len]);
        at += step;
      }
      carry = len - (at - step);
    }
    var last = pts[pts.length - 1], tip = out[out.length - 1];
    var ex = last[0] - tip[0], ey = last[1] - tip[1];
    if (ex * ex + ey * ey > 16) out.push([last[0], last[1]]);
    else if (out.length > 1) out[out.length - 1] = [last[0], last[1]];
    return out;
  }

  function dist(ax, ay, bx, by) {
    var dx = bx - ax, dy = by - ay;
    return Math.sqrt(dx * dx + dy * dy);
  }

  function buildBodies(state) {
    var chains = [], rockets = [];
    var r = state.cfg.ink.thickness / 2;
    state.strokes.forEach(function (st) {
      var kind = kindOf(st);
      if (kind === 'hinge' || kind === 'rope') {
        var pts = resample(st.pts, CHAIN_STEP);
        if (pts.length < 2) return;
        var nodes = pts.map(function (p) { return { x: p[0], y: p[1], px: p[0], py: p[1] }; });
        var links = [];
        var reach = kind === 'hinge' ? 3 : 1;
        for (var k = 1; k <= reach; k++) {
          for (var i = 0; i + k < nodes.length; i++) {
            links.push({ a: i, b: i + k, rest: dist(nodes[i].x, nodes[i].y, nodes[i + k].x, nodes[i + k].y) });
          }
        }
        chains.push({ kind: kind, nodes: nodes, links: links, rad: r });
      } else if (kind === 'rocket') {
        var a = st.pts[0], b = st.pts[st.pts.length - 1];
        var d = dist(a[0], a[1], b[0], b[1]) || 1;
        rockets.push({ x: a[0], y: a[1], vx: 0, vy: 0, r: ROCKET_R,
          dx: (b[0] - a[0]) / d, dy: (b[1] - a[1]) / d });
      }
    });
    return { chains: chains, rockets: rockets };
  }

  function stepChain(ch, W, G) {
    var n = ch.nodes, i;
    var gy = G * 0.5 * DT * DT;
    for (i = 1; i < n.length; i++) {
      var p = n[i];
      var vx = (p.x - p.px) * 0.985, vy = (p.y - p.py) * 0.985 - gy;
      p.px = p.x; p.py = p.y;
      p.x += vx; p.y += vy;
    }
    for (var it = 0; it < 6; it++) {
      for (var l = 0; l < ch.links.length; l++) {
        var lk = ch.links[l], A = n[lk.a], B = n[lk.b];
        var dx = B.x - A.x, dy = B.y - A.y;
        var d = Math.sqrt(dx * dx + dy * dy);
        if (d < 1e-9) continue;
        var diff = (d - lk.rest) / d;
        var wa = lk.a === 0 ? 0 : 1, wb = 1, tot = wa + wb;
        A.x += dx * diff * wa / tot; A.y += dy * diff * wa / tot;
        B.x -= dx * diff * wb / tot; B.y -= dy * diff * wb / tot;
      }
    }
    for (i = 1; i < n.length; i++) {
      var q = n[i];
      if (q.y < ch.rad) q.y = ch.rad;
      if (q.x < ch.rad) q.x = ch.rad;
      if (q.x > W - ch.rad) q.x = W - ch.rad;
    }
  }

  // A chain node resting on a static segment (ledge or wall ink).
  function restChain(ch, segs) {
    var tmp = { x: 0, y: 0, r: ch.rad, vx: 0, vy: 0, rest: 0 };
    for (var i = 1; i < ch.nodes.length; i++) {
      var p = ch.nodes[i];
      for (var s = 0; s < segs.length; s++) {
        tmp.x = p.x; tmp.y = p.y; tmp.vx = 0; tmp.vy = 0; tmp.r = ch.rad;
        if (collideSeg(tmp, segs[s])) { p.x = tmp.x; p.y = tmp.y; }
      }
    }
  }

  // Circle h against a chain's links between neighbouring nodes. Moves h
  // clear, bounces it, and shoves the nodes back a little.
  function collideChain(h, ch) {
    var hit = false, n = ch.nodes;
    for (var i = 1; i < n.length; i++) {
      var A = n[i - 1], B = n[i];
      var dx = B.x - A.x, dy = B.y - A.y, len2 = dx * dx + dy * dy;
      var t = 0;
      if (len2 > 0) {
        t = ((h.x - A.x) * dx + (h.y - A.y) * dy) / len2;
        if (t < 0) t = 0; else if (t > 1) t = 1;
      }
      var px = A.x + t * dx, py = A.y + t * dy;
      var ox = h.x - px, oy = h.y - py, R = h.r + ch.rad, d2 = ox * ox + oy * oy;
      if (d2 >= R * R) continue;
      var d = Math.sqrt(d2), nx = 0, ny = 1;
      if (d > 1e-9) { nx = ox / d; ny = oy / d; }
      var pen = R - d;
      h.x = px + nx * R; h.y = py + ny * R;
      var wa = i - 1 === 0 ? 0 : 1 - t, wb = t;
      A.x -= nx * pen * 0.5 * wa; A.y -= ny * pen * 0.5 * wa;
      B.x -= nx * pen * 0.5 * wb; B.y -= ny * pen * 0.5 * wb;
      var cvx = ((A.x - A.px) * (1 - t) + (B.x - B.px) * t) / DT;
      var cvy = ((A.y - A.py) * (1 - t) + (B.y - B.py) * t) / DT;
      var vn = (h.vx - cvx) * nx + (h.vy - cvy) * ny;
      if (vn < 0) {
        var k = (1 + h.rest) * vn;
        h.vx -= k * nx; h.vy -= k * ny;
        A.px += k * nx * DT * 0.3 * wa; A.py += k * ny * DT * 0.3 * wa;
        B.px += k * nx * DT * 0.3 * wb; B.py += k * ny * DT * 0.3 * wb;
      }
      hit = true;
    }
    return hit;
  }

  function stepRocket(rk, tick, W, G) {
    if (tick < ROCKET_DELAY) return;
    if (tick < ROCKET_DELAY + ROCKET_BURN) { rk.vx += rk.dx * ROCKET_THRUST * DT; rk.vy += rk.dy * ROCKET_THRUST * DT; }
    else rk.vy -= G * DT;
    rk.x += rk.vx * DT; rk.y += rk.vy * DT;
    if (rk.y < rk.r) { rk.y = rk.r; if (rk.vy < 0) rk.vy = 0; rk.vx *= 0.9; }
    if (rk.x < rk.r) { rk.x = rk.r; if (rk.vx < 0) rk.vx = 0; }
    if (rk.x > W - rk.r) { rk.x = W - rk.r; if (rk.vx > 0) rk.vx = 0; }
  }

  // Rocket against a hazard: an elastic nudge, the rocket six times heavier.
  function collideRocket(h, rk, hm) {
    hm = hm || 1;
    var ox = h.x - rk.x, oy = h.y - rk.y, R = h.r + rk.r, d2 = ox * ox + oy * oy;
    if (d2 >= R * R) return false;
    var d = Math.sqrt(d2), nx = 0, ny = 1;
    if (d > 1e-9) { nx = ox / d; ny = oy / d; }
    h.x = rk.x + nx * R; h.y = rk.y + ny * R;
    var vn = (h.vx - rk.vx) * nx + (h.vy - rk.vy) * ny;
    if (vn < 0) {
      var j = -(1 + 0.7) * vn, total = ROCKET_MASS + hm;
      h.vx += nx * j * ROCKET_MASS / total; h.vy += ny * j * ROCKET_MASS / total;
      rk.vx -= nx * j * hm / total; rk.vy -= ny * j * hm / total;
    }
    return true;
  }

  // Run the whole hazard timer. Mutates nothing in `state`; returns
  // {sim, trace, events}. Fully determined by state.cfg + state.strokes.
  function runSimulation(state) {
    var cfg = state.cfg;
    var W = cfg.world.w, H = cfg.world.h, G = cfg.world.gravity;
    var segs = collectSegments(state);
    var bodies = buildBodies(state);
    var goal = cfg.goal || null;
    var movers = goal ? cfg.creatures.map(function (cr) {
      return { x: cr.x, y: cr.y, r: cr.r, vx: 0, vy: 0, rest: 0.25 };
    }) : null;
    var hazards = [];
    var spawned = cfg.emitters.map(function () { return 0; });
    var nextId = 1;
    var blockedCount = 0;
    var minClear = Infinity;
    var hit = null; // {tick, creature}
    var goalTick = null;
    var events = [];
    var frames = [];
    var extra = [];
    var tick = 0;
    var survivedTicks = cfg.simTicks;
    var moving = bodies.chains.length || bodies.rockets.length || movers;

    for (tick = 0; tick < cfg.simTicks; tick++) {
      var c, s;
      // 0) moving ink and a creature that has somewhere to go
      for (c = 0; c < bodies.chains.length; c++) {
        stepChain(bodies.chains[c], W, G);
        restChain(bodies.chains[c], segs);
      }
      for (c = 0; c < bodies.rockets.length; c++) stepRocket(bodies.rockets[c], tick, W, G);
      if (movers) {
        for (c = 0; c < movers.length; c++) {
          var m = movers[c];
          m.vy -= G * DT;
          m.x += m.vx * DT; m.y += m.vy * DT;
          for (s = 0; s < segs.length; s++) collideSeg(m, segs[s]);
          for (var q = 0; q < bodies.chains.length; q++) collideChain(m, bodies.chains[q]);
          for (q = 0; q < bodies.rockets.length; q++) collideRocket(m, bodies.rockets[q], 3);
          if (m.y - m.r < 0) { m.y = m.r; if (m.vy < 0) m.vy = -m.vy * 0.15; m.vx *= 0.97; }
          if (m.x - m.r < 0) { m.x = m.r; if (m.vx < 0) m.vx = -m.vx * 0.3; }
          if (m.x + m.r > W) { m.x = W - m.r; if (m.vx > 0) m.vx = -m.vx * 0.3; }
          if (goalTick == null && dist(m.x, m.y, goal.x, goal.y) <= goal.r) {
            goalTick = tick;
            events.push({ type: 'star', tick: tick, creature: c });
          }
        }
      }
      // 1) spawns (emitter order is stable)
      for (var e = 0; e < cfg.emitters.length; e++) {
        var em = cfg.emitters[e];
        if (spawned[e] < em.count && tick >= em.start && (tick - em.start) % em.every === 0) {
          spawned[e]++;
          var hz = {
            id: nextId++, x: em.x, y: em.y,
            vx: em.dx * em.speed, vy: em.dy * em.speed,
            r: em.r, rest: em.rest, grav: em.grav, type: em.type,
            alive: true, blocked: false
          };
          hazards.push(hz);
          events.push({ type: 'spawn', tick: tick, id: hz.id, hazard: em.type, x: em.x, y: em.y, r: em.r });
        }
      }
      // 2) integrate + collide (spawn order is stable)
      for (var i = 0; i < hazards.length; i++) {
        var z = hazards[i];
        if (!z.alive) continue;
        z.vy -= G * z.grav * DT;
        z.x += z.vx * DT;
        z.y += z.vy * DT;
        // static segments
        for (s = 0; s < segs.length; s++) {
          var seg = collideSeg(z, segs[s]);
          if (seg) {
            if (seg.barrier && !z.blocked) {
              z.blocked = true;
              blockedCount++;
              events.push({ type: 'block', tick: tick, id: z.id });
            } else if (!seg.barrier) {
              events.push({ type: 'bounce', tick: tick, id: z.id });
            }
          }
        }
        // moving ink counts as a barrier too
        for (c = 0; c < bodies.chains.length; c++) {
          if (collideChain(z, bodies.chains[c]) && !z.blocked) {
            z.blocked = true; blockedCount++;
            events.push({ type: 'block', tick: tick, id: z.id });
          }
        }
        for (c = 0; c < bodies.rockets.length; c++) {
          if (collideRocket(z, bodies.rockets[c]) && !z.blocked) {
            z.blocked = true; blockedCount++;
            events.push({ type: 'block', tick: tick, id: z.id });
          }
        }
        // floor + side walls (top stays open)
        if (z.y - z.r < 0) {
          z.y = z.r;
          if (z.vy < 0) { z.vy = -z.vy * z.rest * 0.6; z.vx *= 0.98; }
        }
        if (z.x - z.r < 0) { z.x = z.r; if (z.vx < 0) z.vx = -z.vx * z.rest; }
        if (z.x + z.r > W) { z.x = W - z.r; if (z.vx > 0) z.vx = -z.vx * z.rest; }
        // despawn far outside (e.g. popped over the open top)
        if (z.y - z.r > H + DESPAWN_MARGIN) { z.alive = false; continue; }
        // creatures
        for (c = 0; c < cfg.creatures.length; c++) {
          var cr = movers ? movers[c] : cfg.creatures[c];
          var cdx = z.x - cr.x, cdy = z.y - cr.y;
          var rr = z.r + cr.r;
          var cd2 = cdx * cdx + cdy * cdy;
          var clear = Math.sqrt(cd2) - rr;
          if (clear < minClear) minClear = clear;
          if (cd2 < rr * rr) {
            hit = { tick: tick, creature: c, hazard: z.id };
            events.push({ type: 'hit', tick: tick, creature: c, id: z.id });
            break;
          }
        }
        if (hit) break;
      }
      if (hit) { survivedTicks = tick; break; }
      // 3) cosmetic trace frame
      if (tick % TRACE_SAMPLE === 0) {
        var f = [];
        for (var j = 0; j < hazards.length; j++) {
          var qz = hazards[j];
          if (qz.alive) f.push([qz.id, Math.round(qz.x * 10) / 10, Math.round(qz.y * 10) / 10]);
        }
        frames.push(f);
        if (moving) {
          extra.push({
            c: movers ? movers.map(function (mv) { return [Math.round(mv.x * 10) / 10, Math.round(mv.y * 10) / 10]; }) : null,
            b: bodies.chains.map(function (ch) {
              return ch.nodes.map(function (nd) { return [Math.round(nd.x * 10) / 10, Math.round(nd.y * 10) / 10]; });
            }),
            k: bodies.rockets.map(function (rk) {
              return [Math.round(rk.x * 10) / 10, Math.round(rk.y * 10) / 10, tick >= ROCKET_DELAY && tick < ROCKET_DELAY + ROCKET_BURN ? 1 : 0];
            })
          });
        }
      }
    }

    var sim = {
      survivedTicks: survivedTicks,
      blocked: blockedCount,
      minClear: minClear === Infinity ? cfg.world.w : Math.max(0, Math.round(minClear)),
      hitCreature: hit ? hit.creature : null
    };
    if (goal) sim.goalTick = goalTick;
    var trace = {
      sample: TRACE_SAMPLE,
      ticks: cfg.simTicks,
      frames: frames,
      spawns: events.filter(function (ev) { return ev.type === 'spawn'; }),
      hitTick: hit ? hit.tick : null
    };
    if (moving) trace.extra = extra;
    return { sim: sim, trace: trace, events: events };
  }

  // ---------- resolution ----------

  function applyCommand(state, cmd) {
    if (!cmd || typeof cmd !== 'object' || typeof cmd.type !== 'string') {
      return { ok: false, reason: INVALID.BAD_SHAPE, state: state, events: [] };
    }

    if (cmd.type === 'resign') {
      if (state.terminal) return { ok: false, reason: INVALID.ENDED, state: state, events: [] };
      var rs = clone(state);
      rs.trace = null;
      rs.events = [];
      rs.tick++;
      rs.phase = 'done';
      rs.terminal = { reason: TERMINAL.RESIGN, won: false };
      rs.events.push({ type: 'lose', reason: TERMINAL.RESIGN });
      finalizeScore(rs);
      return { ok: true, state: rs, events: rs.events };
    }

    if (cmd.type === 'stroke') {
      var reason = checkStroke(state, cmd.points, cmd.kind);
      if (reason) return { ok: false, reason: reason, state: state, events: [] };
      var s = clone(state);
      s.trace = null;
      s.events = [];
      s.tick++;
      var clean = sanitizeStroke(s, cmd.points);
      var added = { pts: clean.pts, len: clean.len };
      if (cmd.kind && cmd.kind !== 'wall') added.kind = cmd.kind;
      s.strokes.push(added);
      s.inkUsed += clean.len;
      if (typeof cmd.atMs === 'number' && isFinite(cmd.atMs) && cmd.atMs >= 0) {
        s.elapsedDrawMs = Math.floor(cmd.atMs / 100) * 100; // quantized, replay-safe
      }
      s.events.push({ type: 'stroke', len: clean.len, remaining: inkRemaining(s), strokes: s.strokes.length });
      return { ok: true, state: s, events: s.events };
    }

    if (cmd.type === 'release') {
      if (state.terminal) return { ok: false, reason: INVALID.ENDED, state: state, events: [] };
      if (state.phase !== 'draw') return { ok: false, reason: INVALID.PHASE, state: state, events: [] };
      if (state.cfg.closedLoop && !state.strokes.length) return { ok: false, reason: INVALID.LOOP, state: state, events: [] };
      var r = clone(state);
      r.events = [];
      r.tick++;
      if (typeof cmd.atMs === 'number' && isFinite(cmd.atMs) && cmd.atMs >= 0) {
        r.elapsedDrawMs = Math.floor(cmd.atMs / 100) * 100;
      }
      r.phase = 'done';
      var outcome = runSimulation(r);
      r.sim = outcome.sim;
      r.trace = outcome.trace;
      var safe = outcome.sim.hitCreature == null;
      var missed = safe && !!r.cfg.goal && outcome.sim.goalTick == null;
      var won = safe && !missed;
      var why = won ? TERMINAL.SURVIVED : missed ? TERMINAL.MISSED_STAR : TERMINAL.HIT;
      r.terminal = { reason: why, won: won };
      // Fold sim events into the command events (spawn/block/hit then result).
      r.events = outcome.events.concat([won ? { type: 'win', reason: why } : { type: 'lose', reason: why }]);
      finalizeScore(r);
      return { ok: true, state: r, events: r.events };
    }

    return { ok: false, reason: INVALID.BAD_CMD, state: state, events: [] };
  }

  function finalizeScore(s) {
    var sc = s.score;
    var won = !!(s.terminal && s.terminal.won);
    if (s.terminal && s.terminal.reason === TERMINAL.RESIGN) {
      sc.survival = sc.endurance = sc.blocks = sc.clearance = sc.ink = sc.total = 0;
      return;
    }
    var sim = s.sim || { survivedTicks: 0, blocked: 0, minClear: 0 };
    sc.endurance = sim.survivedTicks * ENDURANCE_PT;
    sc.blocks = sim.blocked * BLOCK_PT;
    sc.survival = won ? SURVIVE_BASE : 0;
    sc.clearance = won ? Math.min(CLEARANCE_CAP, sim.minClear) : 0;
    sc.ink = won ? inkRemaining(s) * INK_PT : 0;
    sc.total = sc.survival + sc.endurance + sc.blocks + sc.clearance + sc.ink;
  }

  // Stars from the finalized score: 1 for the save, +1/+1 at par marks.
  function starsFor(state) {
    if (!state.terminal || !state.terminal.won) return 0;
    var par = state.cfg.par || {};
    var stars = 1;
    if (par.score2 != null && state.score.total >= par.score2) stars++;
    if (par.score3 != null && state.score.total >= par.score3) stars++;
    return stars;
  }

  // ---------- hints (same legality surface as play) ----------

  // Candidate shields around one point cluster, all quantized ints.
  function candidateStrokes(state) {
    var cfg = state.cfg;
    if (cfg.closedLoop) {
      var cr = cfg.creatures[0];
      return [22, 36, 52, 68].map(function (margin) {
        var radius = cr.r + margin;
        var left = cr.x - radius, right = cr.x + radius, bottom = Math.max(8, cr.y - radius), top = cr.y + radius;
        return [[left, top], [right, top], [right, bottom], [left, bottom], [left, top]];
      });
    }
    var W = cfg.world.w;
    var cands = [];
    var crs = cfg.creatures;
    // Span covering every creature (also correct for a single one).
    var minX = Infinity, maxX = -Infinity, topY = 0, cxSum = 0;
    crs.forEach(function (cr) {
      if (cr.x - cr.r < minX) minX = cr.x - cr.r;
      if (cr.x + cr.r > maxX) maxX = cr.x + cr.r;
      if (cr.y + cr.r > topY) topY = cr.y + cr.r;
      cxSum += cr.x;
    });
    var cx = Math.round(cxSum / crs.length);
    function clampX(x) { return Math.max(24, Math.min(W - 24, Math.round(x))); }
    var heights = [36, 68, 104];
    var widths = [200, 280, 380];
    for (var hi = 0; hi < heights.length; hi++) {
      for (var wi = 0; wi < widths.length; wi++) {
        var y = Math.round(topY + heights[hi]);
        var half = Math.max(widths[wi] / 2, (maxX - minX) / 2 + 30);
        cands.push([[clampX(cx - half), y], [clampX(cx + half), y]]);
      }
    }
    // Roofs (deflect diagonal shots to the sides).
    var roofW = [240, 330];
    for (var ri = 0; ri < roofW.length; ri++) {
      var y0 = Math.round(topY + 36), apex = Math.round(topY + 112);
      var hw = Math.max(roofW[ri] / 2, (maxX - minX) / 2 + 30);
      cands.push([[clampX(cx - hw), y0], [clampX(cx), apex], [clampX(cx + hw), y0]]);
    }
    // Side walls for horizontal gusts.
    crs.forEach(function (cr) {
      var wy0 = Math.max(16, Math.round(cr.y - 30)), wy1 = Math.round(cr.y + cr.r + 130);
      cands.push([[clampX(cr.x - cr.r - 70), wy0], [clampX(cr.x - cr.r - 70), wy1]]);
      cands.push([[clampX(cr.x + cr.r + 70), wy0], [clampX(cr.x + cr.r + 70), wy1]]);
    });
    return cands;
  }

  function lastStroke(st) { return st.strokes[st.strokes.length - 1]; }

  // Compare drawings independently of the order of their strokes and points.
  function drawingKey(drawing) {
    return drawing.map(function (points) {
      var corners = [];
      for (var point of points) {
        var a = corners[corners.length - 2], b = corners[corners.length - 1];
        if (a && b) {
          var dx = b[0] - a[0], dy = b[1] - a[1];
          var nx = point[0] - b[0], ny = point[1] - b[1];
          if (dx * ny === dy * nx && dx * nx + dy * ny >= 0) corners.pop();
        }
        corners.push(point);
      }
      var forward = corners.join(';'), backward = corners.reverse().join(';');
      return forward < backward ? forward : backward;
    }).sort().join('|');
  }

  function otherShields(state) {
    if (!state.terminal || !state.terminal.won) return [];
    var original = state.strokes.map(function (stroke) { return stroke.pts; });
    var seen = new Set([drawingKey(original)]);
    var fresh = createGame(state.cfg);
    var choices = [];
    function tryDrawing(drawing) {
      var trial = fresh;
      for (var points of drawing) {
        var placed = applyCommand(trial, { type: 'stroke', points: points });
        if (!placed.ok) return;
        trial = placed.state;
      }
      var key = drawingKey(trial.strokes.map(function (stroke) { return stroke.pts; }));
      if (seen.has(key)) return;
      seen.add(key);
      var released = applyCommand(trial, { type: 'release' });
      if (released.ok && released.state.terminal.won) {
        choices.push({ strokes: trial.strokes, ink: trial.inkUsed });
      }
    }
    var singles = candidateStrokes(fresh);
    // Prefer a different construction before variants of a flat roof.
    singles.sort(function (a, b) { return b.length - a.length; });
    for (var i = 0; i < singles.length && choices.length < 3; i++) tryDrawing([singles[i]]);

    // Some storms depend on keeping one part of a two-stroke shield exactly
    // where it is. Move one stroke at a time, from substantial offsets down
    // to smaller alternatives for tightly constrained layouts.
    var offsets = [64, -64, 32, -32, 16, -16, 8, -8, 4, -4];
    for (var offset of offsets) {
      for (var stroke = 0; stroke < original.length && choices.length < 3; stroke++) {
        for (var axis = 0; axis < 2 && choices.length < 3; axis++) {
          var moved = original.slice();
          moved[stroke] = original[stroke].map(function (point) {
            return axis === 0 ? [point[0] + offset, point[1]] : [point[0], point[1] + offset];
          });
          tryDrawing(moved);
        }
      }
      if (choices.length === 3) break;
    }
    return choices;
  }

  // Try candidate shields through the real command pipeline. Returns
  // {strokes: [{points, len}...], len, wouldWin, why}: the cheapest winning
  // combination (one stroke, or two when the layout needs it), else the
  // single best-effort shield.
  function hint(state) {
    if (state.terminal || state.phase !== 'draw') return null;
    if (state.strokes.length >= state.cfg.ink.maxStrokes) return null;
    var cands = candidateStrokes(state);
    var bestWin = null, bestTry = null;
    var singles = [];
    for (var i = 0; i < cands.length; i++) {
      if (checkStroke(state, cands[i])) continue;
      var s1 = applyCommand(state, { type: 'stroke', points: cands[i] });
      if (!s1.ok) continue;
      var stroke = lastStroke(s1.state);
      var s2 = applyCommand(s1.state, { type: 'release' });
      var cand = { points: stroke.pts, len: stroke.len, survivedTicks: s2.state.sim ? s2.state.sim.survivedTicks : 0 };
      singles.push(cand);
      if (s2.state.terminal && s2.state.terminal.won) {
        if (!bestWin || cand.len < bestWin.len) bestWin = cand;
      } else if (!bestTry || cand.survivedTicks > bestTry.survivedTicks) {
        bestTry = cand;
      }
    }
    if (!bestWin && singles.length && state.strokes.length + 1 < state.cfg.ink.maxStrokes) {
      // Two-stroke search: every ordered pair of legal candidates.
      for (var a = 0; a < singles.length && !bestWin; a++) {
        var sa = applyCommand(state, { type: 'stroke', points: singles[a].points });
        if (!sa.ok) continue;
        for (var b = 0; b < cands.length; b++) {
          if (checkStroke(sa.state, cands[b])) continue;
          var sb = applyCommand(sa.state, { type: 'stroke', points: cands[b] });
          if (!sb.ok) continue;
          var rel = applyCommand(sb.state, { type: 'release' });
          if (rel.state.terminal && rel.state.terminal.won) {
            var total = singles[a].len + lastStroke(sb.state).len;
            if (!bestWin || total < bestWin.len) {
              bestWin = { two: [singles[a], { points: lastStroke(sb.state).pts, len: lastStroke(sb.state).len }], len: total };
            }
          }
        }
      }
    }
    if (bestWin) {
      var strokes = bestWin.two || [{ points: bestWin.points, len: bestWin.len }];
      return { strokes: strokes, len: bestWin.len, wouldWin: true, why: strokes.length > 1 ? 'combined-shield' : 'shield' };
    }
    if (bestTry) {
      return { strokes: [{ points: bestTry.points, len: bestTry.len }], len: bestTry.len, wouldWin: false, why: 'best-effort' };
    }
    return null;
  }

  // ---------- validation (network / replay boundary) ----------

  function validateCommandShape(cmd, maxLen) {
    if (!cmd || typeof cmd !== 'object') return INVALID.BAD_SHAPE;
    if (JSON.stringify(cmd).length > (maxLen || 4096)) return INVALID.BAD_SHAPE;
    if (cmd.type !== 'stroke' && cmd.type !== 'release' && cmd.type !== 'resign') return INVALID.BAD_CMD;
    if (cmd.id != null && (typeof cmd.id !== 'string' || cmd.id.length > 64)) return INVALID.BAD_SHAPE;
    if (cmd.atMs != null && (typeof cmd.atMs !== 'number' || !isFinite(cmd.atMs) || cmd.atMs < 0 || cmd.atMs > 3600000)) return INVALID.BAD_SHAPE;
    if (cmd.type === 'stroke') {
      if (cmd.kind != null && KINDS.indexOf(cmd.kind) < 0) return INVALID.KIND;
      if (!Array.isArray(cmd.points) || cmd.points.length > MAX_POINTS) return INVALID.BAD_SHAPE;
      for (var i = 0; i < cmd.points.length; i++) {
        var p = cmd.points[i];
        if (!Array.isArray(p) || p.length < 2 || !isFinite(p[0]) || !isFinite(p[1])) return INVALID.BAD_SHAPE;
        if (Math.abs(p[0]) > 4000 || Math.abs(p[1]) > 4000) return INVALID.BAD_SHAPE;
      }
    }
    return null;
  }

  // ---------- serialization ----------

  function serialize(state) {
    var copy = clone(state);
    copy.trace = null; // cosmetic; rebuilt deterministically on replay
    return JSON.stringify(copy);
  }
  function deserialize(json) {
    var s = JSON.parse(json);
    if (s.v !== STATE_VERSION) throw new Error('unsupported state version ' + s.v);
    return s;
  }

  return {
    STATE_VERSION: STATE_VERSION,
    DT: DT,
    TERMINAL: TERMINAL,
    INVALID: INVALID,
    MIN_STROKE: MIN_STROKE,
    KINDS: KINDS,
    MAX_POINTS: MAX_POINTS,
    normalizeCfg: normalizeCfg,
    createGame: createGame,
    applyCommand: applyCommand,
    checkStroke: checkStroke,
    legalActions: legalActions,
    runSimulation: runSimulation,
    hint: hint,
    otherShields: otherShields,
    candidateStrokes: candidateStrokes,
    starsFor: starsFor,
    inkRemaining: inkRemaining,
    polyLength: polyLength,
    hashState: hashState,
    stableStringify: stableStringify,
    serialize: serialize,
    deserialize: deserialize,
    clone: clone,
    validateCommandShape: validateCommandShape
  };
});
