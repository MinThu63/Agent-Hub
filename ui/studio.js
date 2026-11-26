// Studio: the team as a small 3D office. Every worker has a desk; the PM sits at the meeting table.
// What you see is driven only by the project's live state (agent states from the event-logged state machine):
//   working  -> seated, typing (faster when it is making more tool calls), its screen shows what it is doing
//   needs you -> stands with a raised hand and a glowing "!" (click it to answer)
//   finished -> leans back, green check; reviewing -> author and reviewer meet at the table
//   paused (usage limit) -> asleep, with a sign saying when it resumes; stopped -> greyed out
//   possibly stuck (no heartbeat for 15 min) -> a grey "?"; merged -> a parcel is carried to the shelf
// Uses the global THREE (r128) that the app already loads. Exposes window.Studio.
(function () {
  'use strict';
  const T = () => window.THREE;
  const PAL = {
    light: { bg: 0xf4efe6, floor: 0xe9e1d2, grid: 0xd6cbb6, wall: 0xefe8db, desk: 0xc9b99a, deskTop: 0xdccdb0, screen: 0x2b2f36, table: 0xbfae8e, shelf: 0xb59f7a,
      ink: '#2a2620', dim: '#7a6f5a', paper: '#fffaf0', worker: 0xd97757, qa: 0x0f766e, pm: 0xa21caf, reviewer: 0x15803d, skin: 0xf2d3b3, idle: 0xb8b0a2, parcel: 0xc08a4a },
    dark: { bg: 0x1d1f23, floor: 0x24272c, grid: 0x30343a, wall: 0x22252a, desk: 0x3b3f46, deskTop: 0x4a4f57, screen: 0x0d0f12, table: 0x41454c, shelf: 0x4b4f56,
      ink: '#e8e6e1', dim: '#9aa0a6', paper: '#2a2d33', worker: 0xe08a6d, qa: 0x2dd4bf, pm: 0xc06ad8, reviewer: 0x4ade80, skin: 0xe6c3a2, idle: 0x5c6068, parcel: 0xb9864f },
  };
  const ST_LIGHT = { running: '#1d4ed8', waiting: '#b45309', done: '#15803d', idle: '#6b6b6b', paused: '#6d28d9' };
  const ST_DARK = { running: '#93c5fd', waiting: '#fbbf24', done: '#4ade80', idle: '#b0b4ba', paused: '#c4b5fd' }; // readable on the dark labels
  const ST = new Proxy({}, { get: (_, k) => (S.dark ? ST_DARK : ST_LIGHT)[k] });
  const S = { ready: false, dark: false, el: null, renderer: null, scene: null, camera: null, raf: 0, visible: false, people: new Map(), desks: [], parcels: [], merged: new Set(), first: true,
    api: null, ray: null, mouse: null, hover: null, zoom: 1, rotY: 0, dragging: false, lastX: 0, state: null, wallTex: null, wallCtx: null, wallKey: '' };

  // ---------- small helpers ----------
  const mat = (c, o = {}) => new (T().MeshLambertMaterial)({ color: c, flatShading: true, ...o });
  const box = (w, h, d, c) => new (T().Mesh)(new (T().BoxGeometry)(w, h, d), mat(c));
  function canvasSprite(w, h, scale) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const tex = new (T().CanvasTexture)(c); tex.minFilter = T().LinearFilter;
    const sp = new (T().Sprite)(new (T().SpriteMaterial)({ map: tex, transparent: true, depthWrite: false }));
    sp.scale.set(scale * w / h, scale, 1); sp.userData = { c, ctx: c.getContext('2d'), tex, key: '' };
    return sp;
  }
  function roundRect(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
  function drawLabel(sp, title, sub, color) {
    const key = `${title}|${sub}|${color}|${S.dark}`; if (sp.userData.key === key) return; sp.userData.key = key;
    const { ctx, c } = sp.userData, p = PAL[S.dark ? 'dark' : 'light'];
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.fillStyle = p.paper; ctx.globalAlpha = .92; roundRect(ctx, 4, 4, c.width - 8, c.height - 8, 18); ctx.fill(); ctx.globalAlpha = 1;
    ctx.strokeStyle = color; ctx.lineWidth = 4; roundRect(ctx, 4, 4, c.width - 8, c.height - 8, 18); ctx.stroke();
    const fs1 = Math.round(c.height * (sub ? .3 : .4)), fs2 = Math.round(c.height * .21);
    ctx.fillStyle = p.ink; ctx.font = `600 ${fs1}px system-ui, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(fit(ctx, title, c.width - 30), c.width / 2, sub ? c.height * .34 : c.height / 2);
    if (sub) { ctx.fillStyle = color; ctx.font = `500 ${fs2}px system-ui, sans-serif`; ctx.fillText(fit(ctx, sub, c.width - 30), c.width / 2, c.height * .7); }
    sp.userData.tex.needsUpdate = true;
  }
  function fit(ctx, s, w) { s = String(s || ''); if (ctx.measureText(s).width <= w) return s; while (s.length > 1 && ctx.measureText(s + '…').width > w) s = s.slice(0, -1); return s + '…'; }
  function drawScreen(sp, lines, glow) {
    const key = lines.join('|') + glow + S.dark; if (sp.userData.key === key) return; sp.userData.key = key;
    const { ctx, c } = sp.userData;
    ctx.fillStyle = '#0d1117'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = glow; ctx.globalAlpha = .18; ctx.fillRect(0, 0, c.width, c.height); ctx.globalAlpha = 1;
    ctx.font = '500 22px ui-monospace, Consolas, monospace'; ctx.textBaseline = 'top'; ctx.textAlign = 'left';
    lines.slice(0, 5).forEach((l, i) => { ctx.fillStyle = i ? '#9fb3c8' : '#e6edf3'; ctx.fillText(fit(ctx, l, c.width - 24), 12, 12 + i * 30); });
    sp.userData.tex.needsUpdate = true;
  }
  function drawMarker(sp, glyph, color) {
    const key = glyph + color; if (sp.userData.key === key) return; sp.userData.key = key;
    const { ctx, c } = sp.userData; ctx.clearRect(0, 0, c.width, c.height);
    ctx.fillStyle = color; ctx.beginPath(); ctx.arc(c.width / 2, c.height / 2, c.width / 2 - 6, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.font = `700 ${c.width * .55}px system-ui, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(glyph, c.width / 2, c.height / 2 + 4); sp.userData.tex.needsUpdate = true;
  }
  const lerp = (a, b, t) => a + (b - a) * t;
  const hhmm = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  // ---------- a person (low-poly) ----------
  function makePerson(color) {
    const p = PAL[S.dark ? 'dark' : 'light'], g = new (T().Group)();
    const bodyMat = mat(color), skinMat = mat(p.skin);
    const body = new (T().Mesh)(new (T().CylinderGeometry)(.26, .34, .78, 7), bodyMat); body.position.y = .72; g.add(body);
    const head = new (T().Mesh)(new (T().IcosahedronGeometry)(.22, 1), skinMat); head.position.y = 1.32; g.add(head);
    const hair = new (T().Mesh)(new (T().IcosahedronGeometry)(.23, 0), mat(0x3b2f2a)); hair.position.set(0, 1.4, -.04); hair.scale.set(1, .55, 1); g.add(hair);
    const armGeo = new (T().BoxGeometry)(.11, .5, .11); armGeo.translate(0, -.25, 0);
    const armL = new (T().Mesh)(armGeo, bodyMat), armR = new (T().Mesh)(armGeo, bodyMat);
    armL.position.set(-.33, 1.02, 0); armR.position.set(.33, 1.02, 0); g.add(armL, armR);
    const legGeo = new (T().BoxGeometry)(.13, .42, .13); legGeo.translate(0, -.21, 0);
    const legL = new (T().Mesh)(legGeo, mat(0x3a3f48)), legR = new (T().Mesh)(legGeo, mat(0x3a3f48));
    legL.position.set(-.12, .36, 0); legR.position.set(.12, .36, 0); g.add(legL, legR);
    const label = canvasSprite(512, 128, .55); label.position.y = 2.15; g.add(label);
    const marker = canvasSprite(96, 96, .42); marker.position.y = 1.72; marker.visible = false; g.add(marker);
    g.userData = { body, head, armL, armR, legL, legR, label, marker, bodyMat, skinMat, base: color, phase: Math.random() * 6 };
    return g;
  }
  function tint(person, color, grey) {
    const u = person.userData;
    u.bodyMat.color.setHex(grey ? PAL[S.dark ? 'dark' : 'light'].idle : color);
    u.skinMat.color.setHex(grey ? 0xa9a39a : PAL[S.dark ? 'dark' : 'light'].skin);
  }

  // ---------- the room ----------
  function build() {
    const THREE = T(), p = PAL[S.dark ? 'dark' : 'light'];
    const scene = S.scene = new THREE.Scene(); scene.background = new THREE.Color(p.bg);
    scene.add(new THREE.HemisphereLight(0xffffff, S.dark ? 0x202020 : 0xb8a888, S.dark ? .75 : .9));
    const sun = new THREE.DirectionalLight(0xffffff, S.dark ? .55 : .6); sun.position.set(5, 10, 7); scene.add(sun);
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), mat(p.floor)); floor.rotation.x = -Math.PI / 2; scene.add(floor);
    const grid = new THREE.GridHelper(40, 40, p.grid, p.grid); grid.position.y = .002; scene.add(grid);
    const wall = new THREE.Mesh(new THREE.BoxGeometry(22, 4.2, .2), mat(p.wall)); wall.position.set(0, 2.1, -7.2); scene.add(wall);
    // meeting table
    const table = new THREE.Mesh(new THREE.CylinderGeometry(1.5, 1.5, .1, 20), mat(p.table)); table.position.set(0, .78, -4.2); scene.add(table);
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(.12, .2, .74, 8), mat(p.table)); leg.position.set(0, .38, -4.2); scene.add(leg);
    // shelf for merged work
    const shelf = new THREE.Group(); shelf.position.set(5.6, 0, -6.6);
    for (let i = 0; i < 3; i++) { const b = box(3, .08, .6, p.shelf); b.position.y = .6 + i * .9; shelf.add(b); }
    for (const x of [-1.5, 1.5]) { const s = box(.08, 2.6, .6, p.shelf); s.position.set(x, 1.3, 0); shelf.add(s); }
    scene.add(shelf); S.shelf = shelf;
    // wall board: what the team is doing, merged count, queued tasks
    const board = canvasSprite(1600, 200, 1.0); board.position.set(-1, 3.1, -6.9); board.material.depthTest = false; board.renderOrder = 10; scene.add(board); S.board = board;
    S.people.clear(); S.desks = []; S.parcels = []; S.wallKey = '';
    S.pm = makePerson(p.pm); S.pm.position.set(0, 0, -5.85); S.pm.userData.target = new THREE.Vector3(0, 0, -5.85); S.pm.userData.key = '@pm'; scene.add(S.pm);
  }
  // desks: rows in front of the table, 4 per row
  const colsFor = n => n <= 2 ? Math.max(1, n) : n <= 4 ? n : n <= 6 ? 3 : n <= 8 ? 4 : 5;
  function deskPos(i, n = Math.max(i + 1, 4)) { const cols = colsFor(n), row = Math.floor(i / cols), col = i % cols; return { x: (col - (cols - 1) / 2) * 3.4, z: -0.6 + row * 3.4 }; }
  function relayout(order) { // order: desks in the order of the agents
    const n = order.length; order.forEach((d, i) => { const p = deskPos(i, n); d.x = p.x; d.z = p.z; d.g.position.set(p.x, 0, p.z); });
    const cols = colsFor(n), rows = Math.ceil(n / cols) || 1;
    S.fit = 12.5 + Math.max(0, rows - 1) * 3.2 + Math.max(0, cols - 3) * 2.2; S.lookZ = -2.4 + Math.max(0, rows - 1) * 1.4;
    S.labelScale = n > 6 ? .45 : .55;
  }
  function makeDesk(i) {
    const THREE = T(), p = PAL[S.dark ? 'dark' : 'light'], { x, z } = deskPos(i), g = new THREE.Group();
    const top = box(1.7, .08, .8, p.deskTop); top.position.y = .76; g.add(top);
    for (const [dx, dz] of [[-.78, -.34], [.78, -.34], [-.78, .34], [.78, .34]]) { const l = box(.06, .76, .06, p.desk); l.position.set(dx, .38, dz); g.add(l); }
    const mon = box(.7, .42, .04, p.screen); mon.position.set(.45, 1.0, .1); mon.rotation.y = Math.PI + .35; g.add(mon);
    const screen = canvasSprite(512, 170, .4); screen.position.set(.62, 1.02, .3); g.add(screen);
    const chair = box(.5, .08, .5, p.desk); chair.position.set(0, .45, -.62); g.add(chair);
    const sign = canvasSprite(512, 128, .3); sign.position.set(-.45, .9, .45); sign.visible = false; g.add(sign);
    g.position.set(x, 0, z); S.scene.add(g);
    return { g, screen, sign, x, z, used: false };
  }

  // ---------- state -> scene ----------
  function sync(st) {
    S.state = st; if (!S.ready || !st) return;
    const THREE = T(), p = PAL[S.dark ? 'dark' : 'light'];
    const workers = (st.worktrees || []).filter(w => w.agent);
    const live = new Set(workers.map(w => w.br));
    // merged since last time: carry a parcel to the shelf
    const mergedNow = new Set((st.merged || []).map(m => m.branch));
    if (!S.first) for (const b of mergedNow) if (!S.merged.has(b)) { const per = S.people.get(b); spawnParcel(per ? per.position.clone() : new THREE.Vector3(0, 0, 0)); }
    S.merged = mergedNow; S.first = false;
    // people that left
    for (const [b, per] of S.people) if (!live.has(b)) { S.scene.remove(per); if (per.userData.desk) per.userData.desk.used = false, per.userData.desk.g.visible = false; S.people.delete(b); }
    const reviewing = workers.filter(w => w.agent.review?.status === 'running');
    const order = [];
    let seat = 0;
    workers.forEach(w => {
      const a = w.agent; let per = S.people.get(w.br);
      if (!per) {
        per = makePerson(a.role === 'qa' ? p.qa : p.worker); per.userData.key = w.br;
        let d = S.desks.find(d => !d.used); if (!d) { d = makeDesk(S.desks.length); S.desks.push(d); }
        d.used = true; d.g.visible = true; per.userData.desk = d;
        per.position.set(d.x + (Math.random() - .5) * 4, 0, 7); // walks in from the front
        S.scene.add(per); S.people.set(w.br, per);
      }
      const u = per.userData, d = u.desk, inReview = a.review?.status === 'running'; order.push(d);
      u.state = a.status; u.stalled = a.stalled; u.inReview = inReview;
      // pace: tool calls in the last minute
      const now = Date.now(); u.pace = Math.min(3, .6 + (a.log || []).filter(l => l.kind === 'tool' && now - l.t < 60000).length * .25);
      if (inReview) { const ang = Math.PI * .85 + seat++ * .55; u.target = new THREE.Vector3(Math.cos(ang) * 2.1, 0, -4.2 + Math.sin(ang) * 2.1); }
      else u.target = new THREE.Vector3(d.x, 0, d.z - .62);
      tint(per, a.role === 'qa' ? p.qa : p.worker, a.status === 'idle');
      const sub = a.status === 'paused' ? `paused until ${a.pauseUntil ? hhmm(a.pauseUntil) : 'reset'}` : inReview ? 'in review' : a.stalled ? 'no activity — stuck?' : { running: 'working', waiting: 'needs you', done: 'finished', idle: a.taskUnknown ? 'stopped · task unknown' : 'stopped' }[a.status];
      drawLabel(u.label, w.br + (a.role === 'qa' ? ' · QA' : ''), sub, ST[a.status] || ST.idle);
      const lines = [a.status === 'paused' ? 'Paused — Claude usage limit' : a.status === 'waiting' ? 'Waiting for your OK:' : a.status === 'done' ? 'Finished' : a.status === 'idle' ? (a.error || 'Stopped') : 'Working',
        String(a.status === 'waiting' ? (a.req?.text || a.task) : a.task || '').slice(0, 120)];
      const touched = (a.log || []).filter(l => l.kind === 'tool' && /^(Edit|Write) /.test(l.text)).slice(-3).map(l => l.text);
      drawScreen(d.screen, [...lines, ...touched], ST[a.status] || ST.idle);
      d.sign.visible = a.status === 'paused';
      if (a.status === 'paused') drawLabel(d.sign, 'Paused', `resumes ${a.pauseUntil ? hhmm(a.pauseUntil) : 'after reset'}`, ST.paused);
      u.marker.visible = a.status === 'waiting' || a.status === 'done' || a.stalled || a.status === 'paused';
      if (a.stalled) drawMarker(u.marker, '?', '#6b7280');
      else if (a.status === 'waiting') drawMarker(u.marker, '!', ST.waiting);
      else if (a.status === 'done') drawMarker(u.marker, '✓', ST.done);
      else if (a.status === 'paused') drawMarker(u.marker, 'z', ST.paused);
    });
    if (order.map(d => d.g.uuid).join() !== S.layoutKey) { S.layoutKey = order.map(d => d.g.uuid).join(); relayout(order); for (const per of S.people.values()) { const u = per.userData; if (!u.inReview) u.target.set(u.desk.x, 0, u.desk.z - .62); } }
    for (const per of S.people.values()) { const sc = S.labelScale || .55; per.userData.label.scale.set(sc * 4, sc, 1); }
    // reviewers at the table
    for (const r of S.reviewers || []) S.scene.remove(r);
    S.reviewers = reviewing.map((w, i) => { const r = makePerson(p.reviewer); const ang = Math.PI * .15 - i * .55; r.position.set(Math.cos(ang) * 2.1, 0, -4.2 + Math.sin(ang) * 2.1); r.userData.target = r.position.clone(); r.userData.state = 'running'; r.userData.reviewer = true; r.userData.key = w.br; drawLabel(r.userData.label, 'Reviewer', `reading ${w.br}`, ST.done); S.scene.add(r); return r; });
    // PM
    const pm = st.pm, pu = S.pm.userData;
    pu.state = pm?.status === 'running' ? 'running' : pm?.status === 'paused' ? 'paused' : 'done'; pu.pace = 1;
    const proposals = (pm?.log || []).reduce((n, e) => n + (e.blocks || []).reduce((m, b) => m + (b.type === 'plan' && !b.dismissed ? b.tasks.filter(t => t.state === 'todo' && !t.approved).length : b.type === 'actions' ? b.items.filter(i => i.status === 'proposed').length : 0), 0), 0);
    drawLabel(pu.label, 'PM', pm?.status === 'running' ? 'thinking…' : proposals ? `${proposals} proposal${proposals > 1 ? 's' : ''} for you` : pm?.status === 'paused' ? 'paused (usage limit)' : 'ready', proposals ? ST.waiting : (S.dark ? '#e0a9f0' : '#a21caf'));
    pu.marker.visible = proposals > 0; if (proposals) drawMarker(pu.marker, '!', ST.waiting);
    // wall board
    const queued = (pm?.log || []).reduce((n, e) => n + (e.blocks || []).reduce((m, b) => m + (b.type === 'plan' && !b.dismissed ? b.tasks.filter(t => t.state === 'todo' && t.approved).length : 0), 0), 0);
    const counts = { running: 0, waiting: 0, done: 0, paused: 0 }; workers.forEach(w => { if (counts[w.agent.status] !== undefined) counts[w.agent.status]++; });
    const lim = st.plan?.status === 'rejected' ? `Claude limit — paused until ${hhmm(st.plan.resetsAt)}` : st.plan?.utilization != null ? `Claude plan ${Math.round(st.plan.utilization * (st.plan.utilization <= 1 ? 100 : 1))}% used` : '';
    drawLabel(S.board, `${counts.running} working · ${counts.waiting} need you · ${counts.done} finished${counts.paused ? ` · ${counts.paused} paused` : ''}`,
      `${(st.merged || []).length} merged${queued ? ` · ${queued} queued` : ''} · max ${st.settings?.maxAgents || 2} at once${lim ? ' · ' + lim : ''}`, S.dark ? '#e0a9f0' : '#a21caf');
    // parcels already on the shelf (one per merge, up to 18)
    const want = Math.min(18, (st.merged || []).length), have = S.shelf.children.filter(c => c.userData.parcel).length;
    for (let i = have; i < want; i++) addShelfParcel(i);
  }
  function addShelfParcel(i) {
    const p = PAL[S.dark ? 'dark' : 'light'], b = box(.4, .32, .4, p.parcel); b.userData.parcel = true;
    b.position.set(-1.2 + (i % 6) * .48, .82 + Math.floor(i / 6) * .9, 0); S.shelf.add(b);
  }
  function spawnParcel(from) {
    const p = PAL[S.dark ? 'dark' : 'light'], b = box(.4, .32, .4, p.parcel);
    b.position.copy(from).setY(1.1); S.scene.add(b);
    S.parcels.push({ mesh: b, t: 0, from: b.position.clone(), to: new (T().Vector3)(5.6, 1.6, -6.6) });
  }

  // ---------- animation ----------
  function animate(now) {
    S.raf = requestAnimationFrame(animate);
    if (!S.visible || document.hidden) return;
    const t = now / 1000;
    const people = [...S.people.values(), S.pm, ...(S.reviewers || [])];
    for (const per of people) {
      const u = per.userData; if (!u.target) continue;
      const dx = u.target.x - per.position.x, dz = u.target.z - per.position.z, dist = Math.hypot(dx, dz);
      const walking = dist > .05;
      if (walking) { const s = Math.min(dist, .045); per.position.x += dx / dist * s; per.position.z += dz / dist * s; per.rotation.y = Math.atan2(dx, dz); }
      else per.rotation.y = lerp(per.rotation.y, u.reviewer || u.inReview ? Math.atan2(-per.position.x, -4.2 - per.position.z) : 0, .1);
      const ph = t * 6 * (u.pace || 1) + u.phase;
      // defaults
      u.legL.rotation.x = walking ? Math.sin(t * 9) * .5 : 0; u.legR.rotation.x = walking ? -Math.sin(t * 9) * .5 : 0;
      u.armL.rotation.set(walking ? -Math.sin(t * 9) * .4 : 0, 0, .08); u.armR.rotation.set(walking ? Math.sin(t * 9) * .4 : 0, 0, -.08);
      u.head.rotation.set(0, 0, 0); u.body.rotation.x = 0; per.position.y = 0;
      if (!walking) {
        const st = u.state;
        if (st === 'running' && !u.inReview && !u.reviewer && u.key !== '@pm') { // typing
          u.armL.rotation.x = -1.2 + Math.sin(ph) * .18; u.armR.rotation.x = -1.2 + Math.sin(ph + 1.7) * .18; u.head.rotation.x = .15 + Math.sin(ph * .3) * .05;
        } else if (st === 'waiting') { // raised hand
          u.armR.rotation.z = -2.8 + Math.sin(t * 4) * .15; per.position.y = Math.abs(Math.sin(t * 4)) * .04;
        } else if (st === 'done') { u.body.rotation.x = -.12; u.armL.rotation.z = .5; u.armR.rotation.z = -.5; }
        else if (st === 'paused') { u.head.rotation.x = .55; u.head.rotation.z = .2 + Math.sin(t) * .05; }
        else if (st === 'idle') { u.head.rotation.x = .4; }
        else if (u.key === '@pm' && st === 'running') { u.armR.rotation.x = -.8 + Math.sin(t * 3) * .4; u.head.rotation.y = Math.sin(t * 1.3) * .4; } // explaining
        else if (u.inReview || u.reviewer) { u.head.rotation.y = Math.sin(t * 1.1 + u.phase) * .3; u.armL.rotation.x = -.5; }
      }
      if (u.marker.visible) { u.marker.position.y = 1.78 + Math.sin(t * 3 + u.phase) * .06; const s = u.state === 'waiting' || u.key === '@pm' ? .42 + Math.sin(t * 5) * .05 : .38; u.marker.scale.set(s, s, 1); }
    }
    for (const pc of S.parcels) { pc.t = Math.min(1, pc.t + .012); pc.mesh.position.lerpVectors(pc.from, pc.to, pc.t); pc.mesh.position.y += Math.sin(pc.t * Math.PI) * 2; pc.mesh.rotation.y += .05; }
    S.parcels = S.parcels.filter(pc => { if (pc.t < 1) return true; S.scene.remove(pc.mesh); return false; });
    // camera: gentle sway, user rotation and zoom
    const r = (S.fit || 12.5) / S.zoom, ang = S.rotY + Math.sin(t * .07) * .04;
    const lift = (S.fit || 12.5) / 12.5; // a bigger team: higher and further back, so every desk and label fits
    S.camera.position.set(Math.sin(ang) * r, 6.2 * lift / S.zoom + 1.2, Math.cos(ang) * r + 1.5 + (S.lookZ ?? -2.4) + 2.4); S.camera.lookAt(0, 1.1, S.lookZ ?? -2.4);
    S.renderer.render(S.scene, S.camera);
  }

  // ---------- picking and controls ----------
  function pick(ev) {
    const rect = S.renderer.domElement.getBoundingClientRect();
    S.mouse.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
    S.ray.setFromCamera(S.mouse, S.camera);
    const people = [...S.people.values(), S.pm, ...(S.reviewers || [])];
    const hits = S.ray.intersectObjects(people, true);
    if (!hits.length) return null;
    let o = hits[0].object; while (o && !o.userData.key) o = o.parent; return o?.userData.key || null;
  }
  function resize() {
    if (!S.renderer || !S.el) return;
    const w = S.el.clientWidth || 800, h = S.el.clientHeight || 500;
    S.renderer.setSize(w, h, false); S.camera.aspect = w / h; S.camera.updateProjectionMatrix();
  }

  window.Studio = {
    // api: { open(branch), openPm(), dark: bool }
    init(el, api) {
      if (S.ready) { if (S.el !== el) { el.appendChild(S.renderer.domElement); S.el = el; } return true; }
      const THREE = T(); if (!THREE) return false;
      try { S.renderer = new THREE.WebGLRenderer({ antialias: true }); } catch { return false; }
      S.el = el; S.api = api; S.dark = !!api.dark;
      S.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
      S.renderer.domElement.style.cssText = 'width:100%;height:100%;display:block;cursor:grab';
      el.appendChild(S.renderer.domElement);
      S.camera = new THREE.PerspectiveCamera(42, 1.6, .1, 200);
      S.ray = new THREE.Raycaster(); S.mouse = new THREE.Vector2();
      build(); S.ready = true; resize();
      new ResizeObserver(resize).observe(el);
      const cv = S.renderer.domElement;
      let moved = false;
      cv.addEventListener('pointerdown', e => { S.dragging = true; moved = false; S.lastX = e.clientX; cv.setPointerCapture(e.pointerId); cv.style.cursor = 'grabbing'; });
      cv.addEventListener('pointermove', e => {
        if (S.dragging) { const dx = e.clientX - S.lastX; if (Math.abs(dx) > 2) moved = true; S.rotY = Math.max(-1, Math.min(1, S.rotY - dx * .004)); S.lastX = e.clientX; return; }
        const k = pick(e); cv.style.cursor = k ? 'pointer' : 'grab'; cv.title = k ? (k === '@pm' ? 'Open the PM chat' : `Open ${k}`) : 'Drag to look around · scroll to zoom';
      });
      cv.addEventListener('pointerup', e => { S.dragging = false; cv.style.cursor = 'grab'; if (moved) return; const k = pick(e); if (!k) return; k === '@pm' ? S.api.openPm() : S.api.open(k); });
      cv.addEventListener('wheel', e => { e.preventDefault(); S.zoom = Math.max(.7, Math.min(1.8, S.zoom * (e.deltaY > 0 ? .93 : 1.07))); }, { passive: false });
      S.raf = requestAnimationFrame(animate);
      return true;
    },
    update(state) { sync(state); },
    show(on) { S.visible = !!on; if (on) resize(); },
    theme(dark) { if (!S.ready || S.dark === !!dark) return; S.dark = !!dark; S.desks.forEach(d => S.scene.remove(d.g)); build(); sync(S.state); },
    reset() { if (!S.ready) return; S.desks.forEach(d => S.scene.remove(d.g)); build(); S.first = true; }, // a different project
  };
})();
