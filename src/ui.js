// 세움 홈플래너 - UI 구성 (라이브러리 패널, 속성 패널, 툴바 동작)
import { store } from './store.js';
import {
  ROOM_TYPES, FURNITURE_CATALOG, CATEGORIES, catalogOf, ROOM_PALETTE_TYPES,
  WINDOW_TYPES, WINDOW_CATALOG, EXTERIOR_MATERIALS, EXTERIOR_PALETTE,
  ROOF_TYPES, ROOF_PALETTE, PRODUCT_TYPES, outlineShapes,
} from './data.js';
import { listTemplates, instantiateTemplate, familyVariants, templateIdOf } from './templates.js';
import { cloud } from './cloud.js';
import { dxfToUnderlay } from './dxf.js';
import { swatchDataURL, extKind, ROTATABLE } from './textures.js';
import { initAiChat } from './aichat.js';
import { initFacePaint } from './facepaint.js';
import { openPhotoRender } from './photoRender.js';
import { loadPanos, panosOf, openPano, panoRooms } from './pano.js';
import { loadCatalogMaterials, catalogMaterials, catalogPick, catalogLabel, catalogSections } from './catalogMats.js';
import { loadCatalogShowrooms, LEGACY_ROOM } from './catalog.js';
import { fetchSite } from './siteMap.js';
import { rotateRoomsInDesign, syncOutlineToRooms } from './roomops.js';

let _editor = null; // 썸네일 생성용 (클라우드 저장 시 사용)
let _viewer = null; // 외장/지붕 자동 표시용
let _refreshFinish = null; // 마감재 패널 다시 그리기 (실물 모델 상태 변화 시)
let _clip = null;   // Ctrl+C 복사 클립보드 { kind:'furn'|'room'|'op', data }
let _winSelectTab = null;   // 창호 패널 탭 선택 함수 (창문/문) — 도구 버튼에서 호출

// 선택 항목 복사 (가구 우선, 방·창호도 지원) — Ctrl+C
function copySelection() {
  const d = store.design;
  if (store.selectedFurniture) {
    const f = d.furniture.find((x) => x.id === store.selectedFurniture);
    if (f) { _clip = { kind: 'furn', data: JSON.parse(JSON.stringify(f)) }; return true; }
  } else if (store.selectedRoom) {
    const r = d.rooms.find((x) => x.id === store.selectedRoom);
    if (r) { _clip = { kind: 'room', data: JSON.parse(JSON.stringify(r)) }; return true; }
  } else if (store.selectedOpening) {
    const o = (d.openings || []).find((x) => x.id === store.selectedOpening);
    if (o) { _clip = { kind: 'op', data: JSON.parse(JSON.stringify(o)) }; return true; }
  }
  return false;
}

// 복사한 항목을 바로 옆에 붙여넣기 — Ctrl+V (연속 붙여넣기 시 계속 옆으로)
function pasteClip() {
  if (!_clip) return false;
  const uid = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  if (_clip.kind === 'furn') {
    const src = _clip.data;
    const cat = catalogOf(src.catalogId) || {};
    const gap = (src.w || cat.w || 500) + 100;   // 원본 너비만큼 오른쪽으로 → 바로 옆
    store.commit((d) => {
      const f = { ...src, id: uid('f'), x: (src.x || 0) + gap, y: src.y || 0 };
      d.furniture.push(f); store.select(null, f.id);
      _clip.data = JSON.parse(JSON.stringify(f));   // 다음 붙여넣기는 또 그 옆으로
    });
    return true;
  }
  if (_clip.kind === 'room') {
    const src = _clip.data;
    store.commit((d) => {
      const r = { ...src, id: uid('r'), x: (src.x || 0) + (src.w || 1000) + 200, y: src.y || 0 };
      if (Array.isArray(src.open)) r.open = src.open.slice();
      d.rooms.push(r); store.selectedRoom = r.id; store.selectedFurniture = null; store.selectedOpening = null;
      if (d.outline) syncOutlineToRooms(d);
      _clip.data = JSON.parse(JSON.stringify(r));
    });
    return true;
  }
  if (_clip.kind === 'op') {
    const src = _clip.data;
    store.commit((d) => {
      const o = { ...src, id: uid('o'), pos: (src.pos || 0) + (src.w || 900) + 200 };
      (d.openings = d.openings || []).push(o); store.select(null, null, o.id);
      _clip.data = JSON.parse(JSON.stringify(o));
    });
    return true;
  }
  return false;
}

export function buildUI({ editor, viewer, onModeChange }) {
  _editor = editor;
  _viewer = viewer;
  buildDashboard({ editor, onModeChange });
  buildLeftRail();
  buildWindows();
  buildLibrary();
  buildRoomPalette();
  buildFinish();
  buildWallTools(editor);
  buildLabelTool(editor);
  buildToolbar({ editor, viewer, onModeChange });
  buildCloud();
  store.subscribe(() => renderProperties(editor));
  renderProperties(editor);
  handleShareLink();
  initAiChat({ flash, onShowRoof: showRoof, onShowExterior: showExterior, onAutoOutline: () => editor.autoOutline() });   // 🤖 AI 도면 편집 채팅 (우하단 버튼)
  // 면별 외장재(🎨)는 마감재 패널(buildFinish) 안에 인라인으로 들어간다
}

// ---------------------------------------------------------------------------
// 좌측 아이콘 레일 — 도면 / 창호 / 가구 패널 전환
// ---------------------------------------------------------------------------
// 창호(sec-win)는 도구 '개구부'로만 진입 (제품=가구·가전과 분리)
const SECTIONS = { tools: 'sec-tools', furn: 'sec-furn', win: 'sec-win', finish: 'sec-finish' };
// 좌측 패널 전환 (레일 버튼이 없는 섹션도 호출 가능)
function showSection(sec) {
  const rail = document.getElementById('left-rail');
  rail.querySelectorAll('.rail-btn').forEach((b) => b.classList.toggle('active', b.dataset.sec === sec));
  for (const [k, id] of Object.entries(SECTIONS)) {
    const el = document.getElementById(id); if (el) el.classList.toggle('hidden', k !== sec);
  }
}
// ---------------------------------------------------------------------------
// 프로젝트 대시보드 (로그인 후 첫 화면 · Archisketch 스타일)
// ---------------------------------------------------------------------------
let _dash = null;                 // { editor, onModeChange }
let _dashView = 'mine';
let _accessTab = 'all';           // 접속 기록 탭: 'all' | 'login' | 'activity'
let _dragTpl = null;              // 전시장 도면 드래그 이동 중인 항목
export function showDashboard() {
  const el = document.getElementById('dashboard'); if (!el) return;
  el.classList.remove('hidden');
  renderDash();
}
function hideDashboard() {
  const el = document.getElementById('dashboard'); if (el) el.classList.add('hidden');
}
function setActiveNav(view) {
  const el = document.getElementById('dashboard'); if (!el) return;
  el.querySelectorAll('.dash-navb').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
}
function buildDashboard(deps) {
  _dash = deps;
  const el = document.getElementById('dashboard'); if (!el) return;
  el.querySelectorAll('.dash-navb').forEach((b) => b.onclick = () => {
    if (!b.dataset.view) return;   // 관리자 토글 버튼은 아래에서 별도 처리
    _dashView = b.dataset.view;
    el.querySelectorAll('.dash-navb').forEach((x) => x.classList.toggle('active', x === b && !!x.dataset.view));
    renderDash();
  });
  // 관리자 메뉴 접기/펼치기 (전체 도면·접속 기록·휴지통을 하나로 묶음)
  const admT = el.querySelector('#dash-admin-toggle');
  const admSub = el.querySelector('#dash-admin-sub');
  if (admT && admSub) admT.onclick = () => {
    const open = admSub.classList.toggle('hidden') === false;
    admT.classList.toggle('open', open);
  };
  const lo = el.querySelector('#dash-logout');
  if (lo) lo.onclick = async () => { try { await cloud.signOut(); } catch (e) { /* noop */ } };
  // 로그인/로그아웃 시 대시보드가 열려 있으면 다시 그림(관리자 탭 노출 갱신 포함)
  cloud.onChange(() => { if (!el.classList.contains('hidden')) renderDash(); });
}
// 도면 미니 미리보기 (방 + 외곽)
function drawPlanThumb(cv, d) {
  const ctx = cv.getContext('2d'), W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H); ctx.fillStyle = '#f5f7fa'; ctx.fillRect(0, 0, W, H);
  if (!d) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const acc = (x, y) => { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); };
  for (const r of d.rooms || []) { acc(r.x, r.y); acc(r.x + r.w, r.y + r.d); }
  for (const p of (d.outline && d.outline.paths) || []) for (const pt of p.points || []) acc(ptX(pt), ptY(pt));
  if (!isFinite(minX)) return;
  const pad = Math.max(6, Math.round(Math.min(W, H) * 0.1)), bw = Math.max(1, maxX - minX), bh = Math.max(1, maxY - minY);   // 작은 미리보기도 꽉 차게
  const s = Math.min((W - pad * 2) / bw, (H - pad * 2) / bh);
  const ox = (W - bw * s) / 2 - minX * s, oy = (H - bh * s) / 2 - minY * s;
  const X = (x) => x * s + ox, Y = (y) => y * s + oy;
  const outs = (d.outline && d.outline.paths) || [];
  const hasClosed = outs.some((p) => p.closed);
  // 건물 바닥 — 흰 면 + 은은한 그림자 (카드마다 일관된 '미니 도면' 느낌)
  ctx.save();
  ctx.shadowColor = 'rgba(30,40,60,0.12)'; ctx.shadowBlur = 9; ctx.shadowOffsetY = 2;
  ctx.fillStyle = '#ffffff';
  if (hasClosed) {
    for (const p of outs) {
      const pts = p.points || []; if (!pts.length || !p.closed) continue;
      ctx.beginPath(); ctx.moveTo(X(ptX(pts[0])), Y(ptY(pts[0])));
      for (let i = 1; i < pts.length; i++) ctx.lineTo(X(ptX(pts[i])), Y(ptY(pts[i])));
      ctx.closePath(); ctx.fill();
    }
  } else {
    ctx.fillRect(X(minX), Y(minY), bw * s, bh * s);   // 외곽선 없는 도면: 방 묶음의 바운딩을 흰 바닥으로
  }
  ctx.restore();
  // 방 — 종류색 옅게
  for (const r of d.rooms || []) {
    const t = ROOM_TYPES[r.type] || {};
    ctx.globalAlpha = 0.5; ctx.fillStyle = t.color || '#cbd5e1';
    ctx.fillRect(X(r.x), Y(r.y), r.w * s, r.d * s);
    ctx.globalAlpha = 1; ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 1;
    ctx.strokeRect(X(r.x), Y(r.y), r.w * s, r.d * s);
  }
  // 외곽선 — 또렷하게 위에 한 번 더
  ctx.strokeStyle = '#8a9099'; ctx.lineWidth = 1.4; ctx.lineJoin = 'round';
  for (const p of outs) {
    const pts = p.points || []; if (!pts.length) continue;
    ctx.beginPath(); ctx.moveTo(X(ptX(pts[0])), Y(ptY(pts[0])));
    for (let i = 1; i < pts.length; i++) ctx.lineTo(X(ptX(pts[i])), Y(ptY(pts[i])));
    if (p.closed) ctx.closePath();
    ctx.stroke();
  }
}
function fmtDate(ts) { try { return ts ? new Date(ts).toLocaleDateString('ko-KR') : ''; } catch (e) { return ''; } }
// 편집기로 진입 (도면 로드 후 대시보드 닫고 2D 편집)
function enterEditor(loadFn) {
  try { if (loadFn) loadFn(); } catch (e) { alert('불러오기 실패: ' + e.message); return; }
  hideDashboard();
  if (_dash && _dash.onModeChange) _dash.onModeChange('2d');
  if (_dash && _dash.editor) setTimeout(() => { _dash.editor._resize(); _dash.editor.applyInitialView(); }, 0);
}
// onDelete: 휴지통으로 보내기(관리자) — { hard: true } 면 이 기기 저장처럼 바로 삭제
// photo: 대표 사진(온라인 카탈로그와 같은 이미지) — 있으면 도면 미리보기 대신 사진 / code: 카탈로그 모델명
function projectCard(name, design, meta, onOpen, onDelete, { hard = false, onMove = null, photo = null, code = null, codeNote = null, video = null, pano = null } = {}) {
  const card = document.createElement('div');
  card.className = 'dash-card' + (photo ? ' dc-has-photo' : '');
  if (photo) {
    const ph = document.createElement('div'); ph.className = 'dc-photo';
    const img = document.createElement('img'); img.src = photo; img.alt = code || name; img.loading = 'lazy'; img.draggable = false;
    img.onerror = () => { card.classList.remove('dc-has-photo'); ph.remove(); };   // 사진이 없으면 도면 미리보기만
    ph.appendChild(img);
    if (video) {   // 🎬 드론샷 소개 영상 — 도면을 열지 않고 바로 재생
      const pb = document.createElement('button'); pb.type = 'button'; pb.className = 'dc-play'; pb.title = '드론샷 소개 영상 보기';
      pb.innerHTML = '<span>▶</span> 영상';
      pb.onclick = (e) => { e.stopPropagation(); openVideo(video.url, (code ? code + ' · ' : '') + name); };
      ph.appendChild(pb);
    }
    if (pano) {    // 📷 360 실사 — 카탈로그에 올린 360 카메라 사진으로 실내 둘러보기
      const qb = document.createElement('button'); qb.type = 'button'; qb.className = 'dc-pano'; qb.title = '전시장 실내 360° 실사 사진 둘러보기';
      qb.innerHTML = '<span>360°</span> 실사';
      qb.onclick = (e) => { e.stopPropagation(); openPano(pano, (code ? code + ' · ' : '') + name); };
      ph.appendChild(qb);
    }
    card.appendChild(ph);
  }
  // 🧊 블렌더 실물 모델이 들어간 도면 표시 (도면 자동 3D 가 아니라 디테일 작업된 시뮬레이션)
  if (design && design.model3d && design.model3d.url) {
    const rb = document.createElement('span'); rb.className = 'dc-real'; rb.title = '블렌더로 디테일 작업한 실물 3D 모델 (외장·내장·가구·조명 포함)';
    rb.innerHTML = '<span>3D</span> 실물';
    (card.querySelector('.dc-photo') || card).appendChild(rb);
  }
  const cv = document.createElement('canvas'); cv.width = 240; cv.height = 180; cv.className = 'dc-thumb';
  card.appendChild(cv);
  try { drawPlanThumb(cv, design); } catch (e) { /* noop */ }
  const body = document.createElement('div'); body.className = 'dc-body';
  body.innerHTML = `${code ? `<div class="dc-code">${esc(code)}${codeNote ? ` <small>${esc(codeNote)}</small>` : ''}</div>` : ''}<div class="dc-name">${esc(name)}</div><div class="dc-meta">${esc(meta || '')}</div>`;
  card.appendChild(body);
  card.onclick = () => onOpen();
  if (onMove) {
    const mv = document.createElement('button'); mv.className = 'dc-move'; mv.textContent = '🏢 전시장 이동'; mv.title = '다른 전시장으로 옮기기 (관리자)';
    mv.onclick = (e) => { e.stopPropagation(); onMove(); };
    card.appendChild(mv);
  }
  if (onDelete) {
    const del = document.createElement('button'); del.className = 'dc-del';
    del.textContent = hard ? '✕' : '🗑'; del.title = hard ? '삭제' : '휴지통으로 보내기 (관리자)';
    const q = hard ? `'${name}'을(를) 삭제할까요?` : `'${name}'을(를) 휴지통으로 보낼까요?\n(휴지통에서 복원하거나 영구 삭제할 수 있어요)`;
    del.onclick = (e) => { e.stopPropagation(); if (confirm(q)) { onDelete(); } };
    card.appendChild(del);
  }
  return card;
}

// 휴지통 카드 — 복원 / 영구 삭제 버튼
function trashCard(name, design, meta, onRestore, onPurge) {
  const card = projectCard(name, design, meta, () => {});
  card.classList.add('dc-trash');
  card.onclick = null;
  const bar = document.createElement('div'); bar.className = 'dc-actions';
  const rb = document.createElement('button'); rb.className = 'dc-act'; rb.textContent = '↩ 복원';
  rb.onclick = (e) => { e.stopPropagation(); onRestore(); };
  const pb = document.createElement('button'); pb.className = 'dc-act danger'; pb.textContent = '영구 삭제';
  pb.onclick = (e) => { e.stopPropagation(); if (confirm(`'${name}'을(를) 영구 삭제할까요?\n되돌릴 수 없습니다.`)) onPurge(); };
  bar.append(rb, pb);
  card.appendChild(bar);
  return card;
}

// 관리자 작업 공통 — 실패 시 알림 후 목록 새로고침
async function adminAct(fn, okMsg) {
  try { await fn(); if (okMsg) flash(okMsg); }
  catch (e) { alert('실패: ' + (e.message || e)); }
  renderDash();
}
function newCard() {
  const card = document.createElement('div');
  card.className = 'dash-card dc-new';
  card.innerHTML = `<span class="dc-plus">＋</span><span>새 도면 시작</span>`;
  card.onclick = () => enterEditor(() => store.newDesign());
  return card;
}
// 현재 도면을 '전시장 도면'(공용 템플릿)으로 클라우드에 추가 — 전시장 이름별 분류
async function addCurrentAsShowroom() {
  if (!(cloud.configured() && cloud.user)) { alert('전시장 도면은 로그인 후 클라우드에 저장됩니다.'); return; }
  if (!(store.design.rooms || []).length && !store.design.outline) { alert('먼저 방이나 벽을 그린 뒤 추가하세요.'); return; }
  const room = prompt('전시장 이름을 입력하세요 (예: 킨텍스, 송도 전시장)', store.design.showroom || '');
  if (room == null) return;
  store.design.showroom = room.trim();
  const name = prompt('도면 이름', store.design.name || '무제 도면');
  if (name == null) return;
  store.design.name = name || '무제 도면';
  try {
    try { store.design.thumb = _editor.toImage(360, 240, 'image/jpeg', 0.6); } catch (e) { /* noop */ }
    await cloud.saveDesign({ name: store.design.name, data: store.design, isShared: true, isTemplate: true });
    flash(`전시장 도면으로 추가됨${store.design.showroom ? ` · 🏢 ${store.design.showroom}` : ''}`);
    renderDash();
  } catch (e) { alert('추가 실패: ' + (e.message || e)); }
}
// ---------------------------------------------------------------------------
// 전시장 도면 — 모델 찾기 (시리즈 바로가기 + 모델명 검색)
// ---------------------------------------------------------------------------
const SERIES = ['STAY 시리즈', 'FOREST 시리즈', 'CUBE 시리즈', '기타 모델'];
function seriesOf(code) {
  const c = String(code || '').toUpperCase().replace(/\s+/g, '');
  return c.startsWith('STAY') ? SERIES[0] : c.startsWith('FOREST') ? SERIES[1] : c.startsWith('CUBE') ? SERIES[2] : SERIES[3];
}
const findKey = (t) => String(t || '').toUpperCase().replace(/[\s\-_.·()]/g, '');
let _dashQ = '';
function dashFinder(series, hasRooms) {
  const bar = document.createElement('div'); bar.className = 'dash-find';
  bar.innerHTML = `<label class="df-search"><span>🔍</span><input type="search" id="dash-q" placeholder="모델명 검색 (예: STAY20, FOREST10-W, 쉼터)" autocomplete="off"></label>
    <div class="df-chips">${series.map(([r, n]) => `<button type="button" class="df-chip" data-go="sg-${esc(r.split(' ')[0])}">${esc(r.replace(' 시리즈', ''))}<small>${n}</small></button>`).join('')}${hasRooms ? '<button type="button" class="df-chip df-room" data-go="sg-showrooms">🏢 전시장별</button>' : ''}</div>
    <p class="df-none hidden"></p>`;
  const q = bar.querySelector('#dash-q'); q.value = _dashQ;
  q.addEventListener('input', () => { _dashQ = q.value; applyDashFind(); });
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { q.value = ''; _dashQ = ''; applyDashFind(); }
    if (e.key === 'Enter') { const c = document.querySelector('#dash-grid .dash-card:not(.df-hide)'); if (c && _dashQ.trim()) c.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
  });
  bar.querySelectorAll('.df-chip').forEach((b) => b.addEventListener('click', () => {
    const t = document.getElementById(b.dataset.go); if (!t) return;
    bar.querySelectorAll('.df-chip').forEach((x) => x.classList.toggle('on', x === b));
    t.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
  return bar;
}
function applyDashFind() {
  const grid = document.getElementById('dash-grid'); if (!grid) return;
  const q = findKey(_dashQ);
  let total = 0;
  for (const sec of grid.querySelectorAll('.showroom-group')) {
    let n = 0;
    for (const c of sec.querySelectorAll('.dash-card')) {
      const show = !q || ((c.dataset.q || '').includes(q) && !c.dataset.dup);
      c.classList.toggle('df-hide', !show); if (show) n++;
    }
    sec.classList.toggle('hidden', !!q && n === 0);
    const cnt = sec.querySelector('.sg-count'); if (cnt) cnt.textContent = q ? `${n}개 찾음` : `${sec.querySelectorAll('.dash-card').length}개 모델`;
    total += n;
  }
  for (const b of grid.querySelectorAll('.df-chip:not(.df-room)')) {
    const sec = document.getElementById(b.dataset.go);
    const n = sec ? sec.querySelectorAll('.dash-card:not(.df-hide)').length : 0;
    b.querySelector('small').textContent = n; b.disabled = !!q && n === 0;
  }
  const room = grid.querySelector('.df-room'); if (room) room.disabled = !!q && !grid.querySelector('.showroom-group:not(.series-group):not(.hidden)');
  const none = grid.querySelector('.df-none');
  if (none) { none.classList.toggle('hidden', !q || total > 0); none.textContent = `'${_dashQ.trim()}' 에 맞는 모델이 없어요. 모델명 일부(예: STAY20, 10-W)로 찾아보세요.`; }
}
async function renderDash() {
  const grid = document.getElementById('dash-grid');
  const title = document.getElementById('dash-title');
  const sub = document.getElementById('dash-sub');
  const userEl = document.getElementById('dash-user');
  if (userEl) {
    const u = cloud.user;
    const nm = u && u.user_metadata && (u.user_metadata.full_name || u.user_metadata.name);
    userEl.textContent = u ? (nm ? `${nm} (${u.email})` : u.email) : '';
  }
  // 관리자 계정일 때만 '전체 도면' 탭 노출
  const admin = cloud.configured() && cloud.isAdmin();
  // 관리자 메뉴(전체 도면·접속 기록·휴지통)는 '관리자' 토글 아래로 묶음 — 관리자만 노출
  const admToggle = document.getElementById('dash-admin-toggle');
  const admSub = document.getElementById('dash-admin-sub');
  if (admToggle) admToggle.classList.toggle('hidden', !admin);
  if (!admin && admSub) { admSub.classList.add('hidden'); admToggle && admToggle.classList.remove('open'); }
  // 관리자 하위 메뉴가 선택돼 있으면 펼친 상태 유지(강조)
  if (admin && admSub && ['all', 'trash', 'access', 'videos'].includes(_dashView)) { admSub.classList.remove('hidden'); admToggle && admToggle.classList.add('open'); }
  if (!admin && ['all', 'trash', 'access', 'videos'].includes(_dashView)) { _dashView = 'mine'; setActiveNav('mine'); }
  if (!grid) return;
  grid.innerHTML = '';
  if (_dashView === 'mine') {
    title.textContent = '내 프로젝트';
    sub.textContent = '저장한 도면이 여기 모입니다. 이어서 열거나 새 도면을 시작하세요.';
    grid.appendChild(newCard());
    if (cloud.configured() && cloud.user) {
      grid.insertAdjacentHTML('beforeend', '<p class="dash-empty" id="dash-loading">불러오는 중…</p>');
      try {
        const rows = (await cloud.listMine()).filter((r) => !r.is_template);
        const l = document.getElementById('dash-loading'); if (l) l.remove();
        for (const r of rows) {
          const cust = (r.data && r.data.customer || '').trim();
          grid.appendChild(projectCard(r.name, r.data, fmtDate(r.updated_at) + (cust ? ` · 📁 ${cust}` : ''),
            () => enterEditor(() => store.loadInto(r.data, { cloudId: r.id })),
            admin ? () => adminAct(() => cloud.setTrashed(r, true), '휴지통으로 보냈어요') : null));   // 삭제는 관리자만
        }
      } catch (e) { const l = document.getElementById('dash-loading'); if (l) l.textContent = '불러오기 실패: ' + (e.message || e); }
    } else {
      // 로그인 전 — 이 기기(로컬) 저장 표시
      const saves = store.savedList().slice().sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
      for (const s of saves) {
        grid.appendChild(projectCard(s.name, s.data, fmtDate(s.savedAt) + ' · 이 기기',
          () => enterEditor(() => store.loadSaved(s.name)),
          () => { store.removeSaved(s.name); renderDash(); }, { hard: true }));
      }
    }
  } else if (_dashView === 'templates') {
    title.textContent = '전시장 도면';
    sub.textContent = admin ? '전시장별 기본 도면입니다. 카드를 드래그해 다른 전시장으로 옮길 수 있어요.' : '전시장별 기본 도면입니다.';
    // 항목 수집: 내장 템플릿 + 클라우드 전시장 도면(공용) → 전시장(showroom)별 그룹
    //   관리자가 휴지통에 넣은 내장 템플릿은 숨김 (설정 행의 trashedBuiltin / deletedBuiltin)
    const items = [];
    const hidden = await builtinHidden();
    await Promise.all([loadVideos(), loadPanos(), loadCatalogShowrooms()]);   // 모델 영상(관리자가 올린 드론샷) ▶ · 카탈로그 360 실사 📷
    const overrides = await builtinShowroomMap();     // 내장 템플릿 전시장 이동 override
    const known = await knownShowrooms();             // 사용자가 만든 전시장(빈 전시장도 표시)
    // 도면을 특정 전시장으로 이동 실행 (apply 는 항목별 저장 함수) — 드래그·버튼 공용
    const doMove = async (apply, room, curRoom) => {
      const target = (room || '').trim();
      if ((target || '') === (curRoom || '')) return;   // 같은 전시장이면 무시
      try { await apply(target); flash(target ? `'${target}' 전시장으로 옮겼어요` : '분류를 비웠어요'); renderDash(); }
      catch (e) { alert('이동 실패: ' + (e.message || e)); }
    };
    // 이름 입력식 이동(폴백) — 드래그가 어려운 환경 대비
    const moveByPrompt = async (apply, curRoom) => {
      const opts = Array.from(new Set([...known, ...items.map((x) => x.showroom).filter(Boolean)])).sort();
      const hint = opts.length ? `\n\n기존 전시장: ${opts.join(', ')}` : '';
      const name = prompt('옮길 전시장 이름 (예: 마곡 박람회). 비우면 분류 없음(기타).' + hint, curRoom || '');
      if (name == null) return;
      doMove(apply, name, curRoom);
    };
    // 전시장 = 온라인 카탈로그 기준 — 카탈로그 모델(code)이 전시된 전시장에 카드 배치 (여러 곳이면 각 전시장에 모두)
    //   카탈로그에 없는 도면만 예전 방식(관리자 이동 · 템플릿 기본값)
    const cat = await loadCatalogShowrooms();
    const legacy = (r) => { const n = String(r || '').trim(); return LEGACY_ROOM[n] || n; };
    for (const t of listTemplates()) {
      if (hidden.has(t.id)) continue;
      let d = null; try { d = instantiateTemplate(t.id); } catch (e) { /* noop */ }
      // 카탈로그 도면에서 만든 템플릿은 그 PDF 를 올린 카탈로그 모델(같은 모델명)의 전시장만 — 같은 이름 다른 도면이 섞이지 않게
      let catRooms = (cat && t.code && cat.byCode[t.code.toUpperCase()]) || [];
      if (cat && cat.bySlug && Array.isArray(t.catSlugs) && t.catSlugs.length) {
        const rows = t.catSlugs.map((sl) => cat.bySlug[sl]).filter(Boolean);
        const same = rows.filter((r) => r.code === String(t.code || '').toUpperCase());
        catRooms = [...new Set((same.length ? same : rows).flatMap((r) => r.showrooms))];
      }
      const rooms = catRooms.length ? catRooms : [legacy(overrides[t.id] != null ? overrides[t.id] : t.showroom)];
      for (const sr of rooms) items.push({
        title: t.title, showroom: sr, rooms, data: d, photo: t.photo, code: t.code, codeNote: t.codeNote, tid: t.id,
        fromCatalog: catRooms.length > 0,
        apply: (room) => setBuiltinShowroom(t.id, room),
        // 전시장 도면은 완성된 집 모습으로 — 외장재·지붕을 켠 채로 열기
        open: () => { enterEditor(() => { const nd = instantiateTemplate(t.id); if (nd) store.loadInto(nd); }); showExterior(); showRoof(); },
        del: admin ? () => adminAct(() => trashBuiltin(t.id), '휴지통으로 보냈어요') : null,
      });
    }
    if (cloud.configured() && cloud.user) {
      try {
        const rows = await cloud.listTemplates();
        for (const r of rows) items.push({
          title: r.name, showroom: legacy(r.data && r.data.showroom), data: r.data,
          apply: (room) => cloud.setTemplateShowroom(r, room),
          open: () => enterEditor(() => store.loadInto(r.data)),
          del: admin ? () => adminAct(() => cloud.setTrashed(r, true), '휴지통으로 보냈어요') : null,   // 삭제는 관리자만
        });
      } catch (e) { /* 클라우드 미가용 → 내장만 */ }
    }
    // '서울마곡지사'는 카탈로그에 전체 도면을 몰아 넣은 곳이라 다른 전시장과 겹침 → '전체 모델'로 바꿔 모델마다 한 장씩
    //   같은 모델명(code)의 도면이 여러 개면 실물(블렌더) 모델 > 전시장 꼬리표 없는 도면 > 먼저 나온 도면 하나만
    const DUP_ROOM = '서울마곡지사';
    {
      const pickOf = new Map();
      const score = (it) => (it.data && it.data.model3d ? 2 : 0) + (it.codeNote ? 0 : 1);
      for (const it of items) {
        if (!it.tid || !it.code) continue;   // 카탈로그 모델만 (직접 만든·예전 기본 도면은 각 전시장·기타에 그대로)
        const k = String(it.code).toUpperCase();
        const cur = pickOf.get(k);
        if (!cur || score(it) > score(cur)) pickOf.set(k, it);
      }
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i].showroom !== DUP_ROOM) continue;
        if (items[i].code) items.splice(i, 1);           // 카탈로그 모델 → '전체 모델'에 한 장
        else items[i] = { ...items[i], showroom: '기타' };   // 예전 기본 도면은 기타로
      }
      // 모델 찾기: 전체 모델을 STAY / FOREST / CUBE 시리즈로 나눔 (모델명 순)
      const nat = (a, b) => String(a.code).localeCompare(String(b.code), 'en', { numeric: true });
      const all = [...pickOf.values()].sort(nat).map((it) => ({ ...it, showroom: seriesOf(it.code), series: true }));
      items.unshift(...all);
    }
    // 전시장별 그룹핑 — 카드가 있는 전시장 + 사용자가 만든 빈 전시장까지 모두 노출
    // 각 전시장은 드롭 영역(section) → 카드를 끌어다 놓으면 그 전시장으로 이동
    const groups = {};
    for (const it of items) { const k = it.showroom || '기타'; (groups[k] = groups[k] || []).push(it); }
    for (const k of known) { if (!(k in groups) && k !== DUP_ROOM) groups[k] = []; }   // 빈 전시장도 표시(이동 대상)
    for (const k of (cat && cat.order) || []) { if (!(k in groups) && k !== DUP_ROOM) groups[k] = []; }   // 카탈로그 전시장은 비어도 표시
    // 순서: 전체 모델 → 카탈로그 전시장(카탈로그 표시 순서) → 그 밖의 이름(가나다) → 기타
    const catOrder = (cat && cat.order) || [];
    const roomRank = (k) => { const si = SERIES.indexOf(k); if (si >= 0) return si - 100; const i = catOrder.indexOf(k); return i >= 0 ? i : (k === '기타' ? 1e6 : 1e3); };
    const dropInto = async (room) => {
      const it = _dragTpl; if (!it || !admin) return;
      const target = room === '기타' ? '' : room;
      await doMove(it.apply, target, it.showroom);
    };
    const rooms = Object.keys(groups).sort((a, b) => roomRank(a) - roomRank(b) || a.localeCompare(b, 'ko'));
    grid.appendChild(dashFinder(rooms.filter((r) => SERIES.includes(r)).map((r) => [r, groups[r].length]), rooms.some((r) => !SERIES.includes(r))));
    for (const room of rooms) {
      const isSeries = SERIES.includes(room);
      const sec = document.createElement('section');
      sec.className = 'showroom-group' + (isSeries ? ' series-group' : ''); sec.dataset.room = room;
      sec.id = isSeries ? 'sg-' + room.split(' ')[0] : (sec.id || '');
      sec.innerHTML = isSeries
        ? `<h3 class="dash-group">🏠 ${esc(room)} <small class="sg-count">${groups[room].length}개 모델</small></h3>`
        : `<h3 class="dash-group">🏢 ${esc(room)}${admin ? ' <small class="sg-drop">여기로 도면을 끌어다 놓기</small>' : ''}</h3>`;
      if (!isSeries && !grid.querySelector('.showroom-group:not(.series-group)')) sec.id = 'sg-showrooms';
      const cards = document.createElement('div'); cards.className = 'sg-cards';
      if (!groups[room].length) cards.innerHTML = `<p class="dash-empty" style="grid-column:1/-1">이 전시장은 비어 있어요. ${admin ? '카드를 여기로 <b>드래그</b>해 옮기세요.' : ''}</p>`;
      for (const it of groups[room]) {
        // 시리즈 카드엔 실제 전시된 전시장 (카탈로그 전체 묶음인 서울마곡지사는 빼고)
        const where = isSeries ? ((it.rooms || []).filter((r) => r && r !== DUP_ROOM).join(' · ') || '전시장 미정') : room;
        const card = projectCard(it.title, it.data, `🏢 ${where}`, it.open, it.del, {
          onMove: admin && !it.fromCatalog ? () => moveByPrompt(it.apply, it.showroom) : null,   // 카탈로그 연동 도면은 카탈로그에서 전시장 관리
          photo: it.photo, code: it.code, codeNote: it.codeNote, video: it.tid ? videoOf(it.tid) : null, pano: it.code && !it.codeNote ? panosOf(it.code) : null,
        });
        // 검색용 — 모델명·이름·꼬리표 (띄어쓰기·하이픈 무시). 전시장 그룹의 카탈로그 모델은 시리즈와 겹치므로 검색 땐 숨김
        card.dataset.q = findKey([it.code, it.title, it.codeNote].filter(Boolean).join(' '));
        if (!isSeries && it.code) card.dataset.dup = '1';
        if (admin && it.fromCatalog) card.title = '전시장은 온라인 카탈로그 기준 — 카탈로그 관리자에서 모델 전시장을 바꾸면 여기도 바뀌어요';
        if (admin && !it.fromCatalog) {
          card.draggable = true;
          // 내부 캔버스·버튼이 드래그를 가로채지 않도록(이미지 드래그 방지)
          card.querySelectorAll('canvas, img, button').forEach((el) => { el.setAttribute('draggable', 'false'); el.draggable = false; });
          card.addEventListener('dragstart', (e) => { _dragTpl = it; card.classList.add('dragging'); try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', it.title); } catch { /* noop */ } });
          card.addEventListener('dragend', () => { _dragTpl = null; card.classList.remove('dragging'); document.querySelectorAll('.showroom-group.drop-hot').forEach((s) => s.classList.remove('drop-hot')); });
        }
        cards.appendChild(card);
      }
      sec.appendChild(cards);
      if (admin && !isSeries) {
        // dragover/dragenter 에서 preventDefault 를 항상 호출해야 drop 이 발생함(브라우저 규칙)
        sec.addEventListener('dragenter', (e) => { e.preventDefault(); if (_dragTpl) sec.classList.add('drop-hot'); });
        sec.addEventListener('dragover', (e) => { e.preventDefault(); try { e.dataTransfer.dropEffect = 'move'; } catch { /* noop */ } if (_dragTpl) sec.classList.add('drop-hot'); });
        sec.addEventListener('dragleave', (e) => { if (!sec.contains(e.relatedTarget)) sec.classList.remove('drop-hot'); });
        sec.addEventListener('drop', (e) => { e.preventDefault(); sec.classList.remove('drop-hot'); dropInto(room); });
      }
      grid.appendChild(sec);
    }
    applyDashFind();
  } else if (_dashView === 'shared') {
    title.textContent = '공유 프로젝트';
    sub.textContent = '영업팀이 공유한 도면입니다.';
    if (!cloud.configured()) { grid.innerHTML = '<p class="dash-empty">클라우드가 설정되지 않았습니다.</p>'; return; }
    grid.innerHTML = '<p class="dash-empty">불러오는 중…</p>';
    try {
      await cloud.init();
      const rows = await cloud.listShared();
      grid.innerHTML = '';
      if (!rows.length) { grid.innerHTML = '<p class="dash-empty">공유된 도면이 없습니다.</p>'; return; }
      for (const r of rows) {
        grid.appendChild(projectCard(r.name, r.data, '🔗 공유', () => enterEditor(() => store.loadInto(r.data, { cloudId: null }))));
      }
    } catch (e) { grid.innerHTML = `<p class="dash-empty">불러오기 실패: ${esc(e.message || String(e))}</p>`; }
  } else if (_dashView === 'all') {
    title.textContent = '전체 도면 (관리자)';
    const email = (cloud.user && cloud.user.email) || '(로그인 안 됨)';
    const adminOk = cloud.configured() && cloud.isAdmin();
    sub.textContent = `로그인: ${email} · 관리자권한: ${adminOk ? '○' : '✗'}`;
    if (!adminOk) { grid.innerHTML = `<p class="dash-empty">관리자 계정으로 로그인해야 볼 수 있습니다.<br>현재 로그인: <b>${esc(email)}</b><br>(관리자 이메일: actorjoon0001@gmail.com 로 로그인하세요)</p>`; return; }
    grid.innerHTML = '<p class="dash-empty">불러오는 중…</p>';
    try {
      const rows = await cloud.listAll();
      grid.innerHTML = '';
      const myId = cloud.user && cloud.user.id;
      const others = rows.filter((r) => r.owner !== myId).length;
      sub.textContent = `로그인: ${email} · 불러온 도면 ${rows.length}개 (남의 것 ${others}개)`;
      if (!rows.length) {
        grid.innerHTML = '<p class="dash-empty">아직 저장된 도면이 없습니다.</p>';
        return;
      }
      if (others === 0) {
        grid.insertAdjacentHTML('beforeend', '<p class="dash-empty" style="grid-column:1/-1">※ 다른 직원이 클라우드에 저장한 도면이 아직 없습니다. (남의 도면 0개) — 서버 권한은 정상이면 곧 직원들 저장분이 여기 표시됩니다.</p>');
      }
      // 작성자(owner)별 그룹 — 내 것은 맨 위
      const groups = {};
      for (const r of rows) { const k = r.owner || '알 수 없음'; (groups[k] = groups[k] || []).push(r); }
      const keys = Object.keys(groups).sort((a, b) => (a === myId ? -1 : b === myId ? 1 : 0));
      for (const owner of keys) {
        const list = groups[owner];
        const who = owner === myId ? '나' : ownerLabel(list[0]);
        grid.insertAdjacentHTML('beforeend', `<h3 class="dash-group">👤 ${esc(who)} · ${list.length}개</h3>`);
        for (const r of list) {
          const cust = (r.data && r.data.customer || '').trim();
          const tags = [fmtDate(r.updated_at)];
          if (r.is_template) tags.push('🏢 전시장'); if (r.is_shared) tags.push('🔗 공유');
          if (cust) tags.push(`📁 ${cust}`);
          grid.appendChild(projectCard(r.name, r.data, tags.join(' · '),
            () => enterEditor(() => store.loadInto(r.data, { cloudId: r.owner === myId ? r.id : null })),
            () => adminAct(() => cloud.setTrashed(r, true), '휴지통으로 보냈어요')));
        }
      }
    } catch (e) { grid.innerHTML = `<p class="dash-empty">불러오기 실패: ${esc(e.message || String(e))}</p>`; }
  } else if (_dashView === 'trash') {
    title.textContent = '휴지통 (관리자)';
    sub.textContent = '삭제한 도면이 여기 모입니다. 복원하면 원래 자리로 돌아가고, 영구 삭제는 되돌릴 수 없어요.';
    if (!admin) { grid.innerHTML = '<p class="dash-empty">관리자 계정으로 로그인해야 볼 수 있습니다.</p>'; return; }
    grid.innerHTML = '<p class="dash-empty">불러오는 중…</p>';
    try {
      const [rows, settings] = await Promise.all([cloud.listTrash(), cloud.getSettings()]);
      grid.innerHTML = '';
      const tb = (settings.data && settings.data.trashedBuiltin) || {};
      const builtin = listTemplates().filter((t) => tb[t.id]);
      if (!rows.length && !builtin.length) { grid.innerHTML = '<p class="dash-empty">휴지통이 비어 있습니다.</p>'; return; }
      const when = (iso, by) => `🗑 ${fmtDate(iso)}${by ? ` · ${by}` : ''}`;
      for (const t of builtin) {
        let d = null; try { d = instantiateTemplate(t.id); } catch (e) { /* noop */ }
        grid.appendChild(trashCard(t.title, d, `🏢 전시장(기본) · ${when(tb[t.id].at, tb[t.id].by)}`,
          () => adminAct(() => restoreBuiltin(t.id), '복원했어요'),
          () => adminAct(() => purgeBuiltin(t.id), '영구 삭제했어요')));
      }
      for (const r of rows) {
        const kind = r.is_template ? '🏢 전시장' : `👤 ${r.owner === (cloud.user && cloud.user.id) ? '나' : ownerLabel(r)}`;
        grid.appendChild(trashCard(r.name, r.data, `${kind} · ${when(r.data.trashedAt, r.data.trashedBy)}`,
          () => adminAct(() => cloud.setTrashed(r, false), '복원했어요'),
          () => adminAct(() => cloud.removeDesign(r.id), '영구 삭제했어요')));
      }
    } catch (e) { grid.innerHTML = `<p class="dash-empty">불러오기 실패: ${esc(e.message || String(e))}</p>`; }
  } else if (_dashView === 'videos') {
    title.textContent = '모델 영상 (관리자)';
    sub.textContent = '전시 모델마다 드론샷 소개 영상을 올리면 전시장 카드의 ▶ 버튼과 3D 화면의 🎬 드론 영상 버튼으로 바로 볼 수 있어요.';
    if (!admin) { grid.innerHTML = '<p class="dash-empty">관리자 계정으로 로그인해야 볼 수 있습니다.</p>'; return; }
    await loadVideos(true);
    const wrap = document.createElement('div'); wrap.className = 'vid-list'; wrap.style.gridColumn = '1 / -1';
    grid.appendChild(wrap);
    const fmtMB = (b) => (b / 1048576).toFixed(b > 104857600 ? 0 : 1) + 'MB';
    for (const t of listTemplates().filter((x) => x.real)) {
      const v = videoOf(t.id);
      const row = document.createElement('div'); row.className = 'vid-row';
      row.innerHTML = `
        <div class="vid-ph">${t.photo ? `<img src="${esc(t.photo)}" alt="" loading="lazy">` : ''}</div>
        <div class="vid-info">
          ${t.code ? `<div class="dc-code">${esc(t.code)}${t.codeNote ? ` <small>${esc(t.codeNote)}</small>` : ''}</div>` : ''}
          <div class="vid-name">${esc(t.title)}</div>
          <div class="vid-stat">${v ? `🎬 ${esc(v.name || '영상')} · ${v.size ? fmtMB(v.size) : ''} · ${esc(fmtDate(v.at))}` : '<span class="muted">영상 없음</span>'}</div>
          <div class="vid-prog hidden"><div class="vid-bar"></div><span class="vid-pct"></span></div>
        </div>
        <div class="vid-acts">
          ${v ? '<button type="button" class="vid-btn" data-a="play">▶ 보기</button>' : ''}
          <button type="button" class="vid-btn primary" data-a="up">${v ? '🔁 바꾸기' : '⬆ 영상 올리기'}</button>
          ${v ? '<button type="button" class="vid-btn danger" data-a="del">삭제</button>' : ''}
        </div>`;
      const prog = row.querySelector('.vid-prog'), bar = row.querySelector('.vid-bar'), pct = row.querySelector('.vid-pct');
      const btns = row.querySelectorAll('.vid-btn');
      row.querySelector('[data-a="up"]').onclick = () => {
        const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'video/mp4,video/webm,video/quicktime';
        inp.onchange = async () => {
          const f = inp.files && inp.files[0]; if (!f) return;
          const ext = (f.name.split('.').pop() || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp4';
          const path = `${t.id}/${Date.now()}.${ext}`;
          btns.forEach((b) => { b.disabled = true; });
          prog.classList.remove('hidden'); bar.style.width = '0%'; pct.textContent = `올리는 중… 0% (${fmtMB(f.size)})`;
          try {
            const url = await cloud.uploadVideo(f, path, (r) => { bar.style.width = Math.round(r * 100) + '%'; pct.textContent = `올리는 중… ${Math.round(r * 100)}% (${fmtMB(f.size)})`; });
            const old = videoOf(t.id);
            const all = { ...(await loadVideos(true)) };
            all[t.id] = { url, path, name: f.name, size: f.size, at: Date.now() };
            await cloud.saveSettings({ videos: all }); _videos = all;
            if (old && old.path && old.path !== path) { try { await cloud.removeVideo(old.path); } catch { /* 예전 파일 정리 실패는 무시 */ } }
            flash(`🎬 '${t.title}' 영상을 올렸어요`);
          } catch (e) { alert('영상 올리기 실패: ' + (e.message || e)); }
          renderDash();
        };
        inp.click();
      };
      const pl = row.querySelector('[data-a="play"]'); if (pl) pl.onclick = () => openVideo(v.url, (t.code ? t.code + ' · ' : '') + t.title);
      const dl = row.querySelector('[data-a="del"]');
      if (dl) dl.onclick = async () => {
        if (!confirm(`'${t.title}' 영상을 삭제할까요?`)) return;
        try {
          const all = { ...(await loadVideos(true)) }; const old = all[t.id]; delete all[t.id];
          await cloud.saveSettings({ videos: all }); _videos = all;
          if (old && old.path) { try { await cloud.removeVideo(old.path); } catch { /* noop */ } }
          flash('영상을 삭제했어요');
        } catch (e) { alert('삭제 실패: ' + (e.message || e)); }
        renderDash();
      };
      wrap.appendChild(row);
    }
  } else if (_dashView === 'access') {
    title.textContent = '접속 기록 (관리자)';
    sub.textContent = '최근 로그인·작업 기록입니다. (최근 300건)';
    if (!admin) { grid.innerHTML = '<p class="dash-empty">관리자 계정으로 로그인해야 볼 수 있습니다.</p>'; return; }
    const kind = _accessTab === 'login' ? 'login' : _accessTab === 'activity' ? 'activity' : undefined;
    grid.innerHTML = `
      <div class="log-wrap" style="grid-column:1/-1">
        <div class="log-bar">
          <div class="log-tabs">
            ${[['all', '전체'], ['login', '로그인 기록'], ['activity', '작업 내역']].map(([k, t]) =>
              `<button class="log-tab ${_accessTab === k ? 'active' : ''}" data-tab="${k}">${t}</button>`).join('')}
          </div>
          <input id="log-q" class="log-q" type="text" placeholder="이름 / 작업 / 상세 검색">
        </div>
        <div id="log-body"><p class="dash-empty">불러오는 중…</p></div>
      </div>`;
    grid.querySelectorAll('.log-tab').forEach((b) => b.onclick = () => { _accessTab = b.dataset.tab; renderDash(); });
    const body = grid.querySelector('#log-body');
    const qEl = grid.querySelector('#log-q');
    let rows = [];
    const draw = () => {
      const q = (qEl.value || '').trim().toLowerCase();
      const list = !q ? rows : rows.filter((r) => [r.name, r.email, r.action, r.detail, r.ip].some((v) => String(v || '').toLowerCase().includes(q)));
      if (!list.length) { body.innerHTML = '<p class="dash-empty">기록이 없습니다.</p>'; return; }
      body.innerHTML = `
        <table class="log-table"><thead><tr>
          <th>시각(KST)</th><th>이름</th><th>작업</th><th>기기 / 접속 IP</th><th>상세</th>
        </tr></thead><tbody>
        ${list.map((r) => {
          const isLogin = r.kind === 'login';
          const badge = `<span class="log-badge ${isLogin ? 'login' : 'act'}">${esc(r.action || (isLogin ? '로그인' : '작업'))}</span>`;
          return `<tr>
            <td class="log-when">${esc(fmtKST(r.at))}</td>
            <td>${esc(r.name || '')} <span class="log-mail">${esc(r.email || '')}</span></td>
            <td>${badge}</td>
            <td>${esc(deviceLabel(r.ua))}<br><span class="log-ip">${esc(r.ip || '')}</span></td>
            <td>${esc(r.detail || '')}</td>
          </tr>`;
        }).join('')}
        </tbody></table>`;
    };
    qEl.oninput = draw;
    try {
      rows = await cloud.fetchActivityLog(kind);
      draw();
    } catch (e) {
      body.innerHTML = `<p class="dash-empty">기록을 불러오지 못했습니다: ${esc(e.message || String(e))}<br><span class="muted small">Supabase에 <code>seum_activity_log</code> 테이블이 필요합니다. (supabase/schema.sql 실행)</span></p>`;
    }
  }
}

// ── 모델 영상 ─────────────────────────────────────────────
//   설정 행(videos: { 템플릿id: { url, path, name, size, at } }) — 누구나 읽고, 관리자만 바꿈
let _videos = null;
async function loadVideos(force) {
  if (_videos && !force) return _videos;
  try { const { data } = await cloud.getSettings(); _videos = (data && data.videos) || {}; }
  catch { _videos = _videos || {}; }
  syncVideoBtn();
  return _videos;
}
function videoOf(tid) { return (tid && _videos && _videos[tid] && _videos[tid].url) ? _videos[tid] : null; }
// 영상 재생 창 — 화면 위에 크게, 닫으면(✕·바깥·Esc) 보던 화면 그대로
function openVideo(url, title) {
  const ov = document.createElement('div'); ov.className = 'vid-overlay';
  ov.innerHTML = `<div class="vid-box"><div class="vid-head"><b>🎬 ${esc(title || '')}</b><button type="button" class="vid-x" aria-label="닫기">✕</button></div>
    <video src="${esc(url)}" controls autoplay playsinline preload="auto"></video></div>`;
  const close = () => { const v = ov.querySelector('video'); try { v.pause(); } catch { /* noop */ } ov.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  ov.onclick = (e) => { if (e.target === ov) close(); };
  ov.querySelector('.vid-x').onclick = close;
  document.addEventListener('keydown', onKey);
  document.body.appendChild(ov);
}
// 3D 화면 '🎬 드론 영상' — 지금 도면이 영상 있는 전시 모델이면 표시
function syncVideoBtn() {
  const b = document.getElementById('view-video'); if (!b) return;
  const tid = templateIdOf(store.design);
  const v = videoOf(tid);
  b.classList.toggle('hidden', !v);
  if (v) b.onclick = () => { const t = listTemplates().find((x) => x.id === tid); openVideo(v.url, t ? (t.code ? t.code + ' · ' : '') + t.title : ''); };
}

// 3D 화면 '📷 360 실사' — 지금 도면이 카탈로그에 360 사진이 있는 전시 모델이면 표시
//   (쌍둥이 ㄱ자·2층처럼 변형 모델은 사진이 원형과 달라 숨김)
function syncPanoBtn() {
  const b = document.getElementById('view-pano'); if (!b) return;
  const tid = templateIdOf(store.design);
  const t = tid ? listTemplates().find((x) => x.id === tid) : null;
  const list = t && t.code && !t.codeNote ? panosOf(t.code) : null;
  b.classList.toggle('hidden', !list);
  const title = t ? (t.code ? t.code + ' · ' : '') + t.title : '';
  if (list) b.onclick = () => openPano(list, title);
  // 3D 아래 '공간별 360' 버튼 줄 — 거실·주방·안방… 누르면 그 공간 360 사진으로 바로
  const bar = document.getElementById('pano-rooms'); if (!bar) return;
  const rooms = list ? panoRooms(list) : [];
  const sig = rooms.length ? tid + '|' + rooms.map((r) => r.room + r.start).join(',') : '';
  if (bar.dataset.sig !== sig) {
    bar.dataset.sig = sig;
    bar.innerHTML = rooms.length ? `<span class="pr-tag">360°</span>` + rooms.map((r) =>
      `<button type="button" class="pr-btn" data-i="${r.start}" title="${esc(r.room)} 360° 실사로 들어가기">${esc(r.room)}${r.count > 1 ? `<small>${r.count}</small>` : ''}</button>`).join('') : '';
    bar.querySelectorAll('.pr-btn').forEach((x) => { x.onclick = () => openPano(list, title, +x.dataset.i); });
  }
  bar.classList.toggle('hidden', !rooms.length);
  const st = document.getElementById('stage-3d'); if (st) st.classList.toggle('has-pano-rooms', rooms.length > 0);
}

// 접속 기록 — 시각(KST) 포맷 + 기기(UA) 라벨
function fmtKST(iso) {
  try { return new Date(iso).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(/\.\s?/g, '-').replace(/-(\d\d:\d\d)$/, ' $1').replace(/-\s*$/, ''); }
  catch { return String(iso || ''); }
}
function deviceLabel(ua) {
  const s = String(ua || '');
  if (!s) return '알 수 없음';
  let os = 'PC';
  if (/iPhone|iPad|iPod/i.test(s)) os = '📱 iOS';
  else if (/Android/i.test(s)) os = '📱 Android';
  else if (/Windows/i.test(s)) os = '💻 PC · Windows';
  else if (/Macintosh|Mac OS/i.test(s)) os = '💻 Mac';
  else if (/Linux/i.test(s)) os = '💻 Linux';
  return os;
}

// --- 내장(코드) 전시장 도면 휴지통 — 앱 설정 행에 숨김 목록으로 보관 ---
//   trashedBuiltin: { id: { at, by } } (복원 가능) / deletedBuiltin: [id] (영구 삭제 — 다시 안 보임)
async function builtinHidden() {
  if (!(cloud.configured() && cloud.user)) return new Set();
  try {
    const { data } = await cloud.getSettings();
    return new Set([...Object.keys(data.trashedBuiltin || {}), ...(data.deletedBuiltin || [])]);
  } catch (e) { return new Set(); }
}
async function trashBuiltin(id) {
  const { data } = await cloud.getSettings();
  const tb = { ...(data.trashedBuiltin || {}), [id]: { at: new Date().toISOString(), by: (cloud.user && cloud.user.email) || '' } };
  await cloud.saveSettings({ trashedBuiltin: tb });
}
// --- 전시장(showroom) 관리 — 내장 템플릿 분류 override + 사용자 정의 전시장 목록(빈 전시장도 표시) ---
async function builtinShowroomMap() {
  if (!(cloud.configured() && cloud.user)) return {};
  try { const { data } = await cloud.getSettings(); return data.builtinShowroom || {}; } catch { return {}; }
}
async function setBuiltinShowroom(id, room) {
  const { data } = await cloud.getSettings();
  const m = { ...(data.builtinShowroom || {}) };
  if (room) m[id] = room; else delete m[id];
  await cloud.saveSettings({ builtinShowroom: m });
}
async function knownShowrooms() {
  if (!(cloud.configured() && cloud.user)) return [];
  try { const { data } = await cloud.getSettings(); return Array.isArray(data.showrooms) ? data.showrooms.filter(Boolean) : []; } catch { return []; }
}
async function restoreBuiltin(id) {
  const { data } = await cloud.getSettings();
  const tb = { ...(data.trashedBuiltin || {}) }; delete tb[id];
  await cloud.saveSettings({ trashedBuiltin: tb });
}
async function purgeBuiltin(id) {
  const { data } = await cloud.getSettings();
  const tb = { ...(data.trashedBuiltin || {}) }; delete tb[id];
  const del = Array.from(new Set([...(data.deletedBuiltin || []), id]));
  await cloud.saveSettings({ trashedBuiltin: tb, deletedBuiltin: del });
}
// 작성자 표시 라벨 — 도면 데이터에 저장된 작성자명이 있으면 사용, 없으면 owner id 앞부분
function ownerLabel(row) {
  const d = row && row.data;
  const nm = d && (d.ownerName || d.author || d.ownerEmail);
  if (nm) return String(nm);
  const id = row && row.owner ? String(row.owner) : '';
  return id ? id.slice(0, 8) + '…' : '알 수 없음';
}

function buildLeftRail() {
  const rail = document.getElementById('left-rail');
  rail.querySelectorAll('.rail-btn').forEach((btn) => {
    btn.onclick = () => {
      if (btn.dataset.sec) showSection(btn.dataset.sec);
      else if (btn.dataset.act === 'template') openTemplateDialog();
      else if (btn.dataset.soon) flash(`'${btn.dataset.soon}'은(는) 곧 추가됩니다`);
    };
  });
}

// ---------------------------------------------------------------------------
// 좌측: 방 추가 팔레트 + 가구 라이브러리
// ---------------------------------------------------------------------------
function buildRoomPalette() {
  const wrap = document.getElementById('room-palette');
  wrap.innerHTML = '';
  const hint = wrap.previousElementSibling;
  let mode = 'select';          // select | outline | draw | wall
  let drawType = 'room';
  const chips = {};
  const toolBtns = {};

  const syncChips = () => {
    for (const [k, b] of Object.entries(chips)) b.classList.toggle('active', mode === 'draw' && k === drawType);
  };
  const setHint = () => {
    if (!hint) return;
    hint.textContent =
      mode === 'outline' ? '모서리 클릭으로 외벽을 이어 그림(길이 표시). 더블클릭=벽 마침(누적), 시작점 클릭=닫기, Esc=취소'
      : mode === 'draw' ? '공간을 고르고, 대각선으로 드래그해 방을 그리세요 (3D: 바닥에서 좌클릭 드래그 · 화면 회전은 우클릭 드래그)'
      : mode === 'wall' ? '벽을 클릭하면 트기↔막기 (맞닿은 두 방이 함께 처리됨)'
      : mode === 'measure' ? '두 점을 클릭해 거리를 재세요 (방·외벽 꼭짓점에 자동 스냅). Esc=끝'
      : mode === 'erase' ? '지울 대상을 클릭하세요 — 벽은 선 한 칸씩, 방·가구·창호는 통째로 삭제. Esc=끝'
      : mode === 'label' ? '도면 위를 클릭해 이름(라벨)을 쓰세요. 드래그로 이동 · 더블클릭 수정 · 삭제 모드로 제거'
      : '선택/이동 모드 — 방을 클릭해 선택하고 드래그로 옮기세요';
  };
  const setMode = (m) => {
    mode = m;
    for (const [k, b] of Object.entries(toolBtns)) b.classList.toggle('on', k === m);
    if (_editor) {
      _editor.setDrawOutline(m === 'outline');
      _editor.setDrawRoom(m === 'draw' ? drawType : null);
      if (_viewer && _viewer.setDrawRoom) _viewer.setDrawRoom(m === 'draw' ? drawType : null);   // 3D 에서도 방 그리기
      _editor.setWallEdit(m === 'wall');
      _editor.setMeasure(m === 'measure');
      _editor.setErase(m === 'erase');
      _editor.setLabelMode(m === 'label');
    }
    const wt = document.getElementById('wall-toolbar');
    if (wt) wt.classList.toggle('hidden', m !== 'outline');
    syncChips(); setHint();
  };

  // --- 액션들 ---
  const soon = (name) => flash(`'${name}'은(는) 곧 추가됩니다`);
  const openWindows = (tab) => { showSection('win'); if (tab && _winSelectTab) _winSelectTab(tab); };
  const transformDesign = (kind, name) => {
    const ok = _editor.transformDesign(kind);
    flash(ok ? `도면을 ${name}했습니다` : '변환할 도면이 없습니다 (먼저 방/외벽을 그리세요)');
  };

  // Archisketch 사이드바 구조 (그룹별 도구)
  const GROUPS = [
    { label: '방 만들기', items: [
      { ic: '📐', label: '벽 그리기', key: 'L', mode: 'outline' },
      { ic: '✏️', label: '방 그리기', key: 'F', mode: 'draw' },
      { ic: '🗑️', label: '삭제', key: 'D', mode: 'erase' },
    ] },
    { label: '구조물 그리기', items: [
      { ic: '🪟', label: '창', action: () => openWindows('창문') },
      { ic: '🚪', label: '문', action: () => openWindows('문') },
    ] },
    { label: '일반', items: [
      { ic: '🖱️', label: '선택 / 이동', key: 'Esc', mode: 'select' },
      { ic: '🏷️', label: '이름표(라벨)', key: 'T', mode: 'label' },
      { ic: '🔗', label: '그룹화', key: 'Shift', soon: true },
    ] },
  ];
  for (const g of GROUPS) {
    const grp = document.createElement('div');
    grp.className = 'tool-group';
    grp.innerHTML = `<div class="tool-group-label">${g.label}</div>`;
    for (const it of g.items) {
      const r = document.createElement('button');
      r.className = 'tool-row';
      const badge = it.key ? `<span class="kbd${it.soon ? ' soon' : ''}">${it.key}</span>` : (it.soon ? '<span class="kbd soon">곧</span>' : '');
      r.innerHTML = `<span class="ti">${it.ic}</span><span class="tl">${it.label}</span>${badge}`;
      if (it.mode) { toolBtns[it.mode] = r; r.onclick = () => setMode(mode === it.mode && it.mode !== 'select' ? 'select' : it.mode); }
      else if (it.soon) r.onclick = () => soon(it.label);
      else if (it.action) r.onclick = it.action;
      grp.appendChild(r);
    }
    wrap.appendChild(grp);
  }
  setMode('select');

  // 공간 추가 그룹 (색상 칩)
  const roomGroup = document.createElement('div');
  roomGroup.className = 'tool-group';
  roomGroup.innerHTML = '<div class="tool-group-label">공간 추가 <small>클릭 추가 · 드래그로 외벽 안에</small></div>';
  const chipWrap = document.createElement('div');
  chipWrap.className = 'room-chips';
  for (const key of ROOM_PALETTE_TYPES) {
    const t = ROOM_TYPES[key]; if (!t) continue;
    const b = document.createElement('button');
    b.className = 'room-chip';
    b.style.background = t.color;
    b.textContent = t.label;
    b.title = `${t.label} — 클릭 추가 / 외벽 안으로 드래그`;
    b.draggable = true;
    b.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', 'room:' + key);
      e.dataTransfer.effectAllowed = 'copy';
    });
    b.onclick = () => {
      if (mode === 'draw') { drawType = key; if (_editor) _editor.setDrawRoom(key); if (_viewer && _viewer.setDrawRoom) _viewer.setDrawRoom(key); syncChips(); }
      else addRoom(key);
    };
    chips[key] = b;
    chipWrap.appendChild(b);
  }
  roomGroup.appendChild(chipWrap);
  wrap.appendChild(roomGroup);

  // 단축키: ESC=선택, L=벽그리기, F=방그리기, W=벽트기, D=삭제, M=측정
  if (!buildRoomPalette._keys) {
    buildRoomPalette._keys = true;
    window.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (e.key === 'Escape') setMode('select');
      else if (k === 'l' || k === 'o') setMode(mode === 'outline' ? 'select' : 'outline');
      else if (k === 'f') setMode(mode === 'draw' ? 'select' : 'draw');
      else if (k === 'm') setMode(mode === 'measure' ? 'select' : 'measure');
      else if (k === 'd') setMode(mode === 'erase' ? 'select' : 'erase');
      else if (k === 't') setMode(mode === 'label' ? 'select' : 'label');
    });
  }
}

// ---------------------------------------------------------------------------
// 벽 그리기 컨텍스트 툴바 + 길이 직접 입력 상자 (Archisketch 스타일)
// ---------------------------------------------------------------------------
function buildWallTools(editor) {
  const bar = document.getElementById('wall-toolbar');
  const lenBox = document.getElementById('wall-len');
  if (!bar || !lenBox) return;
  const thick = document.getElementById('wt-thick');
  const snap = document.getElementById('wt-snap');
  const ortho = document.getElementById('wt-ortho');

  // 초기값 반영
  thick.value = editor.wallThickness();
  snap.checked = editor.snapMode;
  ortho.checked = editor.orthoMode;
  thick.onchange = () => { thick.value = editor.setWallThickness(thick.value); };
  snap.onchange = () => { editor.setSnapMode(snap.checked); const tb = document.getElementById('tb-snap'); if (tb) tb.classList.toggle('on', snap.checked); };
  ortho.onchange = () => editor.setOrthoMode(ortho.checked);

  let typing = false;
  lenBox.addEventListener('focus', () => { typing = true; });
  lenBox.addEventListener('blur', () => { typing = false; lenBox.classList.add('hidden'); });
  lenBox.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); if (editor.commitOutlineLength(parseFloat(lenBox.value))) lenBox.blur(); }
    else if (e.key === 'Escape') { e.preventDefault(); lenBox.blur(); }
  });

  // 그리는 중 숫자를 누르면 바로 길이 입력 모드로
  window.addEventListener('keydown', (e) => {
    if (!editor.drawOutline || !editor.outlineDraft) return;
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (/^[0-9]$/.test(e.key)) { e.preventDefault(); lenBox.classList.remove('hidden'); lenBox.value = e.key; lenBox.focus(); }
  });

  // 편집기가 알려주는 현재 구간 길이/위치를 상자에 반영
  // 상자는 '숫자를 직접 입력할 때만' 보이게(캔버스 치수와 중복 방지). 위치·값만 갱신.
  editor.onOutlineChange = (st) => {
    if (!st || !st.active) { lenBox.classList.add('hidden'); return; }
    lenBox.style.left = Math.round(st.x + 12) + 'px';
    lenBox.style.top = Math.round(st.y - 12) + 'px';
    if (!typing && document.activeElement !== lenBox) lenBox.value = st.lengthMm;
  };
}

// ---------------------------------------------------------------------------
// 텍스트 라벨(방 이름) 입력 상자 관리
// ---------------------------------------------------------------------------
function buildLabelTool(editor) {
  const box = document.getElementById('label-edit');
  if (!box) return;
  let active = false;
  const finish = (commit) => {
    if (!active) return;
    active = false;
    box.classList.add('hidden');
    if (commit) editor.commitLabel(box.value); else editor.cancelLabel();
  };
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  box.addEventListener('blur', () => finish(true));   // 포커스 잃으면 저장
  editor.onLabelEdit = (label, [px, py]) => {
    active = true;
    box.value = label.text || '';
    box.style.left = Math.round(px) + 'px';
    box.style.top = Math.round(py) + 'px';
    box.classList.remove('hidden');
    box.focus(); box.select();
  };
}

function addRoom(type) {
  // 기존 도면 우측 빈 곳에 배치
  const d = store.design;
  let maxX = 0, minY = 0;
  for (const r of d.rooms) maxX = Math.max(maxX, r.x + r.w);
  const t = ROOM_TYPES[type];
  store.commit((dd) => {
    const room = {
      id: 'r' + Date.now().toString(36),
      type, name: t.label,
      x: maxX + 600, y: 0, w: 3000, d: 3000,
    };
    dd.rooms.push(room);
    store.selectedRoom = room.id;
    store.selectedFurniture = null;
  });
}

function buildLibrary() {
  const tabs = document.getElementById('lib-tabs');
  const grid = document.getElementById('lib-grid');
  tabs.innerHTML = '';
  let active = CATEGORIES[0];

  const TABS = [...CATEGORIES];

  const render = () => {
    grid.innerHTML = '';
    for (const item of FURNITURE_CATALOG.filter((f) => f.cat === active)) {
      const card = document.createElement('div');
      card.className = 'lib-card';
      card.draggable = true;
      card.title = `${item.name} (${item.w}×${item.d}mm) — 도면으로 끌어다 놓으세요`;
      card.innerHTML = `
        <div class="lib-thumb" style="--c:${item.color}">${thumbSvg(item)}</div>
        <div class="lib-name">${item.name}</div>
        <div class="lib-dim">${(item.w/10|0)}×${(item.d/10|0)}cm</div>`;
      card.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/plain', item.id);
        e.dataTransfer.effectAllowed = 'copy';
      });
      card.addEventListener('dblclick', () => {
        // 더블클릭 → 화면 중앙에 추가
        const d = store.design;
        let cx = 4000, cy = 4000;
        if (d.rooms.length) {
          const r = d.rooms[0]; cx = r.x + r.w / 2; cy = r.y + r.d / 2;
        }
        store.commit((dd) => {
          dd.furniture.push({ id: 'f' + Date.now().toString(36), catalogId: item.id, x: cx, y: cy, rotation: 0 });
        });
      });
      grid.appendChild(card);
    }
  };

  for (const cat of TABS) {
    const t = document.createElement('button');
    t.className = 'lib-tab' + (cat === active ? ' active' : '');
    t.textContent = cat;
    t.onclick = () => {
      active = cat;
      [...tabs.children].forEach((c) => c.classList.toggle('active', c.textContent === cat));
      render();
    };
    tabs.appendChild(t);
  }
  render();
}

function thumbSvg(item) {
  const map = {
    sofa: '<rect x="3" y="14" width="26" height="12" rx="3"/><rect x="3" y="8" width="6" height="18" rx="2"/><rect x="23" y="8" width="6" height="18" rx="2"/>',
    bed: '<rect x="3" y="6" width="26" height="20" rx="2"/><rect x="6" y="9" width="9" height="7" rx="1.5" fill="#fff" opacity=".6"/><rect x="17" y="9" width="9" height="7" rx="1.5" fill="#fff" opacity=".6"/>',
    table: '<rect x="5" y="10" width="22" height="12" rx="2"/><rect x="6" y="22" width="2" height="6"/><rect x="24" y="22" width="2" height="6"/>',
    chair: '<rect x="9" y="14" width="14" height="12" rx="2"/><rect x="9" y="6" width="14" height="8" rx="2"/>',
    diningSet: '<rect x="7" y="11" width="18" height="10" rx="1.5"/><rect x="8" y="4" width="6" height="5" rx="1"/><rect x="18" y="4" width="6" height="5" rx="1"/><rect x="8" y="23" width="6" height="5" rx="1"/><rect x="18" y="23" width="6" height="5" rx="1"/>',
    tvstand: '<rect x="3" y="14" width="26" height="10" rx="1.5"/><rect x="10" y="5" width="12" height="7" rx="1" opacity=".5"/><rect x="5" y="24" width="2" height="3"/><rect x="25" y="24" width="2" height="3"/>',
    kbase: '<rect x="4" y="12" width="24" height="15" rx="1"/><rect x="3" y="10" width="26" height="3" rx="1" opacity=".6"/><rect x="15.5" y="14" width="1" height="11" fill="#fff" opacity=".7"/>',
    kwall: '<rect x="4" y="4" width="24" height="11" rx="1"/><rect x="15.5" y="6" width="1" height="7" fill="#fff" opacity=".7"/><rect x="4" y="22" width="24" height="6" rx="1" opacity=".3"/>',
    ktall: '<rect x="9" y="3" width="14" height="26" rx="1"/><rect x="11" y="12" width="10" height="6" fill="#333" opacity=".5"/>',
    hood: '<path d="M10 6h12v8l6 6H4l6-6z"/>',
    tv: '<rect x="3" y="7" width="26" height="15" rx="1.5"/><rect x="13" y="22" width="6" height="4"/>',
    rug: '<rect x="3" y="8" width="26" height="16" rx="1.5"/><rect x="6" y="11" width="20" height="10" rx="1" fill="#fff" opacity=".4"/>',
    plant: '<ellipse cx="16" cy="10" rx="8" ry="7"/><rect x="12" y="16" width="8" height="10" rx="1"/>',
    box: '<rect x="6" y="5" width="20" height="22" rx="2"/>',
  };
  return `<svg viewBox="0 0 32 32" fill="var(--c)">${map[item.kind] || map.box}</svg>`;
}

// 창호를 '문' 종류로 볼지 판정 (유리 없는 문 또는 라벨에 문/도어 포함)
function isDoorType(item) {
  return item.glass === false || /도어|문/.test(item.label || '');
}

// 창호 라이브러리 패널 (창문 / 문 분리)
function buildWindows() {
  const tabs = document.getElementById('win-tabs');
  const grid = document.getElementById('win-grid');
  if (!tabs || !grid) return;
  tabs.innerHTML = '';

  const WIN_TABS = ['창문', '문'];
  let active = WIN_TABS[0];

  const render = () => {
    grid.innerHTML = '';
    const wantDoor = active === '문';
    for (const item of WINDOW_CATALOG.filter((w) => isDoorType(w) === wantDoor)) {
      grid.appendChild(windowCard(item));
    }
  };

  const selectTab = (name) => {
    if (!WIN_TABS.includes(name)) return;
    active = name;
    [...tabs.children].forEach((c) => c.classList.toggle('active', c.textContent === name));
    render();
  };
  for (const name of WIN_TABS) {
    const t = document.createElement('button');
    t.className = 'lib-tab' + (name === active ? ' active' : '');
    t.textContent = name;
    t.onclick = () => selectTab(name);
    tabs.appendChild(t);
  }
  _winSelectTab = selectTab;   // 도구 버튼(창/문)에서 탭 전환할 수 있게 노출
  render();
}

// 창호 카드 한 장 생성
function windowCard(item) {
  const isDoor = item.glass === false;
  const card = document.createElement('div');
  card.className = 'lib-card';
  card.draggable = true;
  card.title = `${item.label} (${item.w}×${item.h}mm) — 벽으로 끌어다 놓거나, 더블클릭으로 벽 없이 바로 올리기`;
  card.innerHTML = `
    <div class="lib-thumb">${winThumb(item, isDoor)}</div>
    <div class="lib-name">${item.label}</div>
    <div class="lib-dim">${(item.w/10|0)}×${(item.h/10|0)}cm</div>`;
  card.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('text/plain', 'win:' + item.id);
    e.dataTransfer.effectAllowed = 'copy';
  });
  card.addEventListener('dblclick', () => {
    // 더블클릭 → 벽 없이 화면에 바로 올림(자유 배치). 이후 드래그로 이동, W로 크기조절
    if (_editor && _editor._addFreeOpening) _editor._addFreeOpening(item.id);
  });
  return card;
}

function winThumb(item, isDoor) {
  if (isDoor) {
    return `<svg viewBox="0 0 32 32" fill="none" stroke="#4a5560" stroke-width="2">
      <rect x="8" y="4" width="16" height="24" rx="1"/><circle cx="20" cy="16" r="1.5" fill="#4a5560"/></svg>`;
  }
  const panes = Math.max(1, item.panes || 1);
  let bars = '';
  for (let i = 1; i < panes; i++) { const x = 4 + (24 * i) / panes; bars += `<line x1="${x}" y1="7" x2="${x}" y2="25"/>`; }
  return `<svg viewBox="0 0 32 32" fill="#bcd6e6" stroke="#4a5560" stroke-width="2">
    <rect x="4" y="7" width="24" height="18" rx="1"/>${bars}</svg>`;
}

// ---------------------------------------------------------------------------
// 우측: 선택 항목 속성 패널
// ---------------------------------------------------------------------------
function renderProperties(editor) {
  const panel = document.getElementById('prop-body');
  const d = store.design;
  const room = d.rooms.find((r) => r.id === store.selectedRoom);
  const furn = d.furniture.find((f) => f.id === store.selectedFurniture);

  const op = (d.openings || []).find((o) => o.id === store.selectedOpening);

  if (room) { panel.innerHTML = roomForm(room); bindRoomForm(room); return; }
  if (furn) { panel.innerHTML = furnForm(furn); bindFurnForm(furn); return; }
  if (op)   { panel.innerHTML = openingForm(op); bindOpeningForm(op); return; }
  if (store.selectedOutline != null && d.outline) { panel.innerHTML = outlineForm(); bindOutlineForm(); return; }

  // 선택 없음 → 미니맵 + 층 관리 + 상세 설정 (Archisketch 우측 패널 구조)
  const ops = d.openings || [];
  const netArea = d.rooms.reduce((s, r) => s + r.w * r.d, 0) / 1e6;      // 실면적(방 합)
  let grossArea = netArea;                                               // 실면적+내외벽(외곽 폴리곤 면적)
  const paths = (d.outline && d.outline.paths) || [];
  for (const p of paths) {
    const pts = p.points || [];
    if (pts.length >= 3) grossArea = Math.max(grossArea, Math.abs(polyArea(pts)) / 1e6);
  }
  const woVal = d.wallOpacity2d != null ? d.wallOpacity2d : (_viewer ? _viewer.wallOpacity : 1);
  const foVal = d.floorOpacity != null ? d.floorOpacity : (_viewer ? _viewer.floorOpacity : 1);
  panel.innerHTML = `
    <div class="prop-empty">
      <p class="ph" style="margin-top:0">📝 건축주 요청사항 (메모)</p>
      <textarea id="p-note" rows="8" placeholder="예) 주방 상부장 추가, 데크 확장, 콘센트 위치, 마감 색상 협의 내용 등"
        style="width:100%;min-height:150px;resize:vertical;font:inherit;padding:10px 11px;border:1px solid var(--line,#e0e0e0);border-radius:9px;box-sizing:border-box;line-height:1.55">${esc(d.note || '')}</textarea>
      <button id="p-note-save" class="wide-btn" style="margin-top:8px;background:#c8102e;color:#fff;border-color:#c8102e;font-weight:700">💾 메모 저장</button>
      <p class="hint" style="margin-bottom:14px">· 저장하면 도면과 함께 저장되고, <b>계약서로 보내기</b> 시 전자계약서 메모로 전달됩니다.</p>

      <div class="mini-wrap">
        <div class="mini-label">미니맵</div>
        <canvas id="mini-cv" class="minimap-cv" width="248" height="150"></canvas>
      </div>

      <label class="fld"><span>도면 이름</span><input id="p-name" value="${esc(d.name)}"></label>

      <p class="ph">층 관리 (복층)</p>
      <label class="fld"><span>현재 층</span><select id="p-floor">
        ${store.floorList().map((f, i) => `<option value="${i}"${i === store.activeFloorIndex() ? ' selected' : ''}>${esc(f.name)}</option>`).join('')}
      </select></label>
      <button id="p-addfloor" class="wide-btn">＋ 위층 추가 (현재 층 복제)</button>
      ${store.floorList().length > 1 ? `<button id="p-delfloor" class="wide-btn danger-outline">현재 층(${esc(store.floorList()[store.activeFloorIndex()].name)}) 삭제</button>` : ''}
      <label class="fld"><span>층 높이 (mm)</span><input id="p-ceil" type="number" step="50" value="${d.ceilingHeight}"></label>
      <label class="fld" title="집을 콘크리트 기초 위에 올림 — 3D에서 기초 높이만큼 집·데크·포치가 올라가고 아래에 기초/데크 하부 마감이 생김 (0 = 기초 없음)"><span>기초 높이 (mm)</span><input id="p-found" type="number" min="0" max="1500" step="50" value="${d.foundationHeight || 0}"></label>

      <p class="ph mt">상세 설정</p>
      <div class="seg" id="area-seg">
        <button class="seg-btn active" data-a="net">실면적</button>
        <button class="seg-btn" data-a="gross">실면적+내외벽</button>
      </div>
      <div class="area-box"><b id="area-num">${netArea.toFixed(1)}</b> m² <small id="area-py">(${(netArea/3.305).toFixed(1)}평)</small></div>
      <label class="fld"><span>슬래브 두께 (mm)</span><input id="p-slab" type="number" step="10" value="${d.slabThickness || 0}"></label>
      <label class="fld"><span>벽 투명도 <small id="wo-val">${Math.round(woVal*100)}%</small></span>
        <input id="wo-range" type="range" min="0.1" max="1" step="0.05" value="${woVal}"></label>
      <label class="fld"><span>바닥 투명도 <small id="fo-val">${Math.round(foVal*100)}%</small> <small style="color:var(--muted)">· 낮추면 밑그림 비침</small></span>
        <input id="fo-range" type="range" min="0" max="1" step="0.05" value="${foVal}"></label>

      <div class="info-row"><span>공간 · 가구 · 창호</span><b>${d.rooms.length} · ${d.furniture.length} · ${ops.length}</b></div>
      <p class="hint">· 외장재·지붕 마감은 좌측 <b>마감재</b> 패널에서 고르세요.<br>· 슬래브 두께는 구조 정보용으로 저장됩니다.</p>
    </div>`;
  document.getElementById('p-name').onchange = (e) => store.commit((dd) => dd.name = e.target.value);
  document.getElementById('p-ceil').onchange = (e) => store.commit((dd) => dd.ceilingHeight = +e.target.value || 2400);
  document.getElementById('p-found').onchange = (e) => store.commit((dd) => { dd.foundationHeight = Math.max(0, Math.min(1500, Math.round(+e.target.value || 0))); });
  document.getElementById('p-slab').onchange = (e) => store.commit((dd) => dd.slabThickness = Math.max(0, +e.target.value || 0));
  { const nt = document.getElementById('p-note'); if (nt) nt.onchange = (e) => store.commit((dd) => dd.note = e.target.value); }
  { const nb = document.getElementById('p-note-save'); if (nb) nb.onclick = () => {
      const nt = document.getElementById('p-note'); if (nt) store.commit((dd) => dd.note = nt.value);   // 입력값 먼저 반영
      const sv = document.getElementById('tb-save'); if (sv) sv.click(); else flash('메모가 반영됐습니다 — 상단 저장으로 보관하세요');   // 도면과 함께 저장
    }; }
  const afterFloorChange = () => { if (_editor) _editor.applyInitialView(); if (_viewer) _viewer.dirty = true; };
  document.getElementById('p-floor').onchange = (e) => { store.switchFloor(+e.target.value); afterFloorChange(); };
  document.getElementById('p-addfloor').onclick = () => {
    const i = store.addFloorFromCurrent();
    afterFloorChange();
    flash(`${store.floorList()[i].name} 추가됨 — 아래층 도면을 복제했습니다`);
  };
  const delFloor = document.getElementById('p-delfloor');
  if (delFloor) delFloor.onclick = () => {
    const cur = store.floorList()[store.activeFloorIndex()];
    if (confirm(`${cur.name} 도면을 삭제할까요? (되돌릴 수 없습니다)`)) { store.removeFloor(store.activeFloorIndex()); afterFloorChange(); }
  };
  const woRange = document.getElementById('wo-range');
  if (woRange) woRange.oninput = (e) => {
    const v = parseFloat(e.target.value);
    document.getElementById('wo-val').textContent = Math.round(v * 100) + '%';
    if (_viewer) { _viewer.wallOpacity = v; _viewer.dirty = true; }        // 3D 벽
    store.liveUpdate((dd) => { dd.wallOpacity2d = v; });                    // 2D 벽 선
  };
  if (woRange) woRange.onchange = () => store.liveEnd();
  const foRange = document.getElementById('fo-range');
  if (foRange) foRange.oninput = (e) => {
    const v = parseFloat(e.target.value);
    document.getElementById('fo-val').textContent = Math.round(v * 100) + '%';
    if (_viewer) { _viewer.floorOpacity = v; _viewer.dirty = true; }        // 3D 바닥
    store.liveUpdate((dd) => { dd.floorOpacity = v; });                     // 2D 바닥(밑그림 비침)
  };
  if (foRange) foRange.onchange = () => store.liveEnd();
  // 실면적 / 실면적+내외벽 전환
  document.querySelectorAll('#area-seg .seg-btn').forEach((b) => b.onclick = () => {
    document.querySelectorAll('#area-seg .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
    const a = b.dataset.a === 'gross' ? grossArea : netArea;
    document.getElementById('area-num').textContent = a.toFixed(1);
    document.getElementById('area-py').textContent = `(${(a/3.305).toFixed(1)}평)`;
  });
  // 미니맵 그리기 (뷰포트 사각형 실시간 갱신)
  const mini = document.getElementById('mini-cv');
  if (mini) { const tick = () => { if (!mini.isConnected) return; drawMinimap(mini, editor); requestAnimationFrame(tick); }; tick(); }
}

// 외곽 점은 [x,y] 배열로 저장됨 (구버전 {x,y}도 안전 처리)
const ptX = (p) => (Array.isArray(p) ? p[0] : p.x);
const ptY = (p) => (Array.isArray(p) ? p[1] : p.y);

// 다각형 면적 (신발끈 공식, mm²)
function polyArea(pts) {
  let a = 0;
  for (let i = 0, n = pts.length; i < n; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    a += ptX(p) * ptY(q) - ptX(q) * ptY(p);
  }
  return a / 2;
}

// 미니맵 — 도면 개요 + 현재 2D 뷰포트 사각형
function drawMinimap(cv, editor) {
  const ctx = cv.getContext('2d');
  const d = store.design;
  const W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#eef1f6'; ctx.fillRect(0, 0, W, H);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const acc = (x, y) => { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); };
  for (const r of d.rooms) { acc(r.x, r.y); acc(r.x + r.w, r.y + r.d); }
  for (const p of (d.outline && d.outline.paths) || []) for (const pt of p.points || []) acc(ptX(pt), ptY(pt));
  if (!isFinite(minX)) {
    ctx.fillStyle = '#9aa4b0'; ctx.font = '12px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText('도면이 비어 있습니다', W / 2, H / 2); ctx.textAlign = 'start';
    return;
  }
  const pad = 12, bw = Math.max(1, maxX - minX), bh = Math.max(1, maxY - minY);
  const s = Math.min((W - pad * 2) / bw, (H - pad * 2) / bh);
  const ox = (W - bw * s) / 2 - minX * s, oy = (H - bh * s) / 2 - minY * s;
  const X = (x) => x * s + ox, Y = (y) => y * s + oy;
  // 외곽선 (닫힌 공간은 채움)
  for (const p of (d.outline && d.outline.paths) || []) {
    const pts = p.points || []; if (!pts.length) continue;
    ctx.beginPath(); ctx.moveTo(X(ptX(pts[0])), Y(ptY(pts[0])));
    for (let i = 1; i < pts.length; i++) ctx.lineTo(X(ptX(pts[i])), Y(ptY(pts[i])));
    if (p.closed) ctx.closePath();
    if (p.closed) { ctx.fillStyle = 'rgba(217,180,137,0.7)'; ctx.fill(); }  // 강화마루 톤
    ctx.strokeStyle = '#5b5f66'; ctx.lineWidth = 1.5; ctx.stroke();
  }
  // 방
  for (const r of d.rooms) {
    const t = ROOM_TYPES[r.type] || {};
    ctx.globalAlpha = 0.85; ctx.fillStyle = t.color || '#cbd5e1';
    ctx.fillRect(X(r.x), Y(r.y), r.w * s, r.d * s);
    ctx.globalAlpha = 1; ctx.strokeStyle = '#fff'; ctx.lineWidth = 1;
    ctx.strokeRect(X(r.x), Y(r.y), r.w * s, r.d * s);
  }
  // 현재 2D 뷰포트
  if (editor && editor.scale && editor.cssW) {
    const [wx0, wy0] = editor.toMm(0, 0);
    const [wx1, wy1] = editor.toMm(editor.cssW, editor.cssH);
    ctx.strokeStyle = '#2b6cff'; ctx.lineWidth = 1.5;
    ctx.strokeRect(X(wx0), Y(wy0), (wx1 - wx0) * s, (wy1 - wy0) * s);
  }
}

// ☀️ 햇빛·시간 패널 + 🧭 방위 — 계절·시각은 보기 설정(이 기기에 기억), 집 방향은 도면에 저장
const DIR8 = ['북', '북동', '동', '남동', '남', '남서', '서', '북서'];
const dirName = (az) => DIR8[Math.round((((az % 360) + 360) % 360) / 45) % 8];
function buildSunPanel(viewer) {
  const $ = (id) => document.getElementById(id);
  const hourEl = $('sun-hour'), timeEl = $('sun-time'), infoEl = $('sun-info'), faceEl = $('sun-face'), playEl = $('sun-play');
  if (!hourEl) return;
  try {
    const sv = JSON.parse(localStorage.getItem('seum_sun') || 'null');
    if (sv) { if (sv.hour >= 4 && sv.hour <= 23) viewer.sunHour = sv.hour; if (sv.season) viewer.season = sv.season; if (sv.lamp) viewer.lampMode = sv.lamp; }
  } catch (e) { /* noop */ }
  const save = () => { try { localStorage.setItem('seum_sun', JSON.stringify({ hour: viewer.sunHour, season: viewer.season, lamp: viewer.lampMode })); } catch (e) { /* noop */ } };
  const fmt = (h) => `${String(Math.floor(h)).padStart(2, '0')}:${String(Math.round((h % 1) * 60)).padStart(2, '0')}`;
  const syncUI = () => {
    hourEl.value = viewer.sunHour; timeEl.textContent = fmt(viewer.sunHour);
    document.querySelectorAll('#sun-season button').forEach((b) => b.classList.toggle('on', b.dataset.s === viewer.season));
    const nd = ((store.design.northDeg || 0) % 360 + 360) % 360, front = ((180 - nd) % 360 + 360) % 360;
    const opt = [...faceEl.options].find((o) => +o.value === front);
    if (opt) faceEl.value = opt.value;
    const c = document.querySelector('#compass2d .cp-rose'); if (c) c.setAttribute('transform', `rotate(${nd})`);
  };
  viewer.onDaylight = (st) => {
    if (viewer.lampMode === 'on' && st.elDeg > -1) infoEl.textContent = `해 높이 ${Math.round(st.elDeg)}° · 실내 조명 켜짐`;
    else if (st.elDeg <= -1) infoEl.textContent = viewer.lampMode === 'off' ? '🌙 밤 — 실내 조명 꺼짐' : st.hour < 12 ? '🌙 해 뜨기 전 — 실내 조명' : '🌙 밤 — 실내 조명이 켜져 있어요';
    else infoEl.textContent = `해 높이 ${Math.round(st.elDeg)}° · ${dirName(st.azDeg)}쪽에서 비춤`;
  };
  hourEl.oninput = () => { viewer.sunHour = +hourEl.value; timeEl.textContent = fmt(viewer.sunHour); viewer.applyDaylight(); save(); };
  document.querySelectorAll('#sun-season button').forEach((b) => b.onclick = () => { viewer.season = b.dataset.s; syncUI(); viewer.applyDaylight(); save(); });
  const lampEl = $('sun-lamp');
  const LAMP = { auto: '💡 자동', on: '💡 켜기', off: '💡 끄기' };
  const syncLamp = () => { if (lampEl) { lampEl.textContent = LAMP[viewer.lampMode] || LAMP.auto; lampEl.classList.toggle('on', viewer.lampMode === 'on'); } };
  if (lampEl) lampEl.onclick = () => {
    viewer.lampMode = { auto: 'on', on: 'off', off: 'auto' }[viewer.lampMode] || 'auto';
    syncLamp(); viewer.applyDaylight(); save();
  };
  syncLamp();
  faceEl.onchange = () => {
    const front = +faceEl.value, nd = (180 - front + 360) % 360;
    const st = store.design.site;
    if (st && (st.parcel || st.vec)) setSite({ rot: nd });   // 땅을 깔았으면 땅도 그 방향으로 돌림
    else store.commit((d) => { d.northDeg = nd; });
  };
  let timer = 0;
  playEl.onclick = () => {
    if (timer) { clearInterval(timer); timer = 0; playEl.textContent = '▶'; return; }
    playEl.textContent = '❚❚';
    timer = setInterval(() => {
      viewer.sunHour = viewer.sunHour >= 22.5 ? 5 : +(viewer.sunHour + 0.25).toFixed(2);
      syncUI(); viewer.applyDaylight();
    }, 160);
  };
  store.subscribe(syncUI);
  syncUI();
}

// 외장/지붕 표시 상태를 한 곳에서 제어 — 플로팅 버튼 + 패널 토글을 함께 동기화
const OUTER_CTRL = { showExterior: ['view-ext', 'ex-show'], showRoof: ['view-roof', 'rf-show'] };
function applyOuter(flag, on) {
  if (!_viewer) return;
  _viewer[flag] = on;
  _viewer.dirty = true;
  const [btnId, chkId] = OUTER_CTRL[flag];
  const btn = document.getElementById(btnId); if (btn) btn.classList.toggle('on', on);
  const chk = document.getElementById(chkId); if (chk) chk.checked = on;
}
// 자재/색상을 바꾸면 외관을 자동으로 켜서 변화가 바로 보이게 함
function showExterior() { applyOuter('showExterior', true); }
function showRoof() { applyOuter('showRoof', true); }

// ---------------------------------------------------------------------------
// 좌측 '마감재' 패널 — 재질 썸네일 라이브러리 (외장재/지붕) · 검색 지원
// ---------------------------------------------------------------------------
// 지붕 형태 썸네일 — 정면에서 본 집 실루엣(벽 + 지붕 모양)에 지붕색 줄무늬. 형태별로 한눈에 구분
function roofShapeThumb(type, color, size = 88) {
  const c = document.createElement('canvas'); c.width = c.height = size;
  const x = c.getContext('2d'), s = size;
  x.fillStyle = '#eef2f6'; x.fillRect(0, 0, s, s);                       // 하늘
  x.fillStyle = '#cfd6c4'; x.fillRect(0, s * 0.86, s, s * 0.14);         // 잔디
  const L = s * 0.2, R = s * 0.8, top = s * 0.52, base = s * 0.86;       // 벽
  x.fillStyle = '#f4f1ea'; x.fillRect(L, top, R - L, base - top);
  x.strokeStyle = '#9aa0a8'; x.lineWidth = 1; x.strokeRect(L + 0.5, top + 0.5, R - L - 1, base - top - 1);
  x.fillStyle = '#8ca3b5'; x.fillRect(s * 0.44, s * 0.64, s * 0.12, s * 0.22);   // 문
  // 지붕 다각형 (처마는 벽보다 조금 밖으로)
  const eL = s * 0.12, eR = s * 0.88, eaveY = top + s * 0.02;
  const pts = {
    flat: [[eL, eaveY], [eR, eaveY], [eR, top - s * 0.07], [eL, top - s * 0.07]],
    gable: [[eL, eaveY], [eR, eaveY], [s * 0.5, s * 0.2]],
    asymGable: [[eL, eaveY], [eR, eaveY], [s * 0.36, s * 0.18]],
    hip: [[eL, eaveY], [eR, eaveY], [s * 0.66, s * 0.26], [s * 0.34, s * 0.26]],
    shed: [[eL, eaveY], [eR, eaveY], [eR, s * 0.22]],
  }[type] || [[eL, eaveY], [eR, eaveY], [s * 0.5, s * 0.2]];
  x.beginPath(); pts.forEach(([px, py], i) => (i ? x.lineTo(px, py) : x.moveTo(px, py))); x.closePath();
  x.fillStyle = color; x.fill();
  // 기와 줄(가로 줄무늬)로 재질감
  x.save(); x.clip();
  x.strokeStyle = 'rgba(255,255,255,0.14)'; x.lineWidth = 1;
  for (let y = eaveY; y > 0; y -= s * 0.05) { x.beginPath(); x.moveTo(0, y); x.lineTo(s, y); x.stroke(); }
  x.restore();
  x.strokeStyle = 'rgba(0,0,0,0.35)'; x.lineWidth = 1.5; x.stroke();
  return c.toDataURL();
}

function buildFinish() {
  const wrap = document.getElementById('finish-body');
  if (!wrap) return;
  const EXT = [
    ['metal', '메탈사이딩'], ['metalV', '골강판(세로 골)'], ['cement', '시멘트사이딩'], ['ceramic', '세라믹사이딩'],
    ['stucco', '스타코'], ['brick', '벽돌'], ['wood', '목재 사이딩'], ['stone', '석재'],
  ];
  // 썸네일 캐시 (패턴 생성 비용 절감) — 가로/세로 시공 방향별로 따로
  const cache = {};
  const extThumb = (k, dir) => { const key = 'e:' + k + ':' + (dir || 'h'); return cache[key] || (cache[key] = swatchDataURL(extKind(k, dir), EXTERIOR_MATERIALS[k].color)); };
  const roofThumb = (type, c) => cache['r:' + type + c] || (cache['r:' + type + c] = roofShapeThumb(type, c));

  let query = '';
  let roofTarget = 'all';   // 지붕 적용 대상: 'all'(전체 공통) 또는 외곽선 경로(건물) index
  wrap.innerHTML = `
    <div class="fin-cats" id="fin-cats"></div>
    <div id="fin-product" class="hidden"></div>
    <div id="fin-generic">
    <div class="fin-search"><input id="fin-q" type="text" placeholder="🔍 마감재 검색 (예: 벽돌, 목재)"></div>
    <div id="fin-cat"></div>
    <div class="tool-group-label" style="margin-top:12px">외장재 (벽 마감) <small class="muted">기본 질감</small></div>
    <div class="mat-grid" id="fin-ext"></div>
    <div id="fin-dir-wrap">
      <div class="tool-group-label" style="margin-top:12px">사이딩 시공 방향</div>
      <div class="seg" id="fin-dir">
        <button type="button" class="seg-btn" data-dir="h" title="판재 줄이 가로로 (기본)">가로 줄 ☰</button>
        <button type="button" class="seg-btn" data-dir="v" title="판재 줄이 세로로 — 세로 시공">세로 줄 ▥</button>
      </div>
    </div>
    <div class="tool-group-label" style="margin-top:12px">외장 색상</div>
    <div class="swatches" id="fin-ex-sw"></div>
    <div class="tool-group-label" style="margin-top:12px">2색·부분 시공 (면·띠 색 지정)</div>
    <p class="panel-sub small" style="margin-top:2px;margin-bottom:6px">벽마다 다른 색·재질, 또는 한 벽에 색 2개(포인트 띠)를 넣을 때.</p>
    <div id="fin-2color-panel"></div>
    <div class="tool-group-label" style="margin-top:14px" id="fin-roof-h">지붕</div>
    <div id="fin-roof-target" class="seg hidden" style="flex-wrap:wrap;margin-bottom:8px"></div>
    <div class="mat-grid" id="fin-roof"></div>
    <div class="tool-group-label" style="margin-top:12px">용마루 방향</div>
    <div class="seg" id="fin-ridge">
      <button type="button" class="seg-btn" data-ridge="z" title="용마루가 도면 세로(위↕아래) 방향 — 박공 삼각면이 위·아래(북·남)쪽에">세로 ↕</button>
      <button type="button" class="seg-btn" data-ridge="x" title="용마루가 도면 가로(좌↔우) 방향 — 박공 삼각면이 좌·우(서·동)쪽에">가로 ↔</button>
    </div>
    <div class="tool-group-label" style="margin-top:12px">지붕 경사 <small class="muted" id="fin-rise-v"></small></div>
    <input id="fin-rise" type="range" min="200" max="2600" step="50" style="width:100%">
    <div class="tool-group-label" style="margin-top:8px">지붕 두께 <small class="muted" id="fin-thick-v"></small></div>
    <input id="fin-thick" type="range" min="80" max="400" step="10" style="width:100%">
    <div class="tool-group-label" style="margin-top:12px">지붕 색상 (윗면)</div>
    <div class="swatches" id="fin-rf-sw"></div>
    <div class="tool-group-label" style="margin-top:12px">지붕 테두리·두께 색 (파사드)</div>
    <div class="swatches" id="fin-fascia-sw"></div>
    <div id="fin-gable-wrap">
      <div class="tool-group-label" style="margin-top:12px">박공(삼각) 벽 색상</div>
      <div class="swatches" id="fin-gable-sw"></div>
    </div>
    <p class="panel-sub small" style="margin-top:12px">재질·색상을 고르면 3D에서 외관이 자동으로 켜집니다.</p>
    </div>
    <div id="fin-more"></div>`;
  const qi = wrap.querySelector('#fin-q');
  qi.oninput = () => { query = qi.value.trim(); renderCards(); };
  // 면별 외장재(2색·부분 시공) UI 를 이 패널 안(#fin-2color-panel)에 인라인으로 생성
  if (_viewer) initFacePaint({
    viewer: _viewer, flash,
    mount: wrap.querySelector('#fin-2color-panel'),
    onShowExterior: showExterior,
    onNeed3D: () => { if (!_viewer.active && _dash && _dash.onModeChange) _dash.onModeChange('3d'); },
  });

  function renderCards() {
    const d = store.design, ex = d.exterior || {}, roof = d.roof || {};
    // 실물 모델(블렌더) 제품이 3D에 떠 있으면 공용 마감재 대신 '제품 옵션'만 — 질감은 블렌더 그대로, 색만 바뀜
    const m3 = d.model3d, prodOn = !!(m3 && m3.optionSets && m3.optionSets.length && _viewer && _viewer.usingModel3d);
    const prodEl = wrap.querySelector('#fin-product');
    prodEl.classList.toggle('hidden', !prodOn);
    wrap.querySelector('#fin-generic').classList.toggle('hidden', prodOn);
    if (prodOn) {
      const sel = m3.options || {};
      const sw = (c) => c.swatch || c.color || `linear-gradient(135deg, ${c.dark} 0%, ${c.light} 100%)`;
      const fam = familyVariants(m3.family);
      const famHtml = fam.length > 1 ? `
        <div class="po-head">🏘️ 형태 선택</div>
        <div class="po-vrow">${fam.map((v) => `<button type="button" class="po-var ${v.variant === m3.variant ? 'on' : ''}" data-tid="${esc(v.id)}">${esc(v.variant)}</button>`).join('')}</div>
        ${(fam.find((v) => v.variant === m3.variant) || {}).summary ? `<p class="po-sum">${esc(fam.find((v) => v.variant === m3.variant).summary)}</p>` : ''}
        <button type="button" class="wide-btn po-all ${_viewer.compare && _viewer.compare.family === m3.family ? 'on' : ''}" id="po-all">${_viewer.compare && _viewer.compare.family === m3.family ? '🏘️ 나란히 보기 끄기' : `🏘️ ${fam.length}가지 형태 나란히 보기`}</button>
        <div class="po-sep"></div>` : '';
      prodEl.innerHTML = famHtml + `
        <div class="po-head">🏠 제품 옵션${m3.label ? ` <small>${esc(m3.label)}</small>` : ''}</div>
        <p class="panel-sub small" style="margin:2px 0 10px">블렌더 실물 모델의 질감(나뭇결·이음)은 그대로, 색만 바뀌어요.</p>
        ${m3.optionSets.map((set) => {
          const cur = set.choices.find((c) => c.id === sel[set.key]) || set.choices[0];
          return `<div class="tool-group-label" style="margin-top:10px">${esc(set.label)} <small class="muted">${esc(cur.label)}</small></div>
            <div class="po-row">${set.choices.map((c) => `<button type="button" class="po-chip ${c.id === cur.id ? 'on' : ''}" data-k="${esc(set.key)}" data-id="${esc(c.id)}" title="${esc(c.label)}">
              <span class="po-sw" style="background:${sw(c)}"></span><span class="po-lb">${esc(c.label)}</span></button>`).join('')}</div>`;
        }).join('')}
        <div id="po-cat"></div>`;
      prodEl.querySelectorAll('.po-chip').forEach((b) => b.onclick = () => {
        store.commit((dd) => {
          if (!dd.model3d) return;
          dd.model3d.options = { ...(dd.model3d.options || {}), [b.dataset.k]: b.dataset.id };
          if (dd.model3d.catalogMats) { const cm = { ...dd.model3d.catalogMats }; delete cm[b.dataset.k]; dd.model3d.catalogMats = cm; }   // 색을 고르면 카탈로그 외장재 해제
        });
      });
      // 🧱 실제 외장재(카탈로그) — 외장·포인트 벽에 실제 자재 사진을 입힘
      const tsets = m3.optionSets.filter((st) => st.key === 'wall' || st.key === 'accent');
      const catEl = prodEl.querySelector('#po-cat');
      if (tsets.length && catEl) {
        if (!tsets.some((st) => st.key === _catTarget)) _catTarget = tsets[0].key;
        const cms = m3.catalogMats || {};
        // 고른 자재가 있는 쪽은 색 칩 대신 자재 이름 표시
        tsets.forEach((st) => { if (cms[st.key]) {
          const lb = [...prodEl.querySelectorAll('.tool-group-label')].find((x) => x.textContent.startsWith(st.label));
          if (lb) { lb.querySelector('small').textContent = '🧱 ' + catalogLabel(cms[st.key]); lb.nextElementSibling.querySelectorAll('.po-chip').forEach((x) => x.classList.remove('on')); }
        } });
        renderCatalogPicker(catEl, {
          targets: tsets.map((st) => ({ key: st.key, label: st.label })), target: _catTarget,
          onTarget: (k) => { _catTarget = k; renderCards(); },
          cur: cms[_catTarget] || null, origLabel: '블렌더 원래 마감(색 옵션)',
          set: (pick) => store.commit((dd) => {
            if (!dd.model3d) return;
            const cm = { ...(dd.model3d.catalogMats || {}) };
            if (pick) cm[_catTarget] = pick; else delete cm[_catTarget];
            dd.model3d.catalogMats = cm;
          }),
        });
      }
      prodEl.querySelectorAll('.po-var').forEach((b) => b.onclick = () => switchVariant(b.dataset.tid));
      const allBtn = prodEl.querySelector('#po-all');
      if (allBtn) allBtn.onclick = () => toggleFamilyView();
      renderMore(true);
      return;
    }
    const match = (label) => !query || label.includes(query);

    const extEl = wrap.querySelector('#fin-ext');
    extEl.innerHTML = EXT.filter(([, l]) => match(l)).map(([k, l]) =>
      `<button class="mat-card ${k === ex.material ? 'on' : ''}" data-mat="${k}">
        <img class="mat-thumb" src="${extThumb(k, ex.dir)}" alt=""><span class="mat-name">${l}</span></button>`).join('')
      || `<p class="panel-sub small">검색 결과가 없습니다.</p>`;
    if (ex.catalog) extEl.querySelectorAll('.mat-card').forEach((b) => b.classList.remove('on'));   // 카탈로그 자재가 우선
    extEl.querySelectorAll('.mat-card').forEach((b) => b.onclick = () => {
      store.commit((dd) => { dd.exterior = dd.exterior || {}; dd.exterior.material = b.dataset.mat; dd.exterior.color = EXTERIOR_MATERIALS[b.dataset.mat].color; delete dd.exterior.catalog; });
      showExterior();
    });
    // 🧱 실제 취급 외장재(온라인 카탈로그) — 고르면 벽 전체에 실제 자재 사진
    const finCat = wrap.querySelector('#fin-cat');
    if (finCat) renderCatalogPicker(finCat, {
      cur: ex.catalog || null, origLabel: '기본 질감', query,
      set: (pick) => { store.commit((dd) => { dd.exterior = dd.exterior || {}; if (pick) dd.exterior.catalog = pick; else delete dd.exterior.catalog; }); showExterior(); },
    });
    // 시공 방향(가로/세로) — 가로 줄 사이딩(메탈·시멘트·세라믹)일 때만 표시
    const dirWrap = wrap.querySelector('#fin-dir-wrap');
    dirWrap.classList.toggle('hidden', !ROTATABLE.includes(ex.material || 'metal'));
    wrap.querySelectorAll('#fin-dir .seg-btn').forEach((b) => {
      b.classList.toggle('active', (ex.dir === 'v' ? 'v' : 'h') === b.dataset.dir);
      b.onclick = () => { store.commit((dd) => { dd.exterior = dd.exterior || {}; dd.exterior.dir = b.dataset.dir; }); showExterior(); };
    });

    // 지붕 적용 대상 (건물별) — 외곽선 경로가 2개 이상일 때만 '전체/건물 N' 선택 노출
    const shapes = outlineShapes(d.outline).filter((s) => s.closed);
    const paths = (d.outline && d.outline.paths) || [];
    const multi = shapes.length >= 2;
    if (!multi && roofTarget !== 'all') roofTarget = 'all';
    if (multi && roofTarget !== 'all' && !(roofTarget < shapes.length)) roofTarget = 'all';
    const tgtEl = wrap.querySelector('#fin-roof-target');
    tgtEl.classList.toggle('hidden', !multi);
    if (multi) {
      tgtEl.innerHTML = [`<button type="button" class="seg-btn ${roofTarget === 'all' ? 'active' : ''}" data-t="all">전체 공통</button>`]
        .concat(shapes.map((s, i) => `<button type="button" class="seg-btn ${roofTarget === i ? 'active' : ''}" data-t="${i}">건물 ${i + 1}</button>`)).join('');
      tgtEl.querySelectorAll('.seg-btn').forEach((btn) => btn.onclick = () => { roofTarget = btn.dataset.t === 'all' ? 'all' : +btn.dataset.t; renderCards(); });
    }
    // 현재 대상의 지붕 사양(표시용) + 쓰기 헬퍼(경로별 roof 에 저장, 없으면 공통값에서 시작)
    const effRoof = (roofTarget === 'all') ? (d.roof || {}) : ((paths[roofTarget] && paths[roofTarget].roof) || d.roof || {});
    const writeRoof = (mut) => store.commit((dd) => {
      if (roofTarget === 'all') { dd.roof = dd.roof || {}; mut(dd.roof); return; }
      const pp = (dd.outline && dd.outline.paths) ? dd.outline.paths[roofTarget] : null;
      if (!pp) { dd.roof = dd.roof || {}; mut(dd.roof); return; }
      pp.roof = pp.roof || { ...(dd.roof || {}) };
      mut(pp.roof);
    });

    const roofEl = wrap.querySelector('#fin-roof');
    roofEl.innerHTML = Object.entries(ROOF_TYPES).filter(([, t]) => match(t.label)).map(([k, t]) =>
      `<button class="mat-card ${k === effRoof.type ? 'on' : ''}" data-roof="${k}">
        <img class="mat-thumb" src="${roofThumb(k, effRoof.color || '#3a3f44')}" alt=""><span class="mat-name">${t.label}</span></button>`).join('')
      || `<p class="panel-sub small">검색 결과가 없습니다.</p>`;
    roofEl.querySelectorAll('.mat-card').forEach((b) => b.onclick = () => {
      writeRoof((r) => { r.type = b.dataset.roof; }); showRoof();
    });

    const exSw = wrap.querySelector('#fin-ex-sw');
    exSw.innerHTML = EXTERIOR_PALETTE.map((c) => `<button class="sw ${c === ex.color ? 'on' : ''}" style="background:${c}" data-c="${c}"></button>`).join('');
    exSw.querySelectorAll('.sw').forEach((b) => b.onclick = () => {
      store.commit((dd) => { dd.exterior = dd.exterior || {}; dd.exterior.color = b.dataset.c; delete dd.exterior.catalog; }); showExterior();
    });
    wrap.querySelectorAll('#fin-ridge .seg-btn').forEach((b) => {
      b.classList.toggle('active', (effRoof.ridge === 'x' ? 'x' : 'z') === b.dataset.ridge);
      b.onclick = () => { writeRoof((r) => { r.ridge = b.dataset.ridge; }); showRoof(); };
    });
    const rfSw = wrap.querySelector('#fin-rf-sw');
    rfSw.innerHTML = ROOF_PALETTE.map((c) => `<button class="sw ${c === effRoof.color ? 'on' : ''}" style="background:${c}" data-c="${c}"></button>`).join('');
    rfSw.querySelectorAll('.sw').forEach((b) => b.onclick = () => {
      writeRoof((r) => { r.color = b.dataset.c; }); showRoof();
    });
    // 지붕 테두리·두께(파사드) 색 — 기본 흰색. '지붕색과 동일'로 두께까지 한 색 가능
    const faSw = wrap.querySelector('#fin-fascia-sw');
    if (faSw) {
      const curFa = effRoof.fascia || '#ebe8e1';
      const faColors = ['#ebe8e1', '#ffffff', ...ROOF_PALETTE];
      faSw.innerHTML = `<button class="sw ${!effRoof.fascia || effRoof.fascia === effRoof.color ? '' : ''}" style="background:linear-gradient(135deg,${effRoof.color || '#3a3f44'} 50%,#fff 50%);font-size:9px" data-same="1" title="지붕색과 동일">＝</button>`
        + faColors.map((c) => `<button class="sw ${curFa === c ? 'on' : ''}" style="background:${c}" data-c="${c}"></button>`).join('');
      faSw.querySelectorAll('.sw').forEach((b) => b.onclick = () => {
        writeRoof((r) => { r.fascia = b.dataset.same ? (r.color || effRoof.color || '#3a3f44') : b.dataset.c; }); showRoof();
      });
    }
    // 박공(삼각) 벽 색상 — 박공/비대칭박공/외쪽 지붕에만 노출. '외장과 동일'(기본) + 색 선택
    const gableWrap = wrap.querySelector('#fin-gable-wrap');
    const gableSw = wrap.querySelector('#fin-gable-sw');
    if (gableWrap && gableSw) {
      const hasGable = ['gable', 'asymGable', 'shed'].includes(effRoof.type || 'gable');
      gableWrap.classList.toggle('hidden', !hasGable);
      if (hasGable) {
        const gColors = [...new Set([...EXTERIOR_PALETTE, ...ROOF_PALETTE])];
        gableSw.innerHTML = `<button class="sw ${!effRoof.gableColor ? 'on' : ''}" style="background:linear-gradient(135deg,${ex.color || '#c9c3b8'} 50%,#fff 50%);font-size:9px" data-same="1" title="외장재와 동일(기본)">＝</button>`
          + gColors.map((c) => `<button class="sw ${effRoof.gableColor === c ? 'on' : ''}" style="background:${c}" data-c="${c}"></button>`).join('');
        gableSw.querySelectorAll('.sw').forEach((b) => b.onclick = () => {
          writeRoof((r) => { if (b.dataset.same) delete r.gableColor; else r.gableColor = b.dataset.c; }); showRoof();
        });
      }
    }
    // 지붕 경사(높이)·두께 슬라이더 — 입력 중 라벨만 갱신, 놓으면 적용(undo 1회)
    const defRise = (ROOF_TYPES[effRoof.type] || ROOF_TYPES.gable || {}).rise || 1200;
    const riseEl = wrap.querySelector('#fin-rise'), riseV = wrap.querySelector('#fin-rise-v');
    if (riseEl) {
      const cur = effRoof.rise > 0 ? effRoof.rise : defRise;
      riseEl.value = Math.min(2600, Math.max(200, cur));
      if (riseV) riseV.textContent = `${riseEl.value}mm`;
      riseEl.oninput = () => { if (riseV) riseV.textContent = `${riseEl.value}mm`; };
      riseEl.onchange = () => { writeRoof((r) => { r.rise = +riseEl.value; }); showRoof(); };
    }
    const thEl = wrap.querySelector('#fin-thick'), thV = wrap.querySelector('#fin-thick-v');
    if (thEl) {
      const cur = effRoof.thickness > 0 ? effRoof.thickness : 180;
      thEl.value = Math.min(400, Math.max(80, cur));
      if (thV) thV.textContent = `${thEl.value}mm`;
      thEl.oninput = () => { if (thV) thV.textContent = `${thEl.value}mm`; };
      thEl.onchange = () => { writeRoof((r) => { r.thickness = +thEl.value; }); showRoof(); };
    }
    renderMore(false);
  }

  // ── 자재 리스트: 분류별(외장재·지붕·데크·내장재·방·화장실·현관문·단열·난방) 섹션 + 위쪽 바로가기 ──
  //   데크·방·화장실은 도면 바닥 색을 바로 바꾸고(실물 모델 제품은 블렌더 마감 그대로), 카탈로그 자재는 견적 참고용 목록
  const FLOOR_SETS = {
    deck: { types: ['deck', 'balcony', 'porch'], label: '데크 판재 색', colors: ['#7a5a43', '#5b4636', '#8a6a4f', '#b58b62', '#a7a39c', '#4a4a48'] },
    room: { types: null, label: '방·거실 바닥(마루) 색', colors: ['#cfb087', '#d8c4a6', '#c9bfb1', '#e2dccf', '#b08a64', '#8a6a4f'] },
    bath: { types: ['bath', 'utility'], label: '욕실 바닥 타일 색', colors: ['#d9dcdf', '#efece6', '#c9c3b8', '#8e8b87', '#5a5e63'] },
  };
  const NOT_ROOM = ['bath', 'utility', 'entrance', 'deck', 'balcony', 'porch'];
  const roomsOf = (key, rooms) => rooms.filter((r) => FLOOR_SETS[key].types ? FLOOR_SETS[key].types.includes(r.type) : !NOT_ROOM.includes(r.type));
  const won = (p) => { const t = String(p || '').trim(); if (!t || t === '0') return ''; return /^\d+$/.test(t) ? Number(t).toLocaleString('ko-KR') + '원' : t; };
  const catList = (items) => `<div class="cl-list">${items.map((it) => `<div class="cl-row">
      ${it.image ? `<img src="${esc(it.image)}" alt="" loading="lazy">` : '<span class="cl-ph">🧱</span>'}
      <span class="cl-t"><b>${esc(it.name || '')}</b><small>${esc([it.code, it.spec].filter((x) => x && x !== '0').join(' · '))}</small></span>
      ${won(it.price) ? `<span class="cl-p">${esc(won(it.price))}</span>` : ''}</div>`).join('')}</div>`;
  function renderMore(prodOn) {
    const d = store.design, more = wrap.querySelector('#fin-more'); if (!more) return;
    const secs = catalogSections();
    const sec = (re) => secs.filter((x) => re.test(x.title)).flatMap((x) => x.items);
    const extSec = sec(/외장/);
    const cat = {
      roof: sec(/지붕/), deck: extSec.filter((it) => /데크/.test(it.name || '')), int: sec(/내장/),
      room: sec(/^방$|^방\s|목문|중문/), bath: sec(/화장실|욕실/), door: sec(/방화문|현관/), etc: sec(/단열|난방/),
    };
    const q = query;
    const qf = (items) => items.filter((it) => !q || `${it.name} ${it.code} ${it.spec}`.includes(q));
    const floorBlock = (key) => {
      if (prodOn) return '';
      const rs = roomsOf(key, d.rooms || []);
      const cur = rs.length ? (rs[0].floorColor || '') : '';
      return `<div class="tool-group-label" style="margin-top:6px">${FLOOR_SETS[key].label} <small class="muted">${rs.length ? rs.length + '곳' : '도면에 없음'}</small></div>
        <div class="swatches fl-sw" data-k="${key}">${FLOOR_SETS[key].colors.map((c) => `<button class="sw ${c === cur ? 'on' : ''}" style="background:${c}" data-c="${c}" ${rs.length ? '' : 'disabled'}></button>`).join('')}</div>`;
    };
    const block = (id, title, inner) => inner.trim() ? `<section class="fl-sec" id="fin-sec-${id}"><div class="fl-h">${title}</div>${inner}</section>` : '';
    const listOr = (items, note) => { const f = qf(items); return f.length ? `<div class="cl-note">${note}</div>` + catList(f) : ''; };
    more.innerHTML = [
      block('deck', '🪵 데크', floorBlock('deck') + listOr(cat.deck, '카탈로그 데크 자재')),
      block('int', '🧩 내장재', listOr(cat.int, '카탈로그 내장재 (견적 참고)')),
      block('room', '🛏️ 방', floorBlock('room') + listOr(cat.room, '카탈로그 방문·중문 (견적 참고)')),
      block('bath', '🚿 화장실', floorBlock('bath') + listOr(cat.bath, '카탈로그 욕실 타일 (견적 참고)')),
      block('door', '🚪 현관문', listOr(cat.door, '카탈로그 단열방화문 (견적 참고)')),
      block('etc', '🧱 단열·난방', listOr(cat.etc, '카탈로그 단열재·난방 (견적 참고)')),
      block('roofcat', '🏠 지붕재 (카탈로그)', listOr(cat.roof, '카탈로그 지붕재 (견적 참고)')),
    ].join('');
    more.querySelectorAll('.fl-sw .sw').forEach((b) => b.onclick = () => {
      const key = b.closest('.fl-sw').dataset.k;
      store.commit((dd) => { for (const r of roomsOf(key, dd.rooms || [])) r.floorColor = b.dataset.c; });
    });
    // 바로가기 — 내용이 있는 분류만
    const prodRow = (k) => prodOn && [...wrap.querySelectorAll('#fin-product .po-chip')].find((x) => x.dataset.k === k);
    const targets = [
      ['ext', '외장재', prodOn ? wrap.querySelector('#fin-product') : wrap.querySelector('#fin-cat') || wrap.querySelector('#fin-ext')],
      ['roof', '지붕', prodOn ? (prodRow('roof') ? prodRow('roof').closest('.po-row').previousElementSibling : more.querySelector('#fin-sec-roofcat')) : wrap.querySelector('#fin-roof-h')],
      ['deck', '데크', (prodRow('deck') && prodRow('deck').closest('.po-row').previousElementSibling) || more.querySelector('#fin-sec-deck')],
      ['int', '내장재', more.querySelector('#fin-sec-int')],
      ['room', '방', more.querySelector('#fin-sec-room')],
      ['bath', '화장실', more.querySelector('#fin-sec-bath')],
      ['door', '현관문', more.querySelector('#fin-sec-door')],
      ['etc', '단열·난방', more.querySelector('#fin-sec-etc')],
    ].filter((t) => t[2]);
    const bar = wrap.querySelector('#fin-cats');
    bar.innerHTML = targets.map(([k, l]) => `<button type="button" class="fc-chip" data-k="${k}">${l}</button>`).join('');
    bar.querySelectorAll('.fc-chip').forEach((b) => b.onclick = () => {
      const t = targets.find((x) => x[0] === b.dataset.k); if (!t) return;
      bar.querySelectorAll('.fc-chip').forEach((x) => x.classList.toggle('on', x === b));
      const sc = wrap.closest('.left-content') || wrap.parentElement;
      const top = t[2].getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - bar.offsetHeight - 8;
      sc.scrollTo({ top, behavior: 'smooth' });
    });
  }
  renderCards();
  store.subscribe(renderCards);
  _refreshFinish = renderCards;   // 실물 모델 켜짐/꺼짐이 바뀌면 다시 그림
  loadCatalogMaterials().then(() => renderCards());   // 카탈로그 외장재 목록 받으면 다시 그림
}

// ── 🧱 실제 취급 외장재 고르기 (온라인 카탈로그) ─────────────────────
//   opt: { targets?, target?, onTarget?, cur, origLabel, set(pick|null), query? }
let _catTarget = 'wall';
let _catQ = '';
function renderCatalogPicker(el, opt) {
  const all = catalogMaterials();
  if (!all.length) { el.innerHTML = ''; return; }
  const cur = opt.cur;
  const short = (n) => (/\(([^)]+)\)/.exec(n) || [])[1] || n;   // '메탈사이딩(롱스톤)' → '롱스톤'
  // 카드 표시: 'ST-01-001(화이트)' → 품번 ST-01-001 / '화이트 롱스톤', '디렉톤_실크화이트(NW3641K)' → NW3641K / '디렉톤 실크화이트'
  const parts = (it) => {
    const m = /^([^(]*)(?:\(([^)]*)\)?)?/.exec(it.code || '') || [];
    const a = (m[1] || '').trim(), p = (m[2] || '').trim();
    if (/^[A-Z]{2,}\d/.test(p)) return { code: p, color: a.replace(/_/g, ' ') };   // 세라믹: 이름(품번)
    return { code: a || p || short(it.name), color: a ? (p ? `${p} ${short(it.name)}` : short(it.name)) : short(it.name) };
  };
  const codeOf = (it) => parts(it).code;
  const colorOf = (it) => parts(it).color;
  el.innerHTML = `
    <div class="cm-box">
      <div class="cm-head">🧱 실제 외장재 <small>온라인 카탈로그 ${all.length}종</small></div>
      <p class="panel-sub small" style="margin:2px 0 8px">세움이 실제 시공하는 자재 사진을 벽에 그대로 입혀요.</p>
      ${opt.targets && opt.targets.length > 1 ? `<div class="seg cm-tgt">${opt.targets.map((t) => `<button type="button" class="seg-btn ${t.key === opt.target ? 'active' : ''}" data-k="${esc(t.key)}">${esc(t.label)}</button>`).join('')}</div>` : ''}
      <div class="cm-cur">${cur ? `<img src="${esc(cur.image)}" alt=""><span><b>${esc(cur.code || '')}</b><br><small>${esc(cur.name)}${cur.spec ? ' · ' + esc(cur.spec) : ''}</small></span><button type="button" class="cm-reset" title="카탈로그 자재 빼고 원래대로">원래대로</button>`
        : `<span class="muted small">지금: ${esc(opt.origLabel || '기본')}</span>`}</div>
      ${cur ? `<div class="cm-scale"><span>무늬 크기</span><input type="range" min="0.4" max="2.5" step="0.05" value="${+cur.scale || 1}"><b>${Math.round((+cur.scale || 1) * 100)}%</b></div>` : ''}
      <input class="cm-q" type="text" placeholder="🔍 자재 검색 (예: 롱스톤, 우드, 그레이)" value="${esc(_catQ)}">
      <div class="cm-grid"></div>
    </div>`;
  const grid = el.querySelector('.cm-grid');
  const drawGrid = () => {
    const q = (_catQ || opt.query || '').trim();
    const list = all.filter((it) => !q || `${it.name} ${it.code} ${it.spec}`.includes(q));
    grid.innerHTML = list.map((it) => `<button type="button" class="cm-card ${cur && cur.id === it.id ? 'on' : ''}" data-id="${esc(it.id)}" title="${esc(it.name)} ${esc(it.code)} ${esc(it.spec)}">
        <img src="${esc(it.image)}" alt="" loading="lazy" draggable="false">
        ${/세로/.test(it.spec) ? '<i class="cm-v">세로</i>' : ''}
        <span class="cm-c">${esc(codeOf(it))}</span><span class="cm-n">${esc(colorOf(it) || short(it.name))}</span></button>`).join('')
      || '<p class="panel-sub small">검색 결과가 없습니다.</p>';
    grid.querySelectorAll('.cm-card').forEach((b) => { b.onclick = () => {
      const it = all.find((x) => x.id === b.dataset.id); if (!it) return;
      opt.set(catalogPick(it, cur && cur.id === it.id ? cur.scale : 1));
      if (_viewer && !_viewer.active && _dash && _dash.onModeChange) _dash.onModeChange('3d');
    }; });
  };
  drawGrid();
  const qi = el.querySelector('.cm-q');
  qi.oninput = () => { _catQ = qi.value; drawGrid(); };
  el.querySelectorAll('.cm-tgt .seg-btn').forEach((b) => { b.onclick = () => opt.onTarget && opt.onTarget(b.dataset.k); });
  const rs = el.querySelector('.cm-reset'); if (rs) rs.onclick = () => opt.set(null);
  const sl = el.querySelector('.cm-scale input');
  if (sl) {
    const lab = el.querySelector('.cm-scale b');
    sl.oninput = () => { lab.textContent = Math.round(+sl.value * 100) + '%'; };
    sl.onchange = () => opt.set({ ...cur, scale: +sl.value });
  }
}

function openingForm(o) {
  const typeOpts = Object.entries(WINDOW_TYPES)
    .map(([k, t]) => `<option value="${k}" ${k === o.winType ? 'selected' : ''}>${t.label}</option>`).join('');
  const onOutline = !!o.onOutline;
  const free = !!o.free;
  const sideOpts = [['n', '북(상)'], ['s', '남(하)'], ['e', '동(우)'], ['w', '서(좌)']]
    .map(([k, l]) => `<option value="${k}" ${k === o.side ? 'selected' : ''}>${l}</option>`).join('');
  const room = (onOutline || free) ? null : (store.design.rooms || []).find((r) => r.id === o.roomId);
  const where = free ? '자유 배치' : (onOutline ? '외벽' : (room ? esc(room.name) : ''));
  const sideField = free
    ? `<div class="fld"><span>배치 <small style="color:var(--muted)">· 도면에서 드래그로 이동</small></span>
        <div class="btn-row"><button class="mini" id="o-rot" title="90° 회전">⟳ 90° 회전</button></div></div>`
    : onOutline
      ? `<div class="info-row"><span>부착 위치</span><b>외벽(외곽)</b></div>`
      : `<label class="fld"><span>부착 벽면</span><select id="o-side">${sideOpts}</select></label>`;
  const posField = free ? '' : `<label class="fld"><span>벽 위치 (mm)</span><input id="o-pos" type="number" step="100" value="${Math.round(o.pos)}"></label>`;
  return `
    <button class="mini" id="o-back">← 창호 목록</button>
    <p class="ph">창호 속성${where ? ` · ${where}` : ''}</p>
    <label class="fld"><span>종류</span><select id="o-type">${typeOpts}</select></label>
    ${sideField}
    <div class="grid2">
      <label class="fld"><span>폭 W (mm)</span><input id="o-w" type="number" step="100" value="${o.w}"></label>
      <label class="fld"><span>높이 H (mm)</span><input id="o-h" type="number" step="100" value="${o.h}"></label>
    </div>
    <div class="grid2">
      <label class="fld"><span>하단 높이 (mm)</span><input id="o-sill" type="number" step="50" value="${o.sill}"></label>
      ${posField}
    </div>
    <label class="fld"><span>창틀 색상</span><input id="o-color" type="color" value="${o.color || '#4a5560'}"></label>
    <div class="fld"><span>여는 방향 (문)</span>
      <div class="btn-row">
        <button class="mini${o.flipH ? ' active' : ''}" id="o-fliph" title="경첩(문 다는 쪽)을 좌우로 바꿈">↔ 경첩 좌우</button>
        <button class="mini${o.flipV ? ' active' : ''}" id="o-flipv" title="문이 열리는 쪽을 안/밖으로 바꿈">↕ 안/밖</button>
      </div>
    </div>
    <div class="btn-row">
      <button class="mini" id="o-dup">복제</button>
      <button class="mini danger" id="o-del">삭제</button>
    </div>
    ${layerControlsHTML()}
    <p class="hint">창·문은 도면에서 벽을 따라 드래그해 위치를 옮기고, 위 버튼으로 여는 방향을 바꿀 수 있습니다.</p>`;
}

function bindOpeningForm(o) {
  const upd = (m) => store.commit(() => m());
  document.getElementById('o-back').onclick = () => store.select(null, null, null);
  document.getElementById('o-type').onchange = (e) => upd(() => {
    o.winType = e.target.value;
    const t = WINDOW_TYPES[e.target.value];
    o.w = t.w; o.h = t.h; o.sill = t.sill;
  });
  const sideEl = document.getElementById('o-side');
  if (sideEl) sideEl.onchange = (e) => upd(() => o.side = e.target.value);
  const rotEl = document.getElementById('o-rot');
  if (rotEl) rotEl.onclick = () => upd(() => o.angle = ((o.angle || 0) + Math.PI / 2) % (Math.PI * 2));
  document.getElementById('o-w').onchange = (e) => upd(() => o.w = Math.max(300, +e.target.value || 300));
  document.getElementById('o-h').onchange = (e) => upd(() => o.h = Math.max(300, +e.target.value || 300));
  document.getElementById('o-sill').onchange = (e) => upd(() => o.sill = Math.max(0, +e.target.value || 0));
  const posEl = document.getElementById('o-pos');
  if (posEl) posEl.onchange = (e) => upd(() => o.pos = +e.target.value || 0);
  document.getElementById('o-color').oninput = (e) => upd(() => o.color = e.target.value);
  document.getElementById('o-fliph').onclick = () => upd(() => o.flipH = !o.flipH);
  document.getElementById('o-flipv').onclick = () => upd(() => o.flipV = !o.flipV);
  document.getElementById('o-dup').onclick = () => store.commit((d) => {
    const copy = o.free
      ? { ...o, id: 'o' + Date.now().toString(36), x: (o.x || 0) + 400, y: (o.y || 0) + 400 }
      : { ...o, id: 'o' + Date.now().toString(36), pos: (o.pos || 0) + 1200 };
    d.openings.push(copy); store.selectedOpening = copy.id;
  });
  document.getElementById('o-del').onclick = () => store.commit((d) => {
    d.openings = d.openings.filter((x) => x.id !== o.id); store.selectedOpening = null;
  });
  bindLayerControls('op', o.id);
}

// 방·외벽에 레이어용 z 값을 채워 넣음(없는 것만). 기본: 벽체는 방들 아래.
function ensureLayerZ(d) {
  const zs = [];
  if (d.underlay && typeof d.underlay.z === 'number') zs.push(d.underlay.z);
  if (d.outline && typeof d.outline.z === 'number') zs.push(d.outline.z);
  d.rooms.forEach((r) => { if (typeof r.z === 'number') zs.push(r.z); });
  let next = (zs.length ? Math.max(...zs) : 0) + 1;
  if (d.underlay && typeof d.underlay.z !== 'number') d.underlay.z = -2;  // 밑그림(도면) 기본 맨 아래
  if (d.outline && typeof d.outline.z !== 'number') d.outline.z = -1;      // 벽체 기본 아래(방들 밑)
  d.rooms.forEach((r) => { if (typeof r.z !== 'number') r.z = next++; });
}

// 레이어 순서(겹칠 때 위/아래). up=앞으로(위), down=뒤로(아래), top/bottom=맨앞/맨뒤
// 방·창호·가구는 방↔벽체까지 한 스택으로 다룬다:
//   - 방(room): 방들 + 외벽(벽체) 을 통합 z 스택으로 한 칸씩 이동 (방을 벽체 위/아래로)
//   - 가구(furn)·창호(op): 각자 배열 순서로 이동 (항상 방/벽 위에 그려짐)
function layerReorder(kind, id, move) {
  store.commit((d) => {
    if (kind === 'furn' || kind === 'op') {
      const arr = kind === 'furn' ? d.furniture : d.openings;
      if (!Array.isArray(arr)) return;
      const i = arr.findIndex((x) => x.id === id);
      if (i < 0) return;
      if (move === 'top') { arr.push(arr.splice(i, 1)[0]); }
      else if (move === 'bottom') { arr.unshift(arr.splice(i, 1)[0]); }
      else { const j = move === 'up' ? i + 1 : i - 1; if (j >= 0 && j < arr.length) { const t = arr[i]; arr[i] = arr[j]; arr[j] = t; } }
      return;
    }
    // kind === 'room'/'wall'/'underlay': 밑그림 + 외벽 + 방 통합 z 스택
    ensureLayerZ(d);
    const items = d.rooms.map((r) => ({ kind: 'room', ref: r, get z() { return r.z; }, set z(v) { r.z = v; } }));
    if (d.outline) items.push({ kind: 'wall', get z() { return d.outline.z; }, set z(v) { d.outline.z = v; } });
    if (d.underlay) items.push({ kind: 'underlay', get z() { return d.underlay.z; }, set z(v) { d.underlay.z = v; } });
    items.sort((a, b) => a.z - b.z);
    const idx = (kind === 'wall' || kind === 'underlay')
      ? items.findIndex((it) => it.kind === kind)
      : items.findIndex((it) => it.kind === 'room' && it.ref.id === id);
    if (idx < 0) return;
    if (move === 'top') { items[idx].z = items[items.length - 1].z + 1; }
    else if (move === 'bottom') { items[idx].z = items[0].z - 1; }
    else {
      const j = move === 'up' ? idx + 1 : idx - 1;
      if (j < 0 || j >= items.length) return;
      const a = items[idx].z, b = items[j].z; items[idx].z = b; items[j].z = a;   // 이웃과 z 교환 = 한 칸 이동
    }
  });
}
function layerControlsHTML() {
  return `
    <p class="ph">레이어 순서 <small>겹칠 때 위/아래</small></p>
    <div class="btn-row layer-row">
      <button class="mini" data-lz="top" title="맨 앞으로">⤒ 맨앞</button>
      <button class="mini" data-lz="up" title="한 칸 앞으로(위)">▲ 앞으로</button>
      <button class="mini" data-lz="down" title="한 칸 뒤로(아래)">▼ 뒤로</button>
      <button class="mini" data-lz="bottom" title="맨 뒤로">⤓ 맨뒤</button>
    </div>`;
}
function bindLayerControls(kind, id) {
  document.querySelectorAll('.layer-row [data-lz]').forEach((b) => {
    b.onclick = () => layerReorder(kind, id, b.dataset.lz);
  });
}

// 바닥·벽 투명도 슬라이더 (방·벽 공통) — 밑그림 위 작업용. 패널 재렌더 없이 즉시 반영.
function floorOpacityHTML() {
  const fo = store.design.floorOpacity != null ? store.design.floorOpacity : 1;
  const wo = store.design.wallOpacity2d != null ? store.design.wallOpacity2d : 1;
  return `<label class="fld"><span>바닥 투명도 <small id="fo2-val" style="color:var(--muted)">${Math.round(fo * 100)}%</small></span>
    <input id="fo2-range" type="range" min="0" max="1" step="0.05" value="${fo}"></label>
    <label class="fld"><span>벽 투명도 <small id="wo2-val" style="color:var(--muted)">${Math.round(wo * 100)}%</small></span>
    <input id="wo2-range" type="range" min="0" max="1" step="0.05" value="${wo}"></label>`;
}
function bindFloorOpacity() {
  const wire = (rangeId, valId, key) => {
    const el = document.getElementById(rangeId); if (!el) return;
    el.oninput = (e) => {
      const v = parseFloat(e.target.value);
      const lbl = document.getElementById(valId); if (lbl) lbl.textContent = Math.round(v * 100) + '%';
      store.design[key] = v; if (_editor) _editor.draw();          // 재렌더 없이 캔버스만 갱신(드래그 안 끊김)
    };
    el.onchange = () => { try { store.persist(); } catch (_) { /* noop */ } };
  };
  wire('fo2-range', 'fo2-val', 'floorOpacity');
  wire('wo2-range', 'wo2-val', 'wallOpacity2d');
}

// 벽체(외벽) 선택 시 속성 패널 — 방 패널처럼 크기·위치·면적·투명도·레이어·삭제
function outlineForm() {
  const bb = (_editor && _editor._outlineBboxMm(store.selectedOutline)) || { x: 0, y: 0, w: 0, d: 0 };
  const shape = outlineShapes(store.design.outline)[store.selectedOutline];
  const pts = shape ? shape.pts : [];
  const area = pts.length >= 3 ? Math.abs(polyArea(pts)) / 1e6 : 0;
  return `
    <p class="ph">벽체(외벽) 속성</p>
    <div class="grid2">
      <label class="fld"><span>가로 W (mm)</span><input id="ol-w" type="number" step="100" value="${Math.round(bb.w)}"></label>
      <label class="fld"><span>세로 D (mm)</span><input id="ol-d" type="number" step="100" value="${Math.round(bb.d)}"></label>
    </div>
    <div class="grid2">
      <label class="fld"><span>X 위치</span><input id="ol-x" type="number" step="100" value="${Math.round(bb.x)}"></label>
      <label class="fld"><span>Y 위치</span><input id="ol-y" type="number" step="100" value="${Math.round(bb.y)}"></label>
    </div>
    <div class="info-row"><span>면적</span><b>${area.toFixed(2)} m² (${(area / 3.305).toFixed(1)}평)</b></div>
    <label class="fld"><span>외벽 선 두께 <b id="ol-lw-val">${_editor ? _editor.outlineLineW() : 3}</b> px</span>
      <input id="ol-lw" type="range" min="1" max="30" step="1" value="${_editor ? _editor.outlineLineW() : 3}"></label>
    ${floorOpacityHTML()}
    ${layerControlsHTML()}
    <div class="btn-row">
      <button class="mini danger" id="ol-del">벽체 삭제</button>
    </div>
    <p class="hint">도면에서 벽 선을 드래그해 옮기거나, 모서리·변 핸들·위 값으로 크기를 바꿀 수 있습니다.</p>`;
}
function bindOutlineForm() {
  const idx = store.selectedOutline;
  const box = () => _editor._outlineBboxMm(idx) || { x: 0, y: 0, w: 0, d: 0 };
  const setBox = (patch) => { const b = { ...box(), ...patch }; _editor.setOutlineBox(idx, b.x, b.y, b.w, b.d); };
  const g = (id) => document.getElementById(id);
  if (g('ol-w')) g('ol-w').onchange = (e) => setBox({ w: Math.max(500, +e.target.value || 500) });
  if (g('ol-d')) g('ol-d').onchange = (e) => setBox({ d: Math.max(500, +e.target.value || 500) });
  if (g('ol-x')) g('ol-x').onchange = (e) => setBox({ x: +e.target.value || 0 });
  if (g('ol-y')) g('ol-y').onchange = (e) => setBox({ y: +e.target.value || 0 });
  if (g('ol-lw')) g('ol-lw').oninput = (e) => { const v = _editor.setOutlineLineW(+e.target.value); const lbl = g('ol-lw-val'); if (lbl) lbl.textContent = v; };
  bindFloorOpacity();
  bindLayerControls('wall', null);
  const del = g('ol-del');
  if (del) del.onclick = () => store.commit((d) => {
    if (d.outline && Array.isArray(d.outline.paths)) {
      d.outline.paths.splice(store.selectedOutline, 1);
      if (!d.outline.paths.length) d.outline = null;
    } else { d.outline = null; }
    store.selectedOutline = null;
  });
}

function roomForm(room) {
  // 세움 표준 공간 + 현재 방 타입(구버전 호환)만 선택지로
  const keys = ROOM_PALETTE_TYPES.includes(room.type) ? ROOM_PALETTE_TYPES : [...ROOM_PALETTE_TYPES, room.type];
  const opts = keys.map((k) => `<option value="${k}" ${k === room.type ? 'selected' : ''}>${(ROOM_TYPES[k] || {}).label || k}</option>`).join('');
  const area = (room.w * room.d / 1e6).toFixed(2);
  const typeLabel = (ROOM_TYPES[room.type] || {}).label || '';
  return `
    <p class="ph">공간 속성</p>
    <label class="fld"><span>이름 <small class="muted">(도면에서 글씨 더블클릭으로도 수정)</small></span><input id="r-name" value="${esc(room.name)}" placeholder="예: ${esc(typeLabel)}"></label>
    <label class="ck"><input type="checkbox" id="r-hidearea"${room.hideArea ? ' checked' : ''}> 평수(면적) 숨기기</label>
    <div class="fld"><span>이름 글씨 크기</span>
      <div class="seg" id="r-lblsize">
        ${[['0.8','작게'],['1','기본'],['1.4','크게'],['1.8','더 크게'],['2.4','아주 크게']].map(([s,l]) =>
          `<button class="mini${(room.labelScale || 1) == +s ? ' active' : ''}" data-s="${s}">${l}</button>`).join('')}
      </div>
    </div>
    <label class="fld"><span>종류</span><select id="r-type">${opts}</select></label>
    <div class="grid2">
      <label class="fld"><span>가로 W (mm)</span><input id="r-w" type="number" step="100" value="${room.w}"></label>
      <label class="fld"><span>세로 D (mm)</span><input id="r-d" type="number" step="100" value="${room.d}"></label>
    </div>
    <div class="grid2">
      <label class="fld"><span>X 위치</span><input id="r-x" type="number" step="100" value="${room.x}"></label>
      <label class="fld"><span>Y 위치</span><input id="r-y" type="number" step="100" value="${room.y}"></label>
    </div>
    <div class="info-row"><span>면적</span><b>${area} m² (${(area/3.305).toFixed(1)}평)</b></div>
    <div class="fld"><span>벽 (눌러서 트기 ↔ 막기)</span>
      <div class="wall-toggle" id="r-walls">
        ${[['n','북'],['s','남'],['w','서'],['e','동']].map(([s,l]) =>
          `<button class="wt${(room.open||[]).includes(s) ? ' off' : ''}" data-s="${s}">${l}</button>`).join('')}
      </div>
    </div>
    <p class="hint small">거실·주방처럼 트인 공간은 맞닿은 두 방의 해당 면을 모두 '트기'로 (3D에서 벽 사라짐)</p>
    ${(room.type === 'deck' || room.type === 'porch') ? `
    <div class="fld"><span>널판 방향 (데크·포치)</span>
      <div class="seg" id="r-deckdir">
        <button class="mini${(room.deckDir || 'h') === 'h' ? ' active' : ''}" data-dir="h">▬ 가로</button>
        <button class="mini${room.deckDir === 'v' ? ' active' : ''}" data-dir="v">▮ 세로</button>
      </div>
    </div>` : ''}
    <div class="fld"><span>회전 (선택한 공간만 90°)</span>
      <div class="btn-row">
        <button class="mini" id="r-rotl" title="반시계 90°">⟲ 90°</button>
        <button class="mini" id="r-rotr" title="시계 90°">⟳ 90°</button>
      </div>
    </div>
    ${floorOpacityHTML()}
    ${layerControlsHTML()}
    <div class="btn-row">
      <button class="mini" id="r-dup">복제</button>
      <button class="mini danger" id="r-del">삭제</button>
    </div>
    <p class="hint">도면에서 모서리·변의 핸들을 끌어 넓히거나 좁힐 수 있습니다. 회전은 가로·세로를 맞바꿔 방향을 돌립니다(창·문·내부 가구 함께 회전).</p>`;
}

function bindRoomForm(room) {
  const upd = (key, val) => store.commit(() => { room[key] = val; });
  // 방 치수·위치가 바뀌면 외곽선(3D 지붕·외벽)도 몸통에 맞춰 다시 계산
  const updGeom = (key, val) => store.commit((d) => { room[key] = val; if (d.outline) syncOutlineToRooms(d); });
  document.getElementById('r-name').onchange = (e) => upd('name', e.target.value);
  const ha = document.getElementById('r-hidearea');
  if (ha) ha.onchange = (e) => upd('hideArea', e.target.checked);
  document.querySelectorAll('#r-lblsize button').forEach((b) => b.onclick = () => upd('labelScale', +b.dataset.s));
  document.getElementById('r-type').onchange = (e) => upd('type', e.target.value);
  for (const k of ['w', 'd', 'x', 'y']) {
    document.getElementById('r-' + k).onchange = (e) => updGeom(k, Math.max(0, +e.target.value || 0));
  }
  document.querySelectorAll('#r-walls .wt').forEach((btn) => btn.onclick = () => store.commit(() => {
    const s = btn.dataset.s;
    const open = Array.isArray(room.open) ? room.open : (room.open = []);
    const i = open.indexOf(s);
    if (i >= 0) open.splice(i, 1); else open.push(s); // 막기 ↔ 트기 토글
  }));
  document.getElementById('r-dup').onclick = () => store.commit((d) => {
    const copy = { ...room, id: 'r' + Date.now().toString(36), x: room.x + 400, y: room.y + 400 };
    if (Array.isArray(room.open)) copy.open = room.open.slice();
    d.rooms.push(copy); store.selectedRoom = copy.id;
    if (d.outline) syncOutlineToRooms(d);
  });
  document.getElementById('r-del').onclick = () => store.commit((d) => {
    d.rooms = d.rooms.filter((r) => r.id !== room.id); store.selectedRoom = null;
    if (d.outline) syncOutlineToRooms(d);
  });
  document.getElementById('r-rotl').onclick = () => rotateSelectedRooms(-1);
  document.getElementById('r-rotr').onclick = () => rotateSelectedRooms(+1);
  document.querySelectorAll('#r-deckdir button').forEach((b) => b.onclick = () => upd('deckDir', b.dataset.dir));
  bindFloorOpacity();
  bindLayerControls('room', room.id);
}

// 선택한 방 회전 — 여러 방(Shift 다중 선택)이면 그룹 중심 기준으로 함께 90° 회전.
//   dir=+1 시계, -1 반시계. 회전 로직은 roomops.js(2D·3D 공용)에 있다.
function rotateSelectedRooms(dir) {
  const grp = (_editor && _editor.selRooms && _editor.selRooms.size > 1)
    ? [..._editor.selRooms]
    : (store.selectedRoom ? [store.selectedRoom] : []);
  if (!grp.length) return;
  const primary = store.selectedRoom;
  store.commit((d) => rotateRoomsInDesign(d, grp, dir));
  if (grp.includes(primary)) { store.selectedRoom = primary; store.emit(); }   // 기준 방 선택 유지
}

// 제품 색상 빠른 선택 — 화이트·그레이·블랙 / 원목(밝은→진한) / 패브릭(베이지·그린·블루·핑크)
const FURN_PALETTE = [
  '#ffffff', '#f1efe9', '#d6d0c6', '#9aa0a8', '#5b6167', '#2b2e33',
  '#e2cfae', '#c9a878', '#a98e6b', '#7c5a3a', '#4e3a28',
  '#cdbfae', '#b9b2a6', '#8f9a7a', '#6a8aa0', '#2f4a66', '#d9b8b8',
];

function furnForm(f) {
  const c = catalogOf(f.catalogId) || {};
  return `
    <p class="ph">가구 속성</p>
    <div class="info-row"><span>이름</span><b>${esc(c.name || '')}</b></div>
    <div class="grid2">
      <label class="fld"><span>가로 W (mm)</span><input id="f-w" type="number" step="50" value="${Math.round(f.w || c.w)}"></label>
      <label class="fld"><span>세로 D (mm)</span><input id="f-d" type="number" step="50" value="${Math.round(f.d || c.d)}"></label>
    </div>
    <div class="grid2">
      <label class="fld"><span>높이 H (mm)</span><input id="f-h" type="number" step="50" value="${Math.round(f.h || c.h || 0)}"></label>
      <label class="fld"><span>색상</span><input id="f-color" type="color" value="${f.color || c.color || '#cccccc'}"></label>
    </div>
    ${c.elev != null ? `<label class="fld" title="바닥에서 제품 아래쪽까지 높이 — 상부장 보통 1,450"><span>설치 높이 (mm)</span><input id="f-elev" type="number" step="50" value="${f.elev != null ? f.elev : c.elev}"></label>` : ''}
    ${c.kind === 'decksteps' ? `<div class="fld"><span>계단 단수</span>
      <div class="seg" id="f-steps">${[2, 3, 4, 5].map((n) => `<button class="mini${(f.steps || 0) === n ? ' active' : ''}" data-n="${n}">${n}단</button>`).join('')}
        <button class="mini${!f.steps ? ' active' : ''}" data-n="0" title="기초 높이에 맞춰 자동">자동</button></div></div>` : ''}
    <div class="swatches f-sw" id="f-sw">${FURN_PALETTE.map((col) => `<button class="sw ${col === (f.color || c.color) ? 'on' : ''}" style="background:${col}" data-c="${col}" title="${col}"></button>`).join('')}</div>
    <div class="btn-row" style="margin-top:4px">
      <button class="mini" id="f-size-reset" title="카탈로그 기본 크기로">기본 크기</button>
      <button class="mini" id="f-color-reset" title="제품 기본 색으로">기본 색</button>
    </div>
    <label class="fld"><span>회전 (°)</span><input id="f-rot" type="number" step="15" value="${f.rotation || 0}"></label>
    <div class="grid2">
      <label class="fld"><span>X 위치</span><input id="f-x" type="number" step="50" value="${f.x}"></label>
      <label class="fld"><span>Y 위치</span><input id="f-y" type="number" step="50" value="${f.y}"></label>
    </div>
    ${c.kind === 'tarp' ? `<label class="ck"><input type="checkbox" id="f-nopoles"${f.noPoles ? ' checked' : ''}> 지지 봉 없이 (건물 사이에 매달기)</label>` : ''}
    <label class="ck"><input type="checkbox" id="f-cross"${f.cross ? ' checked' : ''}> ✕ 표시 (박스+대각선 — 냉장고·세탁기 등)</label>
    <label class="ck"><input type="checkbox" id="f-showname"${f.showName ? ' checked' : ''}> 이름 표시</label>
    <div class="btn-row">
      <button class="mini" id="f-rotl">⟲ 90°</button>
      <button class="mini" id="f-rotr">⟳ 90°</button>
      <button class="mini" id="f-dup">복제</button>
      <button class="mini danger" id="f-del">삭제</button>
    </div>
    ${layerControlsHTML()}`;
}

function bindFurnForm(f) {
  const upd = (m) => store.commit(() => m());
  document.getElementById('f-w').onchange = (e) => upd(() => f.w = Math.max(100, +e.target.value || 100));
  document.getElementById('f-d').onchange = (e) => upd(() => f.d = Math.max(100, +e.target.value || 100));
  document.getElementById('f-h').onchange = (e) => upd(() => f.h = Math.max(20, +e.target.value || 20));
  document.getElementById('f-color').oninput = (e) => upd(() => f.color = e.target.value);
  document.querySelectorAll('#f-sw .sw').forEach((b) => b.onclick = () => upd(() => f.color = b.dataset.c));
  const elevEl = document.getElementById('f-elev');
  if (elevEl) elevEl.onchange = (e) => upd(() => f.elev = Math.max(0, +e.target.value || 0));
  document.querySelectorAll('#f-steps button').forEach((b) => b.onclick = () => upd(() => { const n = +b.dataset.n; if (n) f.steps = n; else delete f.steps; }));
  { const np = document.getElementById('f-nopoles'); if (np) np.onchange = (e) => upd(() => { if (e.target.checked) f.noPoles = true; else delete f.noPoles; }); }
  document.getElementById('f-size-reset').onclick = () => upd(() => { delete f.w; delete f.d; delete f.h; delete f.elev; });
  document.getElementById('f-color-reset').onclick = () => upd(() => { delete f.color; });
  document.getElementById('f-rot').onchange = (e) => upd(() => f.rotation = ((+e.target.value % 360) + 360) % 360);
  document.getElementById('f-cross').onchange = (e) => upd(() => f.cross = e.target.checked);
  document.getElementById('f-showname').onchange = (e) => upd(() => f.showName = e.target.checked);
  document.getElementById('f-x').onchange = (e) => upd(() => f.x = +e.target.value || 0);
  document.getElementById('f-y').onchange = (e) => upd(() => f.y = +e.target.value || 0);
  document.getElementById('f-rotl').onclick = () => upd(() => f.rotation = (((f.rotation || 0) - 90) % 360 + 360) % 360);
  document.getElementById('f-rotr').onclick = () => upd(() => f.rotation = (((f.rotation || 0) + 90) % 360 + 360) % 360);
  document.getElementById('f-dup').onclick = () => store.commit((d) => {
    const copy = { ...f, id: 'f' + Date.now().toString(36), x: f.x + 400, y: f.y + 400 };
    d.furniture.push(copy); store.selectedFurniture = copy.id;
  });
  document.getElementById('f-del').onclick = () => store.commit((d) => {
    d.furniture = d.furniture.filter((x) => x.id !== f.id); store.selectedFurniture = null;
  });
  bindLayerControls('furn', f.id);
}

// ---------------------------------------------------------------------------
// 상단 툴바
// ---------------------------------------------------------------------------
function buildToolbar({ editor, viewer, onModeChange }) {
  const $ = (id) => document.getElementById(id);

  $('tb-2d').onclick = () => onModeChange('2d');
  // 3D 전환 시: 방만 있고 외곽벽이 없으면 물어보지 않고 자동으로 외곽벽 생성 후 바로 전환
  $('tb-3d').onclick = () => {
    const d = store.design;
    if ((d.rooms || []).length && !d.outline) {
      if (editor.autoOutline()) flash('외곽벽을 자동으로 만들었습니다');
    }
    onModeChange('3d');
  };
  if ($('tb-autooutline')) $('tb-autooutline').onclick = () => {
    if (editor.autoOutline()) flash('🏠 방들을 감싸는 외곽벽을 만들었습니다');
    else flash('먼저 방을 그려주세요');
  };

  // 하단 줌 버튼 — 활성 화면(2D/3D)에 맞춰 동작
  const zoom = (f) => { if (viewer.active) viewer.zoom(f); else editor.zoomBy(f); };
  $('zoom-in').onclick = () => zoom(1.15);
  $('zoom-out').onclick = () => zoom(1 / 1.15);
  $('zoom-fit').onclick = () => { editor.fit(); viewer._needCam = true; viewer.dirty = true; if (viewer.active) viewer.resetCamera(); };

  // 치수 표시 토글 (고객용 기본 OFF ↔ 시공용 ON)
  const dimBtn = $('tb-dims');
  if (dimBtn) dimBtn.onclick = () => { const on = !editor.showDims; editor.setShowDims(on); dimBtn.classList.toggle('on', on); };

  // 평수·면적 표시 토글 (기본 ON)
  const areaBtn = $('tb-area');
  if (areaBtn) { areaBtn.classList.toggle('on', editor.showArea); areaBtn.onclick = () => { const on = !editor.showArea; editor.setShowArea(on); areaBtn.classList.toggle('on', on); }; }

  // 공간 이름 표시 토글 (기본 ON) — 이름을 넣은 방만 표시됨
  const nameBtn = $('tb-names');
  if (nameBtn) { nameBtn.classList.toggle('on', editor.showRoomNames); nameBtn.onclick = () => { const on = !editor.showRoomNames; editor.setShowRoomNames(on); nameBtn.classList.toggle('on', on); }; }

  // 격자 스냅 토글 (기본 ON) — 끄면 방·가구를 10mm 단위로 미세 이동
  const snapBtn = $('tb-snap');
  if (snapBtn) {
    snapBtn.classList.toggle('on', editor.snapMode);
    snapBtn.onclick = () => {
      const on = !editor.snapMode; editor.setSnapMode(on);
      snapBtn.classList.toggle('on', on);
      const wt = $('wt-snap'); if (wt) wt.checked = on;               // 벽 도구 체크박스와 동기화
      flash(on ? '격자 스냅 켜짐 (100mm 단위)' : '미세 이동 — 10mm 단위로 움직입니다');
    };
  }

  // 위치 고정 토글 — 현재 화면(확대·위치)을 저장, 새로고침·불러오기 때 항상 이 화면으로 열림
  const lockBtn = $('tb-lockview');
  const syncLock = () => { if (lockBtn) lockBtn.classList.toggle('on', editor.isViewLocked()); };
  if (lockBtn) {
    lockBtn.onclick = () => {
      if (editor.isViewLocked()) { editor.unlockView(); flash('위치 고정 해제 — 열 때 화면을 자동으로 맞춥니다'); }
      else { editor.lockView(); flash('📌 현재 화면으로 위치 고정 — 새로고침·불러오기 때 이 화면으로 열립니다'); }
      syncLock();
    };
    store.subscribe(syncLock);   // 다른 도면 불러오면 그 도면의 고정 상태 반영
    syncLock();
  }

  const homeBtn = $('tb-home');
  if (homeBtn) homeBtn.onclick = () => showDashboard();

  $('tb-fit').onclick = () => { editor.fit(); viewer._needCam = true; viewer.dirty = true; };
  $('tb-undo').onclick = () => store.undo();
  $('tb-redo').onclick = () => store.redo();
  // 되돌릴/다시할 게 없으면 버튼 흐리게(비활성) — 직관적 피드백
  const refreshUndo = () => {
    $('tb-undo').disabled = !store.canUndo();
    $('tb-redo').disabled = !store.canRedo();
  };
  store.subscribe(refreshUndo);
  // 층 탭(1층 | 2층) — 여러 층 도면일 때 2D 위에 바로 전환 버튼 (2층 구조 제품 브리핑용)
  const floorTabs = $('floor-tabs');
  const syncFloorTabs = () => {
    if (!floorTabs) return;
    const fl = store.floorList(), cur = store.activeFloorIndex();
    floorTabs.classList.toggle('hidden', fl.length < 2);
    if (fl.length < 2) return;
    const key = fl.map((f) => f.name).join('|') + '#' + cur;
    if (floorTabs.dataset.key === key) return;
    floorTabs.dataset.key = key;
    floorTabs.innerHTML = fl.map((f, i) => `<button type="button" role="tab" class="ft-btn ${i === cur ? 'on' : ''}" data-i="${i}">${esc(f.name)}</button>`).join('');
    floorTabs.querySelectorAll('.ft-btn').forEach((b) => b.onclick = () => {
      const i = +b.dataset.i; if (i === store.activeFloorIndex()) return;
      store.switchFloor(i); editor.applyInitialView(); viewer.dirty = true;
    });
  };
  store.subscribe(syncFloorTabs); syncFloorTabs();
  store.subscribe(syncVariantBar);
  store.subscribe(syncVideoBtn);
  store.subscribe(syncPanoBtn);
  store.subscribe(syncSiteBar); syncSiteBar();   // 3D 위 부지 바
  loadPanos().then(syncPanoBtn);   // 카탈로그 360 사진 목록 — 받으면 📷 버튼 표시
  loadVideos();   // 모델 영상 목록(설정 행) — 다 받으면 🎬 버튼 표시
  refreshUndo();

  $('tb-new').onclick = () => { if (confirm('빈 새 도면을 시작할까요? 저장하지 않은 변경은 사라집니다.')) { store.newDesign(); editor.fit(); viewer._needCam = true; viewer.dirty = true; } };

  // 저장 공통 — asNew=true 면 항상 새 도면으로 따로 저장(기존 유지), 아니면 덮어쓰기(신규면 새로)
  const doSave = async (asNew) => {
    if (cloud.configured() && cloud.user) {
      try {
        try { store.design.thumb = editor.toImage(360, 240, 'image/jpeg', 0.6); } catch (e) { /* noop */ }
        if (asNew || !store.cloudId) {
          // 새 도면으로 따로 저장 (또는 아직 클라우드에 없는 도면의 첫 저장)
          const base = store.design.name || '무제 도면';
          const suggested = (asNew && store.cloudId) ? base + ' 사본' : base;
          const name = prompt(asNew ? '새 도면으로 저장할 이름 (기존 도면은 그대로 유지)' : '클라우드에 저장할 도면 이름', suggested);
          if (!name) return;
          store.design.name = name;
          const saved = await cloud.saveDesign({ name, data: store.design, isShared: false, isTemplate: false });
          store.cloudId = saved.id; store.design.name = saved.name;
          flash(asNew ? '☁ 새 도면으로 따로 저장됨 — 기존 도면은 그대로예요' : '☁ 클라우드에 저장됨 — "불러오기"에서 다시 열 수 있어요');
        } else {
          // 기존 도면 덮어쓰기(업데이트)
          const saved = await cloud.quickSave({ id: store.cloudId, name: store.design.name || '무제 도면', data: store.design });
          store.cloudId = saved.id; store.design.name = saved.name;
          flash('☁ 저장됨 (덮어쓰기)');
        }
      } catch (e) {
        alert('클라우드 저장 실패: ' + (e.message || e) + '\n(이 기기에도 백업 저장합니다)');
        store.saveAs(store.design.name || '무제 도면');
      }
    } else if (cloud.configured()) {
      flash('클라우드에 저장하려면 먼저 로그인하세요');
      openCloudDialog();
    } else {
      const name = prompt('저장할 도면 이름', asNew ? (store.design.name || '무제') + ' 사본' : store.design.name);
      if (name) { store.saveAs(name); flash(`'${name}' 저장됨 (이 기기)`); }
    }
  };
  // 저장 = 덮어쓰기(기존 도면 업데이트) / 새로 저장 = 새 도면으로 따로 저장
  $('tb-save').onclick = () => doSave(false);
  if ($('tb-saveas')) $('tb-saveas').onclick = () => doSave(true);

  // 불러오기: 로그인돼 있으면 클라우드 목록, 아니면 이 기기(로컬) 목록
  $('tb-open').onclick = () => {
    if (cloud.configured()) openCloudDialog();   // 내 도면 목록에서 골라 불러오기 (미로그인 시 로그인 화면)
    else openLoadDialog();
  };
  $('tb-templates').onclick = () => openTemplateDialog();
  $('tb-underlay').onclick = () => openUnderlayDialog(editor);
  if ($('tb-site')) $('tb-site').onclick = () => openSiteDialog();

  // 원터치 방/다락 추가 (상담 중 빠른 편집) — 추가 후 2D에서 위치·크기 조정
  const quickAdd = (type, label) => {
    const r = editor.addRoom(type);
    if (viewer.active) { onModeChange('2d'); setTimeout(() => editor.fit(), 0); }  // 3D 중이면 2D로 와서 바로 조정
    flash(`${label} 추가됨 — 크기·위치를 조정하세요`);
    return r;
  };
  if ($('tb-addroom')) $('tb-addroom').onclick = () => quickAdd('room', '방');
  if ($('tb-addattic')) $('tb-addattic').onclick = () => quickAdd('attic', '다락');
  if ($('tb-finish')) $('tb-finish').onclick = () => showSection('finish');

  // 전자계약서에서 열렸을 때(?ret=contract): "계약서로 보내기" 활성 → 도면 이미지를 계약서 창으로 전송
  const cparams = new URLSearchParams(window.location.search);
  const retMode = (cparams.get('ret') || cparams.get('return') || '').toLowerCase();
  if (retMode === 'contract') {
    const cid = cparams.get('cid') || cparams.get('token') || '';
    const targetOrigin = cparams.get('origin') || '*';   // 보안상 계약서 도메인 지정 권장
    const sendBtn = $('tb-tocontract');
    if (sendBtn) {
      sendBtn.classList.remove('hidden');
      sendBtn.classList.add('tb-primary');
      sendBtn.onclick = () => {
        let planImage = '', view3d = '';
        try { planImage = editor.toImage(1600, 1100, 'image/jpeg', 0.85); } catch (e) { /* noop */ }
        try { view3d = viewer.toImage(); } catch (e) { /* noop */ }
        const msg = { type: 'SEUM_DESIGN', cid, name: store.design.name || '무제 도면', note: store.design.note || '', planImage, view3d, ts: Date.now() };
        let sent = false;
        try { if (window.opener && !window.opener.closed) { window.opener.postMessage(msg, targetOrigin); sent = true; } } catch (e) { /* noop */ }
        try { if (!sent && window.parent && window.parent !== window) { window.parent.postMessage(msg, targetOrigin); sent = true; } } catch (e) { /* noop */ }
        flash(sent ? '📄 계약서로 전송했습니다 — 도면·메모가 계약서 창으로 전달됐어요 (협의도면 첨부 확인)'
                   : '계약서 창을 찾지 못했습니다. 계약서의 "3D도면 만들기" 버튼으로 열어야 전송됩니다.');
      };
    }
  }
  $('tb-cloud').onclick = () => openCloudDialog();

  // 모노톤(흑백) 도면 토글 — 종이 카달로그 인쇄용. 화면·내보내기·인쇄에 모두 반영
  const monoBtn = $('tb-mono');
  if (monoBtn) monoBtn.onclick = () => {
    const on = editor.setMonoMode(!editor.monoMode);
    monoBtn.classList.toggle('active', on);
    flash(on ? '모노톤(흑백) 도면 — 카달로그 인쇄용으로 표시합니다' : '색상 도면으로 되돌렸습니다');
  };

  $('tb-export').onclick = () => openExportDialog(editor);

  $('tb-import').onclick = () => {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.json';
    inp.onchange = () => {
      const file = inp.files[0]; if (!file) return;
      const rd = new FileReader();
      rd.onload = () => { try { store.importJSON(rd.result); flash('불러오기 완료'); } catch (e) { alert('불러오기 실패: ' + e.message); } };
      rd.readAsText(file);
    };
    inp.click();
  };

  $('tb-shot').onclick = () => {
    const a = document.createElement('a');
    a.href = viewer.active ? viewer.toImage() : editor.toImage();
    a.download = (store.design.name || 'seum') + (viewer.active ? '-3D' : '-도면') + '.png';
    a.click();
  };

  $('tb-print').onclick = () => printDesign(editor, viewer);

  $('tb-roof').onclick = (e) => {
    viewer.controls.maxPolarAngle = viewer.controls.maxPolarAngle > 1.4 ? Math.PI / 2.05 : Math.PI;
    e.currentTarget.classList.toggle('on');
  };

  // 외장재 / 지붕 표시 토글 (3D) — 패널 체크박스와 동기화
  $('view-ext').onclick = () => applyOuter('showExterior', !viewer.showExterior);
  $('view-roof').onclick = () => applyOuter('showRoof', !viewer.showRoof);
  buildSunPanel(viewer);
  // 실물 모델(블렌더 GLB) ↔ 자동 생성 모델 — 도면에 실물 모델이 있을 때만 버튼 표시
  const m3dBtn = $('view-model3d');
  if (m3dBtn) {
    let m3dPrev = null;
    // 실물 모델 제품은 실물만 — 전환 버튼 대신 '불러오는 중/자동 모델로 표시 중' 상태만 알려줌
    viewer.onModel3dState = (s) => {
      const loading = s.loading && !s.using;
      m3dBtn.classList.toggle('hidden', !(loading || s.mismatch || s.failed));
      m3dBtn.disabled = true;
      m3dBtn.textContent = s.mismatch ? `🏠 ${s.reason} 변경 → 자동 모델로 표시 중`
        : s.failed ? '🏠 실물 모델을 불러오지 못했어요' : '🏠 실물 모델 불러오는 중…';
      m3dBtn.title = s.mismatch ? `${s.reason} 변경 → 실물 모델과 형태가 달라 도면으로 자동 생성한 모델을 보여주는 중이에요. 되돌리면(Ctrl+Z) 실물 모델이 다시 보여요` : '';
      // 편집 때문에 실물 → 자동 모델로 바뀌는 순간 한 번 알려줌
      if (m3dPrev && m3dPrev.using && s.mismatch && !m3dPrev.mismatch) {
        flash(`자동 생성 모델로 보여드려요 (${s.reason} 변경) — 실물 모델은 원래 형태일 때만 표시돼요. 되돌리기: Ctrl+Z`);
      }
      if (_refreshFinish && (!m3dPrev || m3dPrev.using !== s.using)) _refreshFinish();
      syncVariantBar();
      // 🏢 2층 걷어내기 — 2층 부품이 있는 실물 모델(2층 구조)일 때만
      const upBtn = $('view-upper');
      if (upBtn) {
        upBtn.classList.toggle('hidden', !s.hasUpper);
        if (!s.hasUpper && viewer.hideUpper) viewer.setHideUpper(false);
        upBtn.classList.toggle('on', !!viewer.hideUpper);
        upBtn.textContent = viewer.hideUpper ? '🏢 2층 다시 올리기' : '🏢 2층 걷어내기';
      }
      m3dPrev = s;
    };
  }

  const upperBtn = $('view-upper');
  if (upperBtn) upperBtn.onclick = () => {
    viewer.setHideUpper(!viewer.hideUpper);
    upperBtn.classList.toggle('on', viewer.hideUpper);
    upperBtn.textContent = viewer.hideUpper ? '🏢 2층 다시 올리기' : '🏢 2층 걷어내기';
    flash(viewer.hideUpper ? '2층을 들어냈어요 — 1층 안과 계단 동선을 보여줄 수 있어요' : '2층을 다시 올렸어요');
  };

  // 3D 고화질(구석 음영) 토글 — 느린 PC에서 자동으로 꺼지면 버튼도 따라 꺼짐
  // 3D 화면에 라이브러리(제품·창호·방) 끌어다 놓기 → 2D 편집기와 같은 배치 로직
  viewer.onDropAt = (raw, mx, my) => editor.dropAt(raw, mx, my);

  const hqBtn = $('view-hq');
  if (hqBtn && viewer.setQuality) {
    hqBtn.classList.toggle('on', !!viewer.hq);
    viewer.onQualityChange = (on) => { hqBtn.classList.toggle('on', on); if (!on) flash('PC 성능에 맞춰 3D 고화질을 껐어요 (✨ 고화질 버튼으로 다시 켤 수 있어요)'); };
    hqBtn.onclick = () => { viewer.setQuality(!viewer.hq); hqBtn.classList.toggle('on', viewer.hq); };
  } else if (hqBtn) hqBtn.classList.add('hidden');

  // 📸 사진급 렌더 — 지금 3D 구도 그대로 패스 트레이싱 렌더 창 열기
  const photoBtn = $('view-photo');
  if (photoBtn && viewer.createPhotoRender) {
    photoBtn.onclick = () => openPhotoRender(viewer, () => (store.design.name || '').trim());
  } else if (photoBtn) photoBtn.classList.add('hidden');

  // 3D 카메라 프리셋
  const underBtn = $('view-under');
  const setView = (t) => { viewer.view(t); if (underBtn) underBtn.classList.toggle('on', t === 'under'); };
  $('view-iso').onclick = () => setView('iso');
  $('view-top').onclick = () => setView('top');
  $('view-front').onclick = () => setView('front');
  if ($('view-inside')) $('view-inside').onclick = () => { if (!viewer.active) onModeChange('3d'); setView('interior'); };
  // 🏘️ 주택 비교 — 실물 모델이 있는 제품 중 하나를 옆에 세움 (다시 누르면 끄기)
  const cmpBtn = $('view-compare'), cmpMenu = $('cmp-menu');
  if (cmpBtn && cmpMenu) {
    const closeMenu = () => cmpMenu.classList.add('hidden');
    cmpBtn.onclick = (e) => {
      e.stopPropagation();
      if (viewer.compare) { viewer.setCompare(null); cmpBtn.classList.remove('on'); cmpBtn.textContent = '🏘️ 비교'; closeMenu(); return; }
      if (!cmpMenu.classList.contains('hidden')) return closeMenu();
      cmpMenu.innerHTML = '<div class="cmp-h">옆에 세워 비교할 제품</div>';
      for (const t of listTemplates().filter((x) => x.real)) {
        const b = document.createElement('button');
        b.type = 'button';
        b.innerHTML = `${t.title}${t.showroom ? `<small>${t.showroom} 전시</small>` : ''}`;
        b.onclick = () => {
          const d2 = instantiateTemplate(t.id);
          if (!d2) return;
          viewer.setCompare(d2, t.title);
          cmpBtn.classList.add('on'); cmpBtn.textContent = '🏘️ 비교 끄기';
          closeMenu();
          flash(`'${t.title}'을(를) 동쪽 옆에 세웠어요 — 시간·계절·방향을 바꾸면 두 집에 함께 적용돼요`);
        };
        cmpMenu.appendChild(b);
      }
      cmpMenu.classList.remove('hidden');
    };
    document.addEventListener('click', (e) => { if (!cmpMenu.contains(e.target)) closeMenu(); });
  }
  // ⬇️ 바닥 보기 — 기초·데크 하부 (다시 누르면 입체 시점으로)
  if (underBtn) underBtn.onclick = () => setView(viewer.underside ? 'iso' : 'under');
  const editBtn = $('view-edit');
  if (editBtn) editBtn.onclick = () => {
    if (!viewer.active) onModeChange('3d');
    viewer.clearSelection && viewer.clearSelection();   // 선택 해제 → 깔끔한 상담 화면
    flash('집을 클릭해 선택 · 드래그로 이동 · 초록 핸들로 90° 회전 · 빨간 모서리로 크기조절 · Shift+클릭으로 여러 채 선택 · 빈 곳 드래그는 화면 회전');
  };

  // 키보드 단축키
  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    // 물리 키(e.code)로 판정 → 한글 입력모드에서도 Ctrl+Z 동작 (e.key 는 'ㅋ' 이 되어 실패)
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') { e.preventDefault(); if (e.shiftKey) store.redo(); else store.undo(); }
    else if ((e.ctrlKey || e.metaKey) && e.code === 'KeyY') { e.preventDefault(); store.redo(); }
    else if ((e.ctrlKey || e.metaKey) && e.code === 'KeyC') { if (copySelection()) e.preventDefault(); }
    else if ((e.ctrlKey || e.metaKey) && e.code === 'KeyV') { if (pasteClip()) e.preventDefault(); }
    else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (store.selectedRoom) store.commit((d) => { d.rooms = d.rooms.filter((r) => r.id !== store.selectedRoom); store.selectedRoom = null; });
      else if (store.selectedFurniture) store.commit((d) => { d.furniture = d.furniture.filter((f) => f.id !== store.selectedFurniture); store.selectedFurniture = null; });
      else if (store.selectedOpening) store.commit((d) => { d.openings = d.openings.filter((o) => o.id !== store.selectedOpening); store.selectedOpening = null; });
      else if (store.selectedOutline != null) store.commit((d) => {
        if (d.outline && Array.isArray(d.outline.paths)) {
          d.outline.paths.splice(store.selectedOutline, 1);
          if (!d.outline.paths.length) d.outline = null;
        } else { d.outline = null; }
        store.selectedOutline = null;
      });
    }
    else if (e.key === 'Escape' && store.selectedOutline != null) { store.selectedOutline = null; store.emit(); }
    // 레이어 순서: ] = 앞으로(위), [ = 뒤로(아래) — 선택된 요소에 적용
    else if (e.key === ']' || e.key === '[') {
      const move = e.key === ']' ? 'up' : 'down';
      if (store.selectedRoom) layerReorder('room', store.selectedRoom, move);
      else if (store.selectedFurniture) layerReorder('furn', store.selectedFurniture, move);
      else if (store.selectedOpening) layerReorder('op', store.selectedOpening, move);
    }
  });
}

function openLoadDialog() {
  const list = store.savedList();
  if (!list.length) { alert('저장된 도면이 없습니다.'); return; }
  const dlg = document.getElementById('load-dialog');
  const body = document.getElementById('load-list');
  body.innerHTML = '';
  for (const e of list.slice().reverse()) {
    const row = document.createElement('div');
    row.className = 'load-row';
    row.innerHTML = `<span>${esc(e.name)}</span><small>${new Date(e.savedAt).toLocaleString('ko-KR')}</small>`;
    row.onclick = () => { store.loadSaved(e.name); dlg.close(); flash(`'${e.name}' 불러옴`); };
    body.appendChild(row);
  }
  dlg.showModal();
  document.getElementById('load-close').onclick = () => dlg.close();
}

// ---------------------------------------------------------------------------
// 공통 모달 헬퍼 (동적 생성)
// ---------------------------------------------------------------------------
function modal(title, contentEl) {
  let dlg = document.getElementById('seum-modal');
  if (!dlg) {
    dlg = document.createElement('dialog');
    dlg.id = 'seum-modal';
    dlg.className = 'dialog';
    document.body.appendChild(dlg);
  }
  dlg.innerHTML = `<div class="dialog-head"><span id="m-title"></span><button id="m-close">✕</button></div><div id="m-body" class="m-body"></div>`;
  dlg.querySelector('#m-title').textContent = title;
  dlg.querySelector('#m-body').appendChild(contentEl);
  dlg.querySelector('#m-close').onclick = () => dlg.close();
  if (!dlg.open) dlg.showModal();
  return dlg;
}

// ---------------------------------------------------------------------------
// 도면 내보내기 — PNG / PDF / 도면파일(.json) 선택
// ---------------------------------------------------------------------------
function safeFileName() { return (store.design.name || 'seum-도면').replace(/[\\/:*?"<>|]/g, '_'); }
function downloadBlob(blob, filename) {
  const a = document.createElement('a');
  const url = URL.createObjectURL(blob);
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
// data URL(base64) → 바이트 배열
function dataURLToBytes(dataURL) {
  const bin = atob(dataURL.split(',')[1] || '');
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
// 단일 이미지(JPEG)로 최소 구성의 PDF 한 페이지 생성 — 외부 라이브러리 없이 자체 구현
function buildImagePDF(jpegBytes, iw, ih) {
  const enc = new TextEncoder();
  const chunks = []; let length = 0;
  const push = (data) => { const a = (data instanceof Uint8Array) ? data : enc.encode(data); chunks.push(a); length += a.length; };
  const objOff = [];
  const startObj = () => { objOff.push(length); };
  const W = iw, H = ih;
  push('%PDF-1.3\n');
  startObj(); push('1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n');
  startObj(); push('2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1>>\nendobj\n');
  startObj(); push(`3 0 obj\n<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${W} ${H}]/Resources<</XObject<</Im0 4 0 R>>>>/Contents 5 0 R>>\nendobj\n`);
  startObj(); push(`4 0 obj\n<</Type/XObject/Subtype/Image/Width ${iw}/Height ${ih}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${jpegBytes.length}>>\nstream\n`);
  push(jpegBytes); push('\nendstream\nendobj\n');
  const content = `q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`;
  startObj(); push(`5 0 obj\n<</Length ${content.length}>>\nstream\n${content}\nendstream\nendobj\n`);
  const xrefStart = length;
  let xref = 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 0; i < 5; i++) xref += String(objOff[i]).padStart(10, '0') + ' 00000 n \n';
  push(xref);
  push(`trailer\n<</Size 6/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF`);
  const out = new Uint8Array(length); let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return new Blob([out], { type: 'application/pdf' });
}
function openExportDialog(editor) {
  const body = document.createElement('div');
  body.innerHTML = `
    <p class="m-sub">현재 도면을 어떤 형식으로 내보낼까요? <small class="muted">(배경 격자 없이 도면만 저장됩니다)</small></p>
    <div class="export-opts">
      <button class="m-opt" id="exp-png"><b>🖼️ PNG 이미지</b><span>화면·문서에 붙여넣기 좋음</span></button>
      <button class="m-opt" id="exp-pdf"><b>📄 PDF</b><span>인쇄·이메일 첨부용 (가로 한 장)</span></button>
      <button class="m-opt" id="exp-json"><b>🗂️ 도면 파일 (.json)</b><span>다시 불러와 편집 (백업/공유)</span></button>
      <button class="m-opt" id="exp-glb"><b>🧊 블렌더용 3D (.glb)</b><span>블렌더·3D툴로 가져가 실사 렌더</span></button>
    </div>`;
  modal('내보내기', body);
  const W = 2480, H = 1754; // ≈ A4 가로(300dpi)
  body.querySelector('#exp-png').onclick = () => {
    try { downloadBlob(dataURLBlob(editor.toImage(W, H, 'image/png')), safeFileName() + '.png'); flash('PNG로 내보냈습니다'); }
    catch (e) { alert('내보내기 실패: ' + (e.message || e)); }
    closeModal();
  };
  body.querySelector('#exp-pdf').onclick = () => {
    try {
      const bytes = dataURLToBytes(editor.toImage(W, H, 'image/jpeg', 0.92));
      downloadBlob(buildImagePDF(bytes, W, H), safeFileName() + '.pdf');
      flash('PDF로 내보냈습니다');
    } catch (e) { alert('PDF 내보내기 실패: ' + (e.message || e)); }
    closeModal();
  };
  body.querySelector('#exp-json').onclick = () => {
    downloadBlob(new Blob([store.exportJSON()], { type: 'application/json' }), safeFileName() + '.json');
    closeModal();
  };
  const glbBtn = body.querySelector('#exp-glb');
  if (glbBtn) glbBtn.onclick = async () => {
    if (!_viewer || !_viewer.exportGLB) { alert('3D 내보내기를 사용할 수 없어요'); return; }
    const prev = glbBtn.innerHTML;
    glbBtn.disabled = true; glbBtn.innerHTML = '<b>🧊 3D 만드는 중…</b><span>잠시만요</span>';
    try {
      const blob = await _viewer.exportGLB();
      downloadBlob(blob, safeFileName() + '.glb');
      flash('블렌더용 3D(.glb)로 내보냈습니다 — 블렌더에서 파일 → 가져오기 → glTF 2.0');
      closeModal();
    } catch (e) {
      glbBtn.disabled = false; glbBtn.innerHTML = prev;
      alert('3D(GLB) 내보내기 실패: ' + (e.message || e));
    }
  };
}
// data URL → Blob (PNG 다운로드용)
function dataURLBlob(dataURL) {
  const mime = (dataURL.match(/^data:([^;]+)/) || [])[1] || 'image/png';
  return new Blob([dataURLToBytes(dataURL)], { type: mime });
}

// ---------------------------------------------------------------------------
// 기본 도면 라이브러리 (세움 제품: 주택 / 체류형 쉼터 / 농막)
// ---------------------------------------------------------------------------
const PRODUCT_ICON = { '주택': '🏠', '체류형 쉼터': '🏕️', '농막': '🛖' };

async function openTemplateDialog() {
  const body = document.createElement('div');
  const builtin = listTemplates();
  const ptypeOpts = PRODUCT_TYPES.map((p) =>
    `<option value="${esc(p)}"${(store.design.productType || '') === p ? ' selected' : ''}>${p}</option>`).join('');
  // 전시장 목록 (내장 + 내 저장에서 수집) → 입력 자동완성
  const collectShowrooms = () => {
    const set = new Set();
    for (const t of builtin) if (t.showroom) set.add(t.showroom);
    for (const t of store.localTemplates()) if (t.showroom) set.add(t.showroom);
    return [...set].sort();
  };
  const srOpts = collectShowrooms().map((s) => `<option value="${esc(s)}">`).join('');
  body.innerHTML = `<p class="m-sub">전시장별로 기본 도면을 저장·정리합니다. 현재 2D 도면을 전시장을 지정해 1개씩 추가하세요.</p>
    <div class="tpl-add">
      <div class="tpl-add-btns">
        <button class="mini primary" id="tpl-add-btn">➕ 현재 도면을 기본 도면으로 저장</button>
        <button class="mini" id="tpl-file-btn">📁 파일 등록 (.json · PDF · 이미지 · DXF)</button>
      </div>
      <div class="tpl-add-form" id="tpl-add-form" style="display:none">
        <input id="tpl-add-title" placeholder="도면 이름" value="${esc(store.design.name || '')}">
        <input id="tpl-add-showroom" placeholder="전시장 (예: 경기, 제천)" list="tpl-sr-list" autocomplete="off">
        <datalist id="tpl-sr-list">${srOpts}</datalist>
        <select id="tpl-add-ptype">${ptypeOpts}</select>
        <button class="mini primary" id="tpl-add-save">저장</button>
        <button class="mini" id="tpl-add-cancel">취소</button>
      </div>
    </div>
    <div class="cl-filter" id="tpl-typefilter"></div>
    <div class="cl-filter" id="tpl-filter"></div>
    <div id="tpl-local-wrap" style="display:none">
      <p class="m-sub" style="margin-top:6px">📌 내 기본 도면 <span style="color:var(--muted)">(이 기기에 저장)</span></p>
      <div class="tpl-grid" id="tpl-local"></div>
    </div>
    <div class="tpl-grid" id="tpl-builtin"></div>
    <div id="tpl-cloud-wrap" style="display:none">
      <p class="m-sub" style="margin-top:14px">☁ 영업팀 공용 기본 도면</p>
      <div class="tpl-grid" id="tpl-cloud"></div>
    </div>`;
  const dlg = modal('기본 도면 라이브러리', body);

  let cloudTpls = [];
  let filter = '';        // 전시장 필터
  let typeFilter = '';    // 제품종류 필터 (주택/체류형 쉼터/농막)

  // 전시장 + 제품종류 기준 필터
  const matches = (sr) => !filter || (sr || '') === filter;
  const matchesType = (ty) => !typeFilter || (ty || '') === typeFilter;

  const renderBuiltin = () => {
    const grid = body.querySelector('#tpl-builtin');
    grid.innerHTML = '';
    for (const t of builtin) {
      if (!matches(t.showroom) || !matchesType(t.category)) continue;
      const card = document.createElement('button');
      card.className = 'tpl-card';
      card.innerHTML = `<div class="tpl-ico">${PRODUCT_ICON[t.category] || '🏠'}</div><div class="tpl-name">${esc(t.title)}</div>
        <div class="tpl-tags">${t.showroom ? `🏢 ${esc(t.showroom)} · ` : ''}${esc(t.category || '주택')}</div>`;
      card.onclick = () => {
        if (!confirm(`'${t.title}' 기본 도면을 불러올까요? 현재 작업은 사라집니다.`)) return;
        const d = instantiateTemplate(t.id);
        if (d) { store.loadInto(d); dlg.close(); flash(`'${t.title}' 불러옴`); }
      };
      grid.appendChild(card);
    }
  };

  const renderLocal = () => {
    const wrap = body.querySelector('#tpl-local-wrap');
    const grid = body.querySelector('#tpl-local');
    const shown = store.localTemplates().filter((t) => matches(t.showroom || '') && matchesType((t.productType || '').trim()));
    wrap.style.display = shown.length ? '' : 'none';
    grid.innerHTML = '';
    for (const t of shown) {
      const ptype = (t.productType || '').trim();
      const sr = (t.showroom || '').trim();
      const thumb = t.data && t.data.underlay && t.data.underlay.src;
      const card = document.createElement('div');
      card.className = 'tpl-card';
      card.innerHTML = `<button class="tpl-del" title="삭제">✕</button>
        <div class="tpl-thumb">${thumb ? `<img src="${thumb}" alt="">` : `<span class="tpl-ico">${PRODUCT_ICON[ptype] || '📌'}</span>`}</div>
        <div class="tpl-name">${esc(t.title)}</div>
        <div class="tpl-tags">${sr ? `🏢 ${esc(sr)}` : (thumb ? '밑그림 도면' : '내 기본 도면')}${ptype ? ` · ${esc(ptype)}` : ''}</div>`;
      card.onclick = () => {
        if (!confirm(`'${t.title}' 기본 도면을 불러올까요? 현재 작업은 사라집니다.`)) return;
        store.loadInto(t.data); dlg.close();
        if (thumb && _editor && _editor.focusUnderlay) _editor.focusUnderlay();
        flash(`'${t.title}' 불러옴`);
      };
      card.querySelector('.tpl-del').onclick = (e) => {
        e.stopPropagation();
        if (!confirm(`'${t.title}'을(를) 내 기본 도면에서 삭제할까요?`)) return;
        store.removeLocalTemplate(t.id); renderLocal();
      };
      grid.appendChild(card);
    }
  };

  const renderCloud = () => {
    const wrap = body.querySelector('#tpl-cloud-wrap');
    const cg = body.querySelector('#tpl-cloud');
    const shown = cloudTpls.filter((t) => matches((t.data?.showroom || '').trim()) && matchesType((t.data?.productType || '').trim()));
    wrap.style.display = shown.length ? '' : 'none';
    cg.innerHTML = '';
    for (const t of shown) {
      const thumb = t.data?.thumb;
      const ptype = (t.data?.productType || '').trim();
      const card = document.createElement('button');
      card.className = 'tpl-card';
      card.innerHTML = `<div class="tpl-thumb">${thumb ? `<img src="${thumb}" alt="">` : `<span class="tpl-ico">${PRODUCT_ICON[ptype] || '☁'}</span>`}</div><div class="tpl-name">${esc(t.name)}</div><div class="tpl-tags">${ptype ? esc(ptype) : '공용 기본 도면'}</div>`;
      card.onclick = () => {
        store.loadInto(t.data, { cloudId: null });
        dlg.close(); flash(`'${t.name}' 불러옴`);
      };
      cg.appendChild(card);
    }
  };

  const renderAll = () => { renderTypeFilter(); renderFilter(); renderLocal(); renderBuiltin(); renderCloud(); };

  const renderTypeFilter = () => {
    const bar = body.querySelector('#tpl-typefilter');
    if (!bar) return;
    const cats = ['', ...PRODUCT_TYPES];
    bar.innerHTML = cats.map((c) =>
      `<button class="chip${typeFilter === c ? ' on' : ''}" data-c="${esc(c)}">${c ? `${PRODUCT_ICON[c] || ''} ${esc(c)}` : '전체 종류'}</button>`
    ).join('');
    bar.querySelectorAll('.chip').forEach((ch) => ch.onclick = () => { typeFilter = ch.dataset.c; renderAll(); });
  };

  const renderFilter = () => {
    const bar = body.querySelector('#tpl-filter');
    const cats = ['', ...collectShowrooms()];
    bar.innerHTML = cats.map((c) =>
      `<button class="chip${filter === c ? ' on' : ''}" data-c="${esc(c)}">${c ? `🏢 ${esc(c)}` : '전체 전시장'}</button>`
    ).join('');
    bar.querySelectorAll('.chip').forEach((ch) => ch.onclick = () => {
      filter = ch.dataset.c;
      renderFilter(); renderLocal(); renderBuiltin(); renderCloud();
    });
  };

  // 현재 도면을 내 기본 도면으로 추가
  const addForm = body.querySelector('#tpl-add-form');
  body.querySelector('#tpl-add-btn').onclick = () => { addForm.style.display = 'flex'; body.querySelector('#tpl-add-title').focus(); };
  body.querySelector('#tpl-add-cancel').onclick = () => { addForm.style.display = 'none'; };
  body.querySelector('#tpl-add-save').onclick = () => {
    const title = body.querySelector('#tpl-add-title').value.trim();
    const productType = body.querySelector('#tpl-add-ptype').value;
    const showroom = body.querySelector('#tpl-add-showroom').value.trim();
    if (!title) { body.querySelector('#tpl-add-title').focus(); return; }
    try {
      store.addLocalTemplate({ title, productType, showroom });
      addForm.style.display = 'none';
      // 새 전시장이면 자동완성 목록도 갱신
      body.querySelector('#tpl-sr-list').innerHTML = collectShowrooms().map((s) => `<option value="${esc(s)}">`).join('');
      filter = showroom || ''; renderFilter(); renderLocal(); renderBuiltin();
      flash(`'${title}' 저장됨${showroom ? ` · 🏢 ${showroom}` : ''}`);
    } catch (e) { alert('저장 공간이 부족합니다. 기존 내 기본 도면을 정리해 주세요.'); }
  };
  // 기존에 가진 도면 파일을 골라 내 기본 도면으로 등록 (여러 개 가능)
  // .json=편집 도면, PDF/이미지=밑그림 배경 도면, CAD=변환 안내
  body.querySelector('#tpl-file-btn').onclick = () => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json,application/json,application/pdf,image/*,.dxf,.dwg';
    inp.multiple = true;
    inp.onchange = async () => {
      const files = [...(inp.files || [])]; if (!files.length) return;
      let ok = 0; const fails = []; const cad = [];
      const addUnderlay = (title, dataURL, w0, h0) => {
        store.addLocalTemplate({ title, keepUnderlay: true, design: {
          name: title, productType: '', ceilingHeight: 2400,
          exterior: { material: 'metal', color: '#8d96a0' },
          roof: { type: 'gable', color: '#3a3f44' },
          rooms: [], openings: [], furniture: [],
          underlay: { src: dataURL, x: 0, y: 0, w: w0, h: h0, opacity: 0.5, hidden: false },
        } });
      };
      for (const file of files) {
        const name = file.name;
        const isDwg = /\.dwg$/i.test(name);          // .dwg 는 바이너리라 미지원
        const isDxf = /\.dxf$/i.test(name);
        const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(name);
        const isImg = /^image\//.test(file.type) || /\.(png|jpe?g|gif|webp|bmp)$/i.test(name);
        const isJson = file.type === 'application/json' || /\.json$/i.test(name);
        const title = name.replace(/\.[^.]+$/, '');
        try {
          if (isDwg) { cad.push(name); continue; }
          if (isJson) {
            const d = JSON.parse(await file.text());
            store.addLocalTemplate({ title: (d.name && d.name.trim()) || title, productType: d.productType || '', design: d });
            ok++;
          } else if (isDxf) {
            flash(`'${name}' DXF 변환 중...`);
            const r = dxfToUnderlay(await file.text());
            if (!r) { fails.push(name); continue; }
            addUnderlay(title, r.dataURL, r.w, r.h); ok++;
          } else if (isPdf || isImg) {
            flash(`'${name}' 변환 중...`);
            let dataURL, iw, ih;
            if (isPdf) ({ dataURL, iw, ih } = await pdfToImage(file));
            else { dataURL = await fileToDataURL(file); ({ iw, ih } = await imageSize(dataURL)); }
            ({ dataURL, iw, ih } = await downscaleDataURL(dataURL, 1800, 0.75)); // 저장 용량 절약
            addUnderlay(title, dataURL, 12000, 12000 * (ih / iw)); ok++;
          } else { fails.push(name); }
        } catch (e) { fails.push(name); }
      }
      filter = ''; renderFilter(); renderLocal();
      let msg = ok ? `${ok}개 등록` : '';
      if (fails.length) msg += `${msg ? ', ' : ''}${fails.length}개 실패`;
      flash(msg || '등록된 파일 없음');
      if (cad.length) alert(`.dwg 파일(${cad.join(', ')})은 브라우저에서 바로 열 수 없습니다.\n캐드에서 'DXF로 저장' 후 등록하시면 됩니다. (DXF는 지원)`);
    };
    inp.click();
  };

  renderTypeFilter();
  renderFilter();
  renderLocal();
  renderBuiltin();

  // 클라우드 공용 기본 도면 (설정+가능 시)
  if (cloud.configured()) {
    try {
      await cloud.init();
      cloudTpls = await cloud.listTemplates();
      renderCloud();
    } catch (e) { /* 클라우드 미가용 → 내장 도면만 */ }
  }
}

// ---------------------------------------------------------------------------
// 밑그림(참조 도면): PDF/이미지를 배경에 깔고 그 위에 방을 그려 편집 도면으로 변환
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 부지(땅) — 위성/항공 이미지를 3D 지면에 깔기 (주소검색: VWorld, 또는 이미지 업로드)
// ---------------------------------------------------------------------------
function vworldKey() { return (window.SEUM_CONFIG && window.SEUM_CONFIG.vworldKey) || ''; }
function mapboxToken() { return (window.SEUM_CONFIG && window.SEUM_CONFIG.mapboxToken) || ''; }

// Mapbox — 브라우저에서 바로 지오코딩 + 위성 정지영상(서버·프록시 불필요, CORS 지원)
async function mapboxFetchSite(addr) {
  const token = mapboxToken();
  const gu = `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(addr)}.json?access_token=${token}&country=kr&language=ko&limit=1`;
  const g = await fetch(gu).then((r) => r.json());
  if (!g.features || !g.features.length) throw new Error('주소를 찾지 못했습니다. (도로명 주소나 인근 지명으로 시도해 보세요)');
  const [lng, lat] = g.features[0].center;
  const zoom = 19, size = 1024;   // zoom19 ≈ 가로 240m 정도 담김(필지+주변). 축척은 자동계산되어 실제 크기 정확
  const res = 156543.03392 * Math.cos(lat * Math.PI / 180) / Math.pow(2, zoom); // m/픽셀
  const widthM = Math.round(res * size * 10) / 10;
  const imgU = `https://api.mapbox.com/styles/v1/mapbox/satellite-v9/static/${lng},${lat},${zoom},0/${size}x${size}@2x?access_token=${token}`;
  const img = await new Promise((ok, no) => {
    const im = new Image(); im.crossOrigin = 'anonymous';
    im.onload = () => ok(im);
    im.onerror = () => no(new Error('위성 이미지를 불러오지 못했습니다. (Mapbox 토큰 확인)'));
    im.src = imgU;
  });
  const cv = document.createElement('canvas'); cv.width = img.naturalWidth; cv.height = img.naturalHeight;
  cv.getContext('2d').drawImage(img, 0, 0);
  return { image: cv.toDataURL('image/jpeg', 0.9), widthM, aspect: img.naturalHeight / img.naturalWidth, addr: g.features[0].place_name || addr };
}
// 주소 검색 — Mapbox 토큰이 있으면 Mapbox(브라우저 직접), 아니면 VWorld 프록시
async function fetchSiteByAddress(addr, onStep) {
  const site = mapboxToken() ? await mapboxFetchSite(addr) : await fetchSite(addr, onStep);
  // 땅을 지금 집 중심에 맞춰 도면 좌표에 고정 (이후 집을 옮기면 땅 위에서 움직임)
  const b = _viewer && _viewer._bounds ? _viewer._bounds() : null;
  // 새 땅은 지금 집 중심에 (b.hx/hz: 이미 땅이 있으면 그 기준점에서 집까지)
  return { ...site, cx: b ? b.cx + (b.hx || 0) : 0, cy: b ? b.cz + (b.hz || 0) : 0 };
}
function siteState() { return store.design.site || { widthM: 30, aspect: 1, rot: 0, dx: 0, dy: 0 }; }
// 3D 화면 위 부지 바 — 지금 땅(지번·면적) + 다른 지번 바로 검색
function syncSiteBar() {
  const bar = document.getElementById('site-bar'); if (!bar) return;
  const s = store.design.site;
  bar.classList.toggle('hidden', !(s && s.image));
  if (!(s && s.image)) return;
  const cur = bar.querySelector('.sb-cur');
  const txt = s.parcel ? `${s.parcel.addr || s.addr || ''} · ${(s.parcel.areaM2 || 0).toLocaleString()}㎡(${((s.parcel.areaM2 || 0) / 3.305785).toFixed(0)}평)` : (s.addr || '올린 사진');
  if (cur.textContent !== txt) cur.textContent = txt;
  bar.querySelectorAll('.sb-tg').forEach((b) => { b.classList.toggle('on', !s[b.dataset.k]); b.classList.toggle('hidden', !s.vec && b.dataset.k !== 'hideDims'); });
  const src = bar.querySelector('.sb-src');
  src.textContent = s.source ? (s.source === 'Google' ? '위성: © Google' : `위성: ${s.source}${s.source !== 'VWorld' ? '(대체)' : ''}${s.srcZoom && s.srcZoom < 19 ? ' 저해상도' : ''}`) : '';
  src.title = s.srcNote ? '위성 사진 참고: ' + s.srcNote : '';
  const tv = bar.querySelector('.sb-turn-v');
  if (tv && document.activeElement !== tv) { const r = ((360 - (+s.rot || 0)) % 360 + 360) % 360; tv.value = r > 180 ? r - 360 : r; }
  if (bar._wired) return;
  bar.querySelectorAll('.sb-tg').forEach((b) => { b.onclick = () => { const k = b.dataset.k; setSite({ [k]: !(store.design.site || {})[k] }); }; });
  // 1°씩 — 누르고 있으면 점점 빠르게 계속 돌아감
  bar.querySelectorAll('.sb-turn').forEach((b) => {
    let t = null, n = 0;
    const stop = () => { clearTimeout(t); t = null; };
    const step = () => { turnHouseOnSite(+b.dataset.d); n++; t = setTimeout(step, n < 4 ? 260 : n < 15 ? 110 : 50); };
    b.onpointerdown = (e) => { e.preventDefault(); n = 0; step(); };
    b.onpointerup = b.onpointerleave = b.onpointercancel = stop;
  });
  const tvIn = bar.querySelector('.sb-turn-v');
  if (tvIn) {
    tvIn.onchange = () => { const a = Math.round(+tvIn.value || 0); setSite({ rot: ((360 - a) % 360 + 360) % 360 }); tvIn.blur(); };
    tvIn.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); tvIn.onchange(); } });
  }
  bar._wired = true;
  const q = bar.querySelector('.sb-q'), go = bar.querySelector('.sb-go');
  bar.onsubmit = async (e) => {
    e.preventDefault();
    const addr = q.value.trim(); if (!addr) { q.focus(); return; }
    go.disabled = true;
    const step = (t) => { go.textContent = t.replace(/ 중…$/, '…'); };
    try {
      const site = await fetchSiteByAddress(addr, step);
      setSite({ ...site, query: addr });
      flash(site.parcel ? `${site.parcel.jibun} 필지를 불러왔어요` : '부지를 불러왔습니다 (지적도 없이 위성 사진만)');
      q.value = '';
      if (_viewer) _viewer._needCam = true;
    } catch (err) { alert('부지 검색 실패: ' + (err.message || err)); }
    finally { go.disabled = false; go.textContent = '검색'; }
  };
  bar.querySelector('.sb-x').onclick = () => { if (confirm('불러온 땅(위성 사진)을 지울까요?')) clearSite(); };
  // 3D 조작 단축키(Esc·F 등)가 입력 중에 먹지 않게
  q.addEventListener('keydown', (e) => e.stopPropagation());
}
function setSite(patch) {
  store.commit((d) => {
    d.site = { ...(d.site || { widthM: 30, aspect: 1, rot: 0, dx: 0, dy: 0 }), ...patch };
    // 주소로 불러온 땅 사진은 위쪽이 북쪽 → 땅을 돌린 만큼이 곧 북쪽 방향(해·그림자도 같이)
    if (d.site.parcel || d.site.vec) d.northDeg = ((+d.site.rot || 0) % 360 + 360) % 360;
  });
  if (_viewer) _viewer.dirty = true;
}
// 땅 위에서 집 방향 돌리기 — 집 대신 땅·북쪽을 반대로 돌림 (집은 그대로, 상대 방향만 바뀜)
function turnHouseOnSite(deg) {
  const s = store.design.site; if (!s) return;
  setSite({ rot: Math.round((((+s.rot || 0) - deg) % 360 + 360) % 360) });
}
function clearSite() { store.commit((d) => { d.site = null; }); if (_viewer) _viewer.dirty = true; }

function openSiteDialog() {
  const body = document.createElement('div');
  // 주소 자동검색: VWorld(고객 브라우저에서 바로) 또는 Mapbox
  const canSearch = !!(mapboxToken() || vworldKey());
  function render() {
    const s = store.design.site;
    body.innerHTML = `
      <p class="m-sub">고객 땅의 지번을 넣으면 <b>위성 사진 + 필지 경계(노란 선)·이웃 지번</b>을 3D 바닥에 깔아 "이 땅에 이 집"을 바로 보여줍니다.</p>
      <div class="fld"><span>지번 주소로 검색</span>
        <div style="display:flex;gap:6px">
          <input id="site-addr" placeholder="예: 경기도 김포시 통진읍 마송리 123-4" style="flex:1" ${canSearch ? '' : 'disabled'} value="${esc((s && s.query) || '')}">
          <button class="mini" id="site-search" ${canSearch ? '' : 'disabled'}>검색</button>
        </div>
        <small id="site-step" class="muted"></small>
      </div>
      ${s && s.parcel ? `<div class="site-parcel">
        <div><span>지번</span><b>${esc(s.parcel.addr || s.addr || '')}</b></div>
        <div><span>면적</span><b>${(s.parcel.areaM2 || 0).toLocaleString()}㎡ · ${((s.parcel.areaM2 || 0) / 3.305785).toFixed(1)}평</b> <small class="muted">(지적도 경계로 계산한 대략값)</small></div>
        ${s.parcel.jiga ? `<div><span>공시지가</span><b>${Number(s.parcel.jiga).toLocaleString()}원/㎡</b></div>` : ''}
      </div>` : ''}
      ${s && s.image && s.source ? `<div class="site-src"><img src="${s.image}" alt="받은 위성 사진"><div><b>위성 사진: ${esc(s.source === 'Google' ? 'Google 위성' : s.source === 'VWorld' ? '국토부 VWorld 항공사진' : 'Esri 세계 위성(대체)')}${s.srcZoom && s.srcZoom < 19 ? ' · 저해상도' : ''}</b>${s.srcNote ? `<small>참고: ${esc(s.srcNote)}</small>` : ''}</div></div>` : ''}
      <div class="fld"><span>또는 위성/항공 사진 직접 올리기 (네이버지도·구글어스 캡처)</span>
        <input id="site-file" type="file" accept="image/*"></div>
      ${s && s.image ? `
      <div class="info-row"><span>부지 이미지</span><b>적용됨${s.addr ? ' · ' + esc(s.addr) : ''}</b></div>
      <div class="grid2">
        <label class="fld"><span>실제 가로폭 (m)</span><input id="site-w" type="number" step="1" value="${s.widthM || 30}"></label>
        <label class="fld"><span>회전 (°)</span><input id="site-rot" type="number" step="5" value="${s.rot || 0}"></label>
      </div>
      <div class="grid2">
        <label class="fld"><span>좌우 이동 (mm)</span><input id="site-dx" type="number" step="500" value="${s.dx || 0}"></label>
        <label class="fld"><span>상하 이동 (mm)</span><input id="site-dy" type="number" step="500" value="${s.dy || 0}"></label>
      </div>
      <p class="hint">${s.parcel ? '주소로 불러온 땅은 실제 축척이 맞춰져 있어요. 3D에서 <b>집을 클릭해 끌면</b> 땅 위에서 옮겨지고, 초록 핸들로 돌릴 수 있어요.' : '가로폭(m)을 실제 땅 크기에 맞추면 집과 비율이 맞습니다. 3D에서 확인하며 회전·이동으로 앉히세요.'}</p>
      <button class="wide-btn danger-outline" id="site-clear">부지 지우기</button>
      ` : '<p class="hint">주소 검색하거나 이미지를 올리면 3D 바닥에 땅이 깔립니다.</p>'}`;

    const g = (id) => body.querySelector('#' + id);
    if (g('site-search')) g('site-search').onclick = async () => {
      const addr = g('site-addr').value.trim(); if (!addr) return;
      g('site-search').textContent = '검색중…'; g('site-search').disabled = true;
      const step = (t) => { const el = g('site-step'); if (el) el.textContent = t; };
      try {
        const site = await fetchSiteByAddress(addr, step);
        setSite({ ...site, query: addr });
        flash(site.parcel ? `${site.parcel.jibun} 필지를 불러왔어요` : '부지를 불러왔습니다 (지적도 없이 위성 사진만)');
        render();
        if (_viewer && !_viewer.active && _dash && _dash.onModeChange) _dash.onModeChange('3d');
        if (_viewer) _viewer._needCam = true;
      } catch (e) { step(''); alert('부지 검색 실패: ' + (e.message || e)); g('site-search').textContent = '검색'; g('site-search').disabled = false; }
    };
    if (g('site-file')) g('site-file').onchange = (e) => {
      const f = e.target.files[0]; if (!f) return;
      const fr = new FileReader();
      fr.onload = () => { const im = new Image(); im.onload = () => { setSite({ image: fr.result, aspect: im.naturalHeight / im.naturalWidth, parcel: null, cx: null, cy: null }); flash('부지 이미지 적용됨'); render(); }; im.src = fr.result; };
      fr.readAsDataURL(f);
    };
    for (const [id, key] of [['site-w', 'widthM'], ['site-rot', 'rot'], ['site-dx', 'dx'], ['site-dy', 'dy']]) {
      if (g(id)) g(id).onchange = (e) => setSite({ [key]: +e.target.value || 0 });
    }
    if (g('site-clear')) g('site-clear').onclick = () => { clearSite(); render(); };
  }
  render();
  modal('부지(땅) 넣기', body);
}

function openUnderlayDialog(editor) {
  const body = document.createElement('div');
  // 밑그림 변경은 undo 히스토리에 큰 이미지가 쌓이지 않도록 liveUpdate 로 처리
  const apply = (mut) => { store.liveUpdate(mut); store.liveEnd(); };
  // 여러 쪽 PDF의 쪽 전환용 (모달이 열려있는 동안만 유지 — File 은 저장 불가)
  let pdfFile = null, pdfPages = 0, pdfPage = 1;

  function render() {
    const u = store.design.underlay;
    if (!u) {
      body.innerHTML = `
        <p class="m-sub">갖고 계신 도면 <b>PDF·이미지·DXF</b>(캐드)를 배경으로 깔고, 그 위에 방을 그려 편집 가능한 도면으로 만드세요. <span style="color:var(--muted)">(.dwg는 캐드에서 DXF로 저장 후)</span></p>
        <label class="fld"><span>도면 파일 선택 (PDF / PNG / JPG / DXF)</span><input id="ul-file" type="file" accept="application/pdf,image/*,.dxf"></label>
        <p id="ul-msg" class="hint"></p>
        <ol class="hint" style="padding-left:18px;line-height:1.8">
          <li>파일을 고르면 화면 배경에 깔립니다.</li>
          <li><b>축척 맞추기</b> → 도면에서 길이를 아는 곳(예: 벽 한 변)의 양끝 두 점을 클릭하고 실제 mm 입력 → 크기가 실제와 맞춰집니다.</li>
          <li>좌측 <b>공간 추가 → ✏️ 도면 위에 방 그리기</b>를 켜고, 밑그림 위에서 <b>드래그</b>해 방을 따라 그립니다. (방 종류 먼저 선택)</li>
          <li>그린 방은 자동으로 2D·3D 편집 도면이 됩니다. 다 그리면 <b>밑그림 제거</b> 후 "📐 기본 도면으로 저장".</li>
        </ol>`;
      body.querySelector('#ul-file').onchange = (e) => loadFile(e.target.files[0]);
      return;
    }
    const pageSel = pdfFile && pdfPages > 1
      ? `<label class="fld"><span>PDF 쪽 (전체 ${pdfPages}쪽)</span><select id="ul-page">${
          Array.from({ length: pdfPages }, (_, i) => `<option value="${i + 1}"${i + 1 === pdfPage ? ' selected' : ''}>${i + 1}쪽</option>`).join('')
        }</select></label>`
      : '';
    body.innerHTML = `
      <p class="m-sub">밑그림이 깔려 있습니다. <b>축척 맞추기</b>로 크기를 실제와 맞춘 뒤 방을 그려 따라 그리세요.</p>
      ${pageSel}
      <label class="fld"><span>도면(밑그림) 투명도</span><input id="ul-op" type="range" min="0.1" max="1" step="0.05" value="${u.opacity != null ? u.opacity : 0.5}"></label>
      <label class="fld"><span>방·벽 투명도 <small style="color:var(--muted)">· 낮추면 밑그림이 비침</small></span><input id="ul-fo" type="range" min="0" max="1" step="0.05" value="${store.design.floorOpacity != null ? store.design.floorOpacity : 1}"></label>
      <label class="fld"><span>가로 실제 크기(mm)</span><input id="ul-w" type="number" value="${Math.round(u.w)}" step="100"></label>
      <div class="btn-row">
        <button class="mini" id="ul-cal" style="flex:1;background:#c8102e;color:#fff;border-color:#c8102e">📏 축척 맞추기 (두 점)</button>
        <button class="mini" id="ul-focus" style="flex:1">화면 맞춤</button>
      </div>
      <div class="btn-row">
        <button class="mini" id="ul-hide" style="flex:1">${u.hidden ? '밑그림 보이기' : '밑그림 숨기기'}</button>
        <button class="mini" id="ul-replace" style="flex:1">다른 파일</button>
        <button class="mini danger" id="ul-del" style="flex:1">밑그림 제거</button>
      </div>
      <div class="fld"><span>도면 레이어 <small style="color:var(--muted)">· 방·벽 대비 위/아래</small></span>
        <div class="btn-row layer-row">
          <button class="mini" data-ulz="top" title="맨 위로">⤒ 맨위</button>
          <button class="mini" data-ulz="up" title="한 칸 위로">▲ 위로</button>
          <button class="mini" data-ulz="down" title="한 칸 아래로">▼ 아래로</button>
          <button class="mini" data-ulz="bottom" title="맨 아래로">⤓ 맨아래</button>
        </div>
      </div>
      <p id="ul-msg" class="hint"></p>`;
    body.querySelector('#ul-op').oninput = (e) => store.liveUpdate((d) => { d.underlay.opacity = parseFloat(e.target.value); });
    body.querySelector('#ul-op').onchange = () => store.liveEnd();
    const ulFo = body.querySelector('#ul-fo');
    if (ulFo) { ulFo.oninput = (e) => store.liveUpdate((d) => { d.floorOpacity = parseFloat(e.target.value); }); ulFo.onchange = () => store.liveEnd(); }
    body.querySelector('#ul-w').onchange = (e) => {
      const neww = parseFloat(e.target.value);
      if (neww > 0) apply((d) => { const f = neww / d.underlay.w; d.underlay.h *= f; d.underlay.w = neww; });
    };
    body.querySelector('#ul-cal').onclick = () => {
      editor.startCalibrate();
      closeModal();
      flash('밑그림 위에서 길이를 아는 두 점을 차례로 클릭하세요');
    };
    body.querySelector('#ul-focus').onclick = () => editor.focusUnderlay();
    body.querySelectorAll('.layer-row [data-ulz]').forEach((b) => b.onclick = () => { layerReorder('underlay', null, b.dataset.ulz); flash('도면 레이어 순서를 바꿨습니다'); });
    const pageEl = body.querySelector('#ul-page');
    if (pageEl) pageEl.onchange = (e) => loadPdfPage(parseInt(e.target.value, 10));
    body.querySelector('#ul-hide').onclick = () => { apply((d) => { d.underlay.hidden = !d.underlay.hidden; }); render(); };
    body.querySelector('#ul-replace').onclick = () => { apply((d) => { d.underlay = null; }); render(); };
    body.querySelector('#ul-del').onclick = () => {
      if (!confirm('밑그림을 제거할까요? (그려둔 방은 그대로 남습니다)')) return;
      apply((d) => { d.underlay = null; });
      render();
    };
  }

  async function loadFile(file) {
    if (!file) return;
    const msg = body.querySelector('#ul-msg');
    try {
      msg.style.color = ''; msg.textContent = '불러오는 중...';
      let dataURL, iw, ih, w0, h0;
      if (/\.dxf$/i.test(file.name)) {
        const r = dxfToUnderlay(await file.text());
        if (!r) throw new Error('DXF에서 도형을 찾지 못했습니다 (.dwg는 DXF로 저장 후 시도)');
        dataURL = r.dataURL; w0 = r.w; h0 = r.h;
      } else if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
        let pages;
        ({ dataURL, iw, ih, pages } = await pdfToImage(file, 1));
        pdfFile = file; pdfPages = pages; pdfPage = 1;
        w0 = 12000; h0 = w0 * (ih / iw); // 기본 12m, '축척 맞추기'로 보정
      } else {
        pdfFile = null; pdfPages = 0;
        dataURL = await fileToDataURL(file);
        ({ iw, ih } = await imageSize(dataURL));
        w0 = 12000; h0 = w0 * (ih / iw);
      }
      apply((d) => { d.underlay = { src: dataURL, x: 0, y: 0, w: w0, h: h0, opacity: 0.5, hidden: false }; });
      editor.focusUnderlay();
      render();
      flash(pdfPages > 1
        ? `${pdfPages}쪽 PDF입니다 — 위 "PDF 쪽"에서 원하는 도면 쪽을 고르세요`
        : '밑그림 불러옴 — 이제 "축척 맞추기"로 크기를 맞추세요');
    } catch (e) {
      msg.style.color = '#c8102e';
      msg.textContent = '불러오기 실패: ' + e.message;
    }
  }

  // 여러 쪽 PDF에서 다른 쪽으로 교체 (크기는 유지, 이미지·비율만 갱신)
  async function loadPdfPage(n) {
    if (!pdfFile) return;
    const msg = body.querySelector('#ul-msg');
    try {
      if (msg) { msg.style.color = ''; msg.textContent = `${n}쪽 불러오는 중...`; }
      const { dataURL, iw, ih } = await pdfToImage(pdfFile, n);
      pdfPage = n;
      apply((d) => { const u = d.underlay; if (u) { u.src = dataURL; u.h = u.w * (ih / iw); } });
      editor.focusUnderlay();
      render();
    } catch (e) {
      if (msg) { msg.style.color = '#c8102e'; msg.textContent = '쪽 불러오기 실패: ' + e.message; }
    }
  }

  render();
  modal('밑그림 (참조 도면)', body);
}

function fileToDataURL(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = () => rej(new Error('파일 읽기 실패'));
    r.readAsDataURL(file);
  });
}
function imageSize(dataURL) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res({ iw: img.naturalWidth, ih: img.naturalHeight });
    img.onerror = () => rej(new Error('이미지 형식 오류'));
    img.src = dataURL;
  });
}
// 라이브러리 저장 용량 절약을 위해 큰 이미지를 줄이고 JPEG 로 재인코딩
function downscaleDataURL(dataURL, maxDim, quality) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
      const cw = Math.max(1, Math.round(img.naturalWidth * scale));
      const ch = Math.max(1, Math.round(img.naturalHeight * scale));
      const c = document.createElement('canvas');
      c.width = cw; c.height = ch;
      c.getContext('2d').drawImage(img, 0, 0, cw, ch);
      res({ dataURL: c.toDataURL('image/jpeg', quality), iw: cw, ih: ch });
    };
    img.onerror = () => rej(new Error('이미지 변환 실패'));
    img.src = dataURL;
  });
}
// PDF 한 페이지를 이미지(dataURL)로 변환 (pdf.js, CDN 동적 로드)
// pageNum: 1부터. 반환값의 pages = 전체 페이지 수 (여러 장이면 쪽 선택용)
async function pdfToImage(file, pageNum = 1) {
  const pdfjs = await import('https://esm.sh/pdfjs-dist@4.7.76/build/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = 'https://esm.sh/pdfjs-dist@4.7.76/build/pdf.worker.min.mjs';
  const buf = await file.arrayBuffer();
  const pdf = await pdfjs.getDocument({ data: buf }).promise;
  const n = Math.min(Math.max(1, pageNum | 0), pdf.numPages);
  const page = await pdf.getPage(n);
  const viewport = page.getViewport({ scale: 2 });
  const canvas = document.createElement('canvas');
  canvas.width = viewport.width; canvas.height = viewport.height;
  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  return { dataURL: canvas.toDataURL('image/jpeg', 0.85), iw: canvas.width, ih: canvas.height, pages: pdf.numPages };
}

// ---------------------------------------------------------------------------
// 클라우드 (Supabase): 로그인 / 저장 / 목록 / 공유 링크
// ---------------------------------------------------------------------------
function buildCloud() {
  // 로그인 상태가 바뀌면 버튼 라벨 갱신
  cloud.onChange(() => updateCloudBtn());
  if (cloud.configured()) cloud.init().then(() => updateCloudBtn());
  updateCloudBtn();
}

function updateCloudBtn() {
  const btn = document.getElementById('tb-cloud');
  if (!btn) return;
  if (!cloud.configured()) { btn.textContent = '☁ 클라우드'; btn.title = '클라우드 미설정'; return; }
  btn.textContent = cloud.user ? `☁ ${cloud.user.email.split('@')[0]}` : '☁ 로그인';
}

async function openCloudDialog() {
  const body = document.createElement('div');
  if (!cloud.configured()) {
    body.innerHTML = `<p class="m-sub">클라우드가 아직 설정되지 않았습니다.</p>
      <p class="hint">관리자가 <code>config.js</code>에 Supabase URL/anon key를 넣으면 활성화됩니다. (설정 방법: <code>supabase/README.md</code>)<br><br>그 전까지는 <b>내보내기/가져오기(.json)</b>와 <b>브라우저 저장</b>으로 도면을 주고받을 수 있습니다.</p>`;
    modal('클라우드', body);
    return;
  }
  await cloud.init();
  if (!cloud.user) { renderLogin(body); modal('클라우드 로그인', body); return; }
  renderCloudHome(body);
  modal('클라우드', body);
}

function renderLogin(body) {
  body.innerHTML = `
    <p class="m-sub">영업사원 계정으로 로그인하세요.</p>
    <label class="fld"><span>이메일</span><input id="cl-email" type="email" autocomplete="username"></label>
    <label class="fld"><span>비밀번호</span><input id="cl-pw" type="password" autocomplete="current-password"></label>
    <div class="btn-row">
      <button class="mini" id="cl-signin" style="flex:2;background:#c8102e;color:#fff;border-color:#c8102e">로그인</button>
      <button class="mini" id="cl-signup">회원가입</button>
    </div>
    <p id="cl-msg" class="hint" style="color:#c8102e"></p>`;
  const msg = body.querySelector('#cl-msg');
  const email = () => body.querySelector('#cl-email').value.trim();
  const pw = () => body.querySelector('#cl-pw').value;
  body.querySelector('#cl-signin').onclick = async () => {
    msg.textContent = '로그인 중...';
    try { await cloud.signIn(email(), pw()); reopenCloud(); flash('로그인됨'); }
    catch (e) { msg.textContent = '로그인 실패: ' + e.message; }
  };
  body.querySelector('#cl-signup').onclick = async () => {
    msg.textContent = '가입 중...';
    try { await cloud.signUp(email(), pw()); msg.style.color = '#2a7'; msg.textContent = '가입 완료. 로그인해 주세요. (이메일 확인이 필요할 수 있음)'; }
    catch (e) { msg.style.color = '#c8102e'; msg.textContent = '가입 실패: ' + e.message; }
  };
}

function renderCloudHome(body) {
  body.innerHTML = `
    <div class="cl-bar">
      <span class="m-sub">${esc(cloud.user.email)}</span>
      <button class="mini" id="cl-out" style="flex:0 0 auto">로그아웃</button>
    </div>
    <div class="btn-row">
      <button class="mini" id="cl-save" style="flex:1;background:#c8102e;color:#fff;border-color:#c8102e">현재 도면 클라우드 저장</button>
      <button class="mini" id="cl-save-tpl" style="flex:1">📐 기본 도면으로 저장</button>
    </div>
    <div class="cl-tabs">
      <button class="cl-tab active" data-t="mine">내 도면</button>
      <button class="cl-tab" data-t="shared">공유 도면</button>
    </div>
    <div id="cl-list" class="cl-list"><p class="hint">불러오는 중...</p></div>`;
  body.querySelector('#cl-out').onclick = async () => { await cloud.signOut(); reopenCloud(); };
  body.querySelector('#cl-save').onclick = () => openSaveForm(body);
  body.querySelector('#cl-save-tpl').onclick = () => openSaveForm(body, { asTemplate: true });
  const tabs = body.querySelectorAll('.cl-tab');
  tabs.forEach((tb) => tb.onclick = () => {
    tabs.forEach((x) => x.classList.toggle('active', x === tb));
    loadCloudList(body, tb.dataset.t);
  });
  loadCloudList(body, 'mine');
}

async function loadCloudList(body, which, filter = '') {
  const list = body.querySelector('#cl-list');
  list.innerHTML = `<p class="hint">불러오는 중...</p>`;
  try {
    let rows = which === 'mine' ? await cloud.listMine() : await cloud.listShared();
    if (!rows.length) { list.innerHTML = `<p class="hint">도면이 없습니다.</p>`; return; }

    // 고객(폴더) 필터 바 (내 도면에서만)
    list.innerHTML = '';
    if (which === 'mine') {
      const customers = [...new Set(rows.map((r) => (r.data?.customer || '').trim()).filter(Boolean))].sort();
      const bar = document.createElement('div');
      bar.className = 'cl-filter';
      bar.innerHTML = `<button class="chip${!filter ? ' on' : ''}" data-c="">전체</button>` +
        customers.map((c) => `<button class="chip${filter === c ? ' on' : ''}" data-c="${esc(c)}">📁 ${esc(c)}</button>`).join('') +
        (rows.some((r) => !(r.data?.customer || '').trim()) ? `<button class="chip${filter === '__none' ? ' on' : ''}" data-c="__none">미분류</button>` : '');
      bar.querySelectorAll('.chip').forEach((ch) => ch.onclick = () => loadCloudList(body, which, ch.dataset.c));
      list.appendChild(bar);
      if (filter === '__none') rows = rows.filter((r) => !(r.data?.customer || '').trim());
      else if (filter) rows = rows.filter((r) => (r.data?.customer || '').trim() === filter);
    }

    if (!rows.length) { list.insertAdjacentHTML('beforeend', `<p class="hint">해당 폴더에 도면이 없습니다.</p>`); return; }

    for (const r of rows) {
      const cust = (r.data?.customer || '').trim();
      const thumb = r.data?.thumb;
      const row = document.createElement('div');
      row.className = 'cl-row';
      const ptype = (r.data?.productType || '').trim();
      const badges = `${ptype ? `<span class="bdg pt">${PRODUCT_ICON[ptype] || ''} ${esc(ptype)}</span>` : ''}${cust ? `<span class="bdg fld">📁 ${esc(cust)}</span>` : ''}${r.is_shared ? '<span class="bdg">공유</span>' : ''}${r.is_template ? '<span class="bdg tpl">기본도면</span>' : ''}`;
      row.innerHTML = `
        <div class="cl-row-top">
          <div class="cl-thumb">${thumb ? `<img src="${thumb}" alt="">` : '<span>도면</span>'}</div>
          <div class="cl-row-main"><b>${esc(r.name)}</b> ${badges}<small>${new Date(r.updated_at).toLocaleString('ko-KR')}</small></div>
        </div>
        <div class="cl-row-act">
          <button class="mini" data-a="open">열기</button>
          <button class="mini" data-a="link">공유링크</button>
          ${cloud.isAdmin() ? '<button class="mini danger" data-a="del">🗑 휴지통</button>' : ''}
        </div>`;
      row.querySelector('[data-a=open]').onclick = () => {
        // 목록에서 이미 data 를 받았으므로 추가 요청 없이 바로 로드
        store.loadInto(r.data, { cloudId: which === 'mine' ? r.id : null });
        flash(`'${r.name}' 불러옴`); closeModal();
      };
      row.querySelector('[data-a=link]').onclick = async () => {
        const link = cloud.shareLink(r.id);
        try { await navigator.clipboard.writeText(link); flash('공유 링크 복사됨'); }
        catch (e) { prompt('공유 링크', link); }
        if (which === 'mine' && !r.is_shared) flash('※ 고객 열람하려면 저장 시 "공유"를 켜세요');
      };
      const del = row.querySelector('[data-a=del]');
      if (del) del.onclick = async () => {
        if (!confirm(`'${r.name}'을(를) 휴지통으로 보낼까요?\n(대시보드 휴지통에서 복원·영구 삭제)`)) return;
        try { await cloud.setTrashed(r, true); loadCloudList(body, which, filter); flash('휴지통으로 보냈어요'); }
        catch (e) { alert('실패: ' + e.message); }
      };
      list.appendChild(row);
    }
  } catch (e) {
    list.innerHTML = `<p class="hint" style="color:#c8102e">목록 오류: ${esc(e.message)}<br>DB 스키마(supabase/schema.sql)가 적용됐는지 확인하세요.</p>`;
  }
}

function openSaveForm(body, { asTemplate = false } = {}) {
  const d = store.design;
  const wrap = document.createElement('div');
  wrap.className = 'cl-saveform';
  const ptOptions = ['', ...PRODUCT_TYPES].map((p) =>
    `<option value="${esc(p)}"${(d.productType || '') === p ? ' selected' : ''}>${p || '미지정'}</option>`
  ).join('');
  wrap.innerHTML = `
    <p class="m-sub">${asTemplate ? '현재 도면을 영업팀 공용 <b>기본 도면</b>으로 등록합니다.' : '현재 도면을 클라우드에 저장합니다.'}</p>
    <label class="fld"><span>도면 이름</span><input id="cs-name" value="${esc(d.name)}"></label>
    <label class="fld"><span>제품 종류</span><select id="cs-ptype">${ptOptions}</select></label>
    <label class="fld"><span>고객명 / 분류 (폴더)</span><input id="cs-cust" list="cs-cust-list" value="${esc(d.customer || '')}" placeholder="예: 홍길동 고객 / 송절단지"></label>
    <datalist id="cs-cust-list"></datalist>
    <label class="ck"><input type="checkbox" id="cs-shared"> 영업사원 간 공유 (동료 목록·고객 링크 열람 허용)</label>
    <label class="ck"><input type="checkbox" id="cs-tpl"${asTemplate ? ' checked' : ''}> 기본 도면으로 등록 (영업팀 공용 라이브러리)</label>
    <div class="btn-row">
      <button class="mini" id="cs-go" style="flex:2;background:#c8102e;color:#fff;border-color:#c8102e">저장</button>
      <button class="mini" id="cs-cancel">취소</button>
    </div>
    <p id="cs-msg" class="hint"></p>`;
  const list = body.querySelector('#cl-list');
  list.replaceChildren(wrap);
  // 기존 고객명들을 자동완성으로 제공
  cloud.listMine().then((rows) => {
    const names = [...new Set(rows.map((r) => r.data?.customer).filter(Boolean))];
    wrap.querySelector('#cs-cust-list').innerHTML = names.map((n) => `<option value="${esc(n)}">`).join('');
  }).catch(() => {});
  wrap.querySelector('#cs-cancel').onclick = () => loadCloudList(body, 'mine');
  wrap.querySelector('#cs-go').onclick = async () => {
    const msg = wrap.querySelector('#cs-msg');
    msg.textContent = '저장 중...';
    try {
      store.design.customer = wrap.querySelector('#cs-cust').value.trim();
      store.design.productType = wrap.querySelector('#cs-ptype').value;
      // 썸네일 생성 (작은 JPEG)
      try { store.design.thumb = _editor.toImage(360, 240, 'image/jpeg', 0.6); } catch (e) {}
      const isTemplate = wrap.querySelector('#cs-tpl').checked;
      // 기본 도면(템플릿)에는 용량 큰 밑그림을 제외해 깔끔하게 저장
      const data = isTemplate && store.design.underlay ? { ...store.design, underlay: null } : store.design;
      const saved = await cloud.saveDesign({
        id: store.cloudId || undefined,
        name: wrap.querySelector('#cs-name').value || '무제 도면',
        data,
        isShared: wrap.querySelector('#cs-shared').checked,
        isTemplate,
      });
      store.cloudId = saved.id;
      store.design.name = saved.name;
      flash('클라우드에 저장됨');
      loadCloudList(body, 'mine');
    } catch (e) { msg.style.color = '#c8102e'; msg.textContent = '저장 실패: ' + e.message; }
  };
}

function reopenCloud() {
  closeModal();
  setTimeout(openCloudDialog, 50);
}
function closeModal() {
  const dlg = document.getElementById('seum-modal');
  if (dlg && dlg.open) dlg.close();
}

// 공유 링크(?id=)로 진입 시 해당 도면 자동 로드
async function handleShareLink() {
  const params = new URLSearchParams(window.location.search);
  const id = params.get('id');
  const tpl = params.get('tpl');                                   // 내장 기본 도면 id
  const asCopy = params.get('copy') === '1' || params.get('copy') === 'true';
  const mode = (params.get('mode') || params.get('view') || '').toLowerCase();
  if (!id && !tpl && mode !== '3d' && mode !== '2d') return;       // 딥링크 파라미터 없으면 평소대로(대시보드)

  if (tpl) {
    // 내장 기본 도면(카탈로그 모델) → 항상 사본으로 (원본 보호)
    try { const nd = instantiateTemplate(tpl); if (nd) store.loadInto(nd, { cloudId: null }); flash('기본 도면 열림 (사본 — 원본 안전)'); }
    catch (e) { console.warn('기본 도면 열기 실패:', e); }
  } else if (id && cloud.configured()) {
    try {
      await cloud.init();
      const row = await cloud.getDesign(id);
      // 카탈로그(템플릿)이거나 copy=1 이면 사본으로 열어 원본 모델을 보호
      const copy = asCopy || !!row.is_template;
      const cloudId = (!copy && cloud.user && row.owner === cloud.user.id) ? id : null;
      store.loadInto(row.data, { cloudId });
      flash(copy ? `'${row.name}' 사본 열림 (원본 보호)` : `'${row.name}' 불러옴`);
    } catch (e) { console.warn('공유 링크 로드 실패:', e); }
  }
  // 대시보드 닫고 요청한 모드로 진입 (전자계약서 "3D 도면 추가" 버튼 → ?id=..&mode=3d)
  hideDashboard();
  const wanted = mode === '3d' ? '3d' : '2d';
  if (_dash && _dash.onModeChange) _dash.onModeChange(wanted);
  if (wanted === '2d' && _dash && _dash.editor) setTimeout(() => { _dash.editor._resize(); _dash.editor.applyInitialView(); }, 0);
}

// ---------------------------------------------------------------------------
// 인쇄: 도면 + 3D 외관 + 면적표 + 외장/지붕/창호 사양을 견적 도면 형태로 출력
// ---------------------------------------------------------------------------
function printDesign(editor, viewer) {
  const d = store.design;
  let planImg = '', threeImg = '';
  try { planImg = editor.toImage(1700, 1150); } catch (e) {}
  try { threeImg = viewer.toImage(); } catch (e) {}

  const totalArea = d.rooms.reduce((s, r) => s + r.w * r.d, 0) / 1e6;
  const sideLabel = { n: '북(상)', s: '남(하)', e: '동(우)', w: '서(좌)' };

  const roomRows = d.rooms.map((r) => {
    const t = ROOM_TYPES[r.type] || {};
    const a = r.w * r.d / 1e6;
    return `<tr><td>${esc(r.name)}</td><td>${t.label || ''}</td><td>${r.w}×${r.d}</td><td>${a.toFixed(2)} m² (${(a/3.305).toFixed(1)}평)</td></tr>`;
  }).join('');

  const openRows = (d.openings || []).map((o) => {
    const t = WINDOW_TYPES[o.winType] || {};
    let where;
    if (o.onOutline) { where = '외벽'; }
    else { const room = d.rooms.find((rr) => rr.id === o.roomId); where = `${esc(room ? room.name : '-')} / ${sideLabel[o.side] || ''}`; }
    return `<tr><td>${t.label || ''}</td><td>${where}</td><td>${o.w}×${o.h}</td><td>하단 ${o.sill}mm</td></tr>`;
  }).join('') || `<tr><td colspan="4" style="color:#888">등록된 창호 없음</td></tr>`;

  const ex = d.exterior || {}, roof = d.roof || {};
  const exMat = (EXTERIOR_MATERIALS[ex.material] || {}).label || '-';
  const roofT = (ROOF_TYPES[roof.type] || {}).label || '-';
  const sw = (c) => `<span style="display:inline-block;width:14px;height:14px;border:1px solid #999;border-radius:3px;background:${c};vertical-align:middle;margin-right:6px"></span>`;

  const today = new Date().toLocaleDateString('ko-KR');
  const html = `<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8">
<title>${esc(d.name)} — 세움 홈플래너</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: "Noto Sans KR", sans-serif; color: #222; margin: 24px; }
  .head { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 3px solid #c8102e; padding-bottom: 10px; margin-bottom: 16px; }
  .head .logo { font-weight: 800; font-size: 26px; letter-spacing: 2px; color: #c8102e; }
  .head h1 { font-size: 18px; margin: 4px 0 0; }
  .head .meta { text-align: right; font-size: 12px; color: #666; }
  .imgs { display: flex; gap: 12px; margin-bottom: 16px; }
  .imgbox { flex: 1; border: 1px solid #ddd; border-radius: 6px; overflow: hidden; }
  .imgbox .cap { background: #f4f5f7; font-size: 12px; font-weight: 600; padding: 6px 10px; border-bottom: 1px solid #ddd; }
  .imgbox img { width: 100%; display: block; }
  .cols { display: flex; gap: 16px; }
  h2 { font-size: 14px; border-left: 4px solid #c8102e; padding-left: 8px; margin: 14px 0 8px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { border: 1px solid #ddd; padding: 6px 8px; text-align: left; }
  th { background: #f4f5f7; }
  .spec td:first-child { color: #666; width: 90px; }
  .tot { font-weight: 700; }
  .foot { margin-top: 18px; font-size: 11px; color: #888; border-top: 1px solid #eee; padding-top: 8px; }
  @media print { body { margin: 10mm; } .imgbox { break-inside: avoid; } @page { size: A4; } }
</style></head><body>
  <div class="head">
    <div><div class="logo">SEUM</div><h1>${esc(d.name)}</h1></div>
    <div class="meta">세움 홈플래너 견적 도면<br>출력일: ${today}</div>
  </div>
  <div class="imgs">
    ${planImg ? `<div class="imgbox"><div class="cap">평면도</div><img src="${planImg}"></div>` : ''}
    ${threeImg ? `<div class="imgbox"><div class="cap">3D 투시도</div><img src="${threeImg}"></div>` : ''}
  </div>
  <div class="cols">
    <div style="flex:1.4">
      <h2>공간 구성</h2>
      <table><thead><tr><th>이름</th><th>종류</th><th>크기(mm)</th><th>면적</th></tr></thead>
      <tbody>${roomRows}<tr class="tot"><td colspan="3">합계 (${d.rooms.length}개 공간)</td><td>${totalArea.toFixed(2)} m² (${(totalArea/3.305).toFixed(1)}평)</td></tr></tbody></table>
    </div>
    <div style="flex:1">
      <h2>외장 · 지붕 사양</h2>
      <table class="spec"><tbody>
        <tr><td>외장재</td><td>${exMat}</td></tr>
        <tr><td>외장 색상</td><td>${sw(ex.color)}${ex.color || '-'}</td></tr>
        <tr><td>지붕 형태</td><td>${roofT}</td></tr>
        <tr><td>지붕 색상</td><td>${sw(roof.color)}${roof.color || '-'}</td></tr>
        <tr><td>천장 높이</td><td>${d.ceilingHeight} mm</td></tr>
      </tbody></table>
    </div>
  </div>
  <h2>창호 내역</h2>
  <table><thead><tr><th>종류</th><th>위치(방/벽면)</th><th>크기(mm)</th><th>비고</th></tr></thead><tbody>${openRows}</tbody></table>
  <div class="foot">본 도면은 상담용 참고 자료이며 실제 시공 시 치수·사양은 변경될 수 있습니다. · 세움 홈플래너</div>
  <script>window.onload = function(){ setTimeout(function(){ window.print(); }, 250); };<\/script>
</body></html>`;

  const w = window.open('', '_blank');
  if (!w) { alert('팝업이 차단되었습니다. 팝업을 허용해 주세요.'); return; }
  w.document.open();
  w.document.write(html);
  w.document.close();
}

// ---------------------------------------------------------------------------
function flash(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 1800);
}

// ── 같은 제품의 형태(기본형·ㄱ자형·2층형) ─────────────────────────────
//   3D 화면 위 형태 바(#variant-bar)와 마감재 패널의 '형태 선택'이 함께 씀
function familyOn() {
  const m3 = store.design && store.design.model3d;
  return !!(_viewer && _viewer.compare && m3 && _viewer.compare.family === m3.family);
}
// 형태 바꾸기 — 같은 제품의 다른 형태 템플릿으로 (고른 색 옵션은 그대로 이어감)
function switchVariant(tid) {
  const m3 = store.design.model3d;
  if (!m3) return;
  const nd = instantiateTemplate(tid); if (!nd || !nd.model3d || nd.model3d.variant === m3.variant) return;
  nd.model3d.options = { ...(m3.options || {}) };
  const wasCmp = familyOn();
  store.loadInto(nd);
  if (_editor) _editor.applyInitialView();
  if (_viewer) { _viewer._needCam = true; if (wasCmp) toggleFamilyView(true); }
  flash(`${nd.model3d.variant} — ${nd.name}`);
}
// N가지 형태 나란히 보기 (같은 색) — on 생략 시 토글
function toggleFamilyView(on) {
  if (!_viewer) return;
  const cur = store.design.model3d;
  if (on === undefined) on = !familyOn();
  if (!on || !cur || !cur.family) { _viewer.setCompare(null); }
  else {
    const others = familyVariants(cur.family).filter((v) => v.variant !== cur.variant)
      .map((v) => ({ design: instantiateTemplate(v.id), title: v.variant }));
    _viewer.setCompare(others, '', { sameOptions: true });
    _viewer.compare.family = cur.family;
    flash('같은 색으로 형태만 다르게 나란히 세웠어요 — 해·시간·지붕 걷기도 함께 적용돼요');
  }
  if (_refreshFinish) _refreshFinish();
  syncVariantBar();
}
// 3D 화면 위 형태 바 — 형태가 여러 개인 제품(실물 모델)일 때만
function syncVariantBar() {
  const bar = document.getElementById('variant-bar');
  if (!bar) return;
  const m3 = store.design && store.design.model3d;
  const fam = m3 && m3.family ? familyVariants(m3.family) : [];
  const show = fam.length > 1;   // 3D 화면(stage-3d) 안에 있어 2D 에선 함께 숨겨짐
  bar.classList.toggle('hidden', !show);
  if (!show) return;
  const on = familyOn();
  const key = fam.map((v) => v.id).join('|') + '#' + m3.variant + '#' + on;
  if (bar.dataset.key === key) return;
  bar.dataset.key = key;
  bar.innerHTML = `<span class="vb-lb">형태</span>${fam.map((v) => `<button type="button" class="vb-btn ${v.variant === m3.variant ? 'on' : ''}" data-tid="${esc(v.id)}" title="${esc(v.summary)}">${esc(v.variant)}</button>`).join('')}
    <button type="button" class="vb-btn vb-all ${on ? 'on' : ''}">${on ? '나란히 끄기' : `🏘️ ${fam.length}종 나란히`}</button>`;
  bar.querySelectorAll('.vb-btn[data-tid]').forEach((b) => b.onclick = () => switchVariant(b.dataset.tid));
  bar.querySelector('.vb-all').onclick = () => toggleFamilyView();
}

function esc(s) { return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
