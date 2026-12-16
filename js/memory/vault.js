// ========================================
// 星环藏品 · Starlight Vault Overlay
// 支持星表列表视图与同心轨道星盘视图，共享 MEMORY_API 路由合同
// ========================================
import { MEMORY_API } from './api.js';

const KIND_LABELS = {
    media: '影视书音',
    work_series: '作品系列',
    physical_item: '实体藏品',
    place: '地点集',
    topic: '主题集',
    other: '藏品集',
};

const COVERAGE_LABELS = {
    complete: '完整目录',
    partial: '部分收录',
    unknown: '持续补充中',
};

const STATE_META = {
    owned:       { label: '已入藏', symbol: '◉', cls: 'owned' },
    in_transit:  { label: '归途中', symbol: '◐', cls: 'in_transit' },
    ordered:     { label: '已定下', symbol: '◔', cls: 'ordered' },
    considering: { label: '观望中', symbol: '◌', cls: 'considering' },
    removed:     { label: '已移除', symbol: '◇', cls: 'removed' },
};

let overlayEl = null;
let bodyEl = null;
let titleEl = null;
let subEl = null;
let filtersEl = null;
let modeBtn = null;
let onFragmentClick = null;

let currentCollection = null;
let activeFilter = 'all';
let viewMode = 'list'; // 'list' | 'orbit'
let selectedOrbitItem = null;
const cache = new Map();

function esc(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function authFetchOptions() {
    const token = localStorage.getItem('token');
    return {
        credentials: 'include',
        headers: token ? { 'Authorization': 'Bearer ' + token } : {},
    };
}

function seededAngle(seedStr, index, total) {
    let h = 2166136261;
    const s = String(seedStr || index);
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    const base = (index / Math.max(total, 1)) * Math.PI * 2;
    const jitter = ((Math.abs(h) % 1000) / 1000 - 0.5) * 0.28;
    return base + jitter - Math.PI / 2;
}

export function initVault({ onOpenFragment } = {}) {
    overlayEl = document.getElementById('vault-overlay');
    if (!overlayEl) return;
    bodyEl = document.getElementById('vault-body');
    titleEl = document.getElementById('vault-title');
    subEl = document.getElementById('vault-sub');
    filtersEl = document.getElementById('vault-filters');
    modeBtn = document.getElementById('vault-mode-btn');
    onFragmentClick = typeof onOpenFragment === 'function' ? onOpenFragment : null;

    document.getElementById('vault-close')?.addEventListener('click', closeVault);
    overlayEl.addEventListener('click', e => {
        if (e.target === overlayEl) closeVault();
    });
    modeBtn?.addEventListener('click', () => {
        viewMode = viewMode === 'list' ? 'orbit' : 'list';
        modeBtn.textContent = viewMode === 'list' ? '◎ 轨道' : '☰ 星表';
        renderBody();
    });
}

export function isVaultOpen() {
    return !!overlayEl && overlayEl.classList.contains('show');
}

export function closeVault() {
    overlayEl?.classList.remove('show');
}

export async function openVault(conOrId) {
    if (!overlayEl) return;
    const summary = typeof conOrId === 'object' && conOrId ? conOrId.collection : null;
    const rawId = summary?.id || (typeof conOrId === 'object' ? String(conOrId.id || '').replace(/^e/, '') : conOrId);
    if (!rawId) return;

    activeFilter = 'all';
    selectedOrbitItem = null;
    overlayEl.classList.add('show');
    if (titleEl) titleEl.textContent = summary?.name || (typeof conOrId === 'object' ? conOrId.label : '星环藏品');
    if (subEl) subEl.innerHTML = '<span class="vault-badge">正在观测星环目录…</span>';
    if (bodyEl) bodyEl.innerHTML = '<div class="vault-empty">加载星环目录中…</div>';

    try {
        const resp = await fetch(MEMORY_API.collection(rawId), authFetchOptions());
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const data = await resp.json();
        const col = data.collection || data;
        cache.set(String(rawId), col);
        currentCollection = col;
        renderHeader();
        renderFilters();
        renderBody();
    } catch (err) {
        if (cache.has(String(rawId))) {
            currentCollection = cache.get(String(rawId));
            renderHeader();
            renderFilters();
            renderBody();
            return;
        }
        if (bodyEl) bodyEl.innerHTML = `<div class="vault-empty">暂未能读取星环藏品目录（${esc(err.message)}）</div>`;
    }
}

function renderHeader() {
    if (!currentCollection) return;
    const col = currentCollection;
    if (titleEl) titleEl.textContent = col.name || '星环藏品';
    const badges = [];
    badges.push(`<span class="vault-badge kind">${esc(KIND_LABELS[col.collection_kind] || col.collection_kind)}</span>`);
    badges.push(`<span class="vault-badge cov-${esc(col.coverage_state || 'unknown')}">${esc(COVERAGE_LABELS[col.coverage_state] || '持续补充中')}</span>`);
    if (col.reported_scale) badges.push(`<span class="vault-badge scale">规模 · ${esc(col.reported_scale)}</span>`);
    badges.push(`<span class="vault-badge total">在册 ${col.active_count || 0} 件</span>`);
    if (subEl) subEl.innerHTML = badges.join('');
    if (modeBtn) modeBtn.textContent = viewMode === 'list' ? '◎ 轨道' : '☰ 星表';
}

function renderFilters() {
    if (!filtersEl || !currentCollection) return;
    const c = currentCollection.counts || {};
    const specs = [
        { key: 'all', label: '全部', symbol: '✦', count: currentCollection.active_count || 0 },
        { key: 'owned', label: STATE_META.owned.label, symbol: STATE_META.owned.symbol, count: c.owned || 0 },
        { key: 'in_transit', label: STATE_META.in_transit.label, symbol: STATE_META.in_transit.symbol, count: c.in_transit || 0 },
        { key: 'ordered', label: STATE_META.ordered.label, symbol: STATE_META.ordered.symbol, count: c.ordered || 0 },
        { key: 'considering', label: STATE_META.considering.label, symbol: STATE_META.considering.symbol, count: c.considering || 0 },
    ];
    filtersEl.innerHTML = specs.map(s => `
        <button class="vault-filter-pill${activeFilter === s.key ? ' active' : ''}" data-state="${s.key}">
            <span>${s.symbol}</span>
            <span>${s.label}</span>
            <span class="vfp-count">${s.count}</span>
        </button>
    `).join('');
    filtersEl.querySelectorAll('.vault-filter-pill').forEach(btn => {
        btn.addEventListener('click', () => {
            activeFilter = btn.dataset.state || 'all';
            selectedOrbitItem = null;
            renderFilters();
            renderBody();
        });
    });
}

function renderBody() {
    if (!bodyEl || !currentCollection) return;
    if (viewMode === 'orbit') renderOrbitView();
    else renderListView();
}

function renderListView() {
    const members = currentCollection.members || [];
    const activeMembers = members.filter(m => m.state !== 'removed' && (activeFilter === 'all' || m.state === activeFilter));
    const removedMembers = members.filter(m => m.state === 'removed');

    if (!activeMembers.length && (!removedMembers.length || activeFilter !== 'all')) {
        bodyEl.innerHTML = '<div class="vault-empty">当前筛选相态下还没有藏品记录。</div>';
        return;
    }

    let html = '<div class="vault-grid">';
    activeMembers.forEach((item, idx) => {
        const meta = STATE_META[item.state] || STATE_META.owned;
        const sub = [item.creator, item.format_edition].filter(Boolean).join(' · ');
        const qty = Number(item.quantity || 1) > 1 ? ` ×${item.quantity}` : '';
        const events = Array.isArray(item.events) ? item.events : [];
        const frags = Array.isArray(item.source_fragment_ids) ? item.source_fragment_ids : [];
        html += `
            <div class="vault-card" data-idx="${idx}">
                <div class="vc-head">
                    <div class="vc-title">${esc(item.work_title)}${qty ? `<span class="vc-qty">${esc(qty)}</span>` : ''}</div>
                    <span class="vc-state ${meta.cls}">${meta.symbol} ${meta.label}</span>
                </div>
                ${sub ? `<div class="vc-sub">${esc(sub)}</div>` : ''}
                ${item.notes ? `<div class="vc-note">${esc(item.notes)}</div>` : ''}
                <div class="vc-foot">
                    <span>${item.observed_at ? '记录于 ' + esc(String(item.observed_at).slice(0, 10)) : '时间待考'}</span>
                    ${events.length ? `<span class="vc-hist-toggle">轨迹 ${events.length}</span>` : ''}
                </div>
                ${(events.length || frags.length) ? `
                    <div class="vc-drawer">
                        ${events.length ? `<div class="vc-timeline">${events.map(ev => `
                            <div class="vc-ev">
                                <span class="vc-ev-flow">${ev.from_state ? esc((STATE_META[ev.from_state]?.label || ev.from_state) + ' → ') : ''}${esc(STATE_META[ev.to_state]?.label || ev.to_state)}</span>
                                <span class="vc-ev-date">${esc(String(ev.observed_at || '').slice(0, 10) || (ev.created_at ? new Date(ev.created_at).toISOString().slice(0, 10) : ''))}</span>
                            </div>
                        `).join('')}</div>` : ''}
                        ${frags.length ? `<div class="vc-frags">${frags.slice(0, 6).map(fid =>
                            `<button type="button" class="vc-frag-btn" data-fid="${esc(fid)}">✦ 碎片 #${esc(fid)}</button>`
                        ).join('')}</div>` : ''}
                    </div>
                ` : ''}
            </div>
        `;
    });
    html += '</div>';

    if (removedMembers.length && activeFilter === 'all') {
        html += `
            <details class="vault-removed-fold">
                <summary>已移除 / 转让档案（${removedMembers.length} 件）</summary>
                <div class="vault-removed-list">
                    ${removedMembers.map(item => `
                        <div class="vault-removed-row">
                            <span>${esc(item.work_title)}</span>
                            <span class="vrr-sub">${esc([item.creator, item.observed_at ? String(item.observed_at).slice(0, 10) : ''].filter(Boolean).join(' · '))}</span>
                        </div>
                    `).join('')}
                </div>
            </details>
        `;
    }

    bodyEl.innerHTML = html;
    bodyEl.querySelectorAll('.vault-card').forEach(card => {
        card.addEventListener('click', e => {
            if (e.target.closest('.vc-frag-btn')) return;
            card.classList.toggle('open');
        });
    });
    bodyEl.querySelectorAll('.vc-frag-btn').forEach(btn => {
        btn.addEventListener('click', e => {
            e.stopPropagation();
            const fid = Number(btn.dataset.fid);
            if (fid && onFragmentClick) {
                closeVault();
                onFragmentClick(fid);
            }
        });
    });
}

function renderOrbitView() {
    const members = (currentCollection.members || []).filter(m =>
        m.state !== 'removed' && (activeFilter === 'all' || m.state === activeFilter),
    );
    if (!members.length) {
        bodyEl.innerHTML = '<div class="vault-empty">当前轨道上还没有藏品。</div>';
        return;
    }

    const inner = members.filter(m => m.state === 'owned');
    const middle = members.filter(m => m.state === 'in_transit' || m.state === 'ordered');
    const outer = members.filter(m => m.state === 'considering');
    const rings = [
        { items: inner, r: 78, color: 'rgba(255,213,128,0.88)', ringColor: 'rgba(255,213,128,0.22)', label: '已入藏' },
        { items: middle, r: 132, color: 'rgba(138,196,255,0.88)', ringColor: 'rgba(138,196,255,0.20)', label: '归途 / 已定' },
        { items: outer, r: 184, color: 'rgba(184,169,255,0.85)', ringColor: 'rgba(184,169,255,0.18)', label: '观望' },
    ];

    const nodes = [];
    rings.forEach(ring => {
        ring.items.forEach((item, idx) => {
            const ang = seededAngle(item.work_title, idx, ring.items.length);
            nodes.push({
                item,
                x: Math.cos(ang) * ring.r,
                y: Math.sin(ang) * ring.r * 0.78,
                color: ring.color,
            });
        });
    });

    const active = selectedOrbitItem || nodes[0]?.item;
    const svg = `
        <div class="vault-orbit-wrap">
            <svg class="vault-orbit-svg" viewBox="-240 -190 480 380" role="img" aria-label="藏品星轨视图">
                <defs>
                    <radialGradient id="vaultCoreGlow">
                        <stop offset="0%" stop-color="rgba(255,213,128,0.55)" />
                        <stop offset="60%" stop-color="rgba(255,213,128,0.12)" />
                        <stop offset="100%" stop-color="transparent" />
                    </radialGradient>
                </defs>
                <circle cx="0" cy="0" r="36" fill="url(#vaultCoreGlow)" />
                <circle cx="0" cy="0" r="5" fill="#ffd580" />
                <text x="0" y="18" text-anchor="middle" class="vo-core-label">${esc((currentCollection.name || '').slice(0, 14))}</text>
                ${rings.map(r => `
                    <ellipse cx="0" cy="0" rx="${r.r}" ry="${Math.round(r.r * 0.78)}"
                        fill="none" stroke="${r.ringColor}" stroke-width="1" stroke-dasharray="3 5" />
                `).join('')}
                ${nodes.map((n, i) => {
                    const isSel = active && active.item_id === n.item.item_id;
                    const shortTitle = n.item.work_title.length > 9 ? n.item.work_title.slice(0, 9) + '…' : n.item.work_title;
                    return `
                        <g class="vo-node${isSel ? ' selected' : ''}" data-nidx="${i}" transform="translate(${n.x.toFixed(1)},${n.y.toFixed(1)})">
                            <circle r="${isSel ? 12 : 9}" fill="transparent" />
                            ${isSel ? `<circle r="8.5" fill="none" stroke="${n.color}" stroke-width="1" opacity="0.55" />` : ''}
                            <circle r="${isSel ? 4.5 : 3.4}" fill="${n.color}" />
                            <text y="14" text-anchor="middle" class="vo-node-label">${esc(shortTitle)}</text>
                        </g>
                    `;
                }).join('')}
            </svg>
            ${active ? renderOrbitDetail(active) : ''}
        </div>
    `;

    bodyEl.innerHTML = svg;
    bodyEl.querySelectorAll('.vo-node').forEach(nodeEl => {
        nodeEl.addEventListener('click', () => {
            const idx = Number(nodeEl.dataset.nidx);
            if (nodes[idx]) {
                selectedOrbitItem = nodes[idx].item;
                renderOrbitView();
            }
        });
    });
    bodyEl.querySelectorAll('.vc-frag-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const fid = Number(btn.dataset.fid);
            if (fid && onFragmentClick) {
                closeVault();
                onFragmentClick(fid);
            }
        });
    });
}

function renderOrbitDetail(item) {
    const meta = STATE_META[item.state] || STATE_META.owned;
    const sub = [item.creator, item.format_edition].filter(Boolean).join(' · ');
    const frags = Array.isArray(item.source_fragment_ids) ? item.source_fragment_ids : [];
    return `
        <div class="vault-orbit-inspector">
            <div class="voi-top">
                <span class="voi-title">${esc(item.work_title)}</span>
                <span class="vc-state ${meta.cls}">${meta.symbol} ${meta.label}</span>
            </div>
            ${sub ? `<div class="voi-sub">${esc(sub)}</div>` : ''}
            <div class="voi-meta">
                <span>${item.observed_at ? '记录于 ' + esc(String(item.observed_at).slice(0, 10)) : ''}</span>
                ${Number(item.quantity || 1) > 1 ? `<span>数量 ×${item.quantity}</span>` : ''}
            </div>
            ${frags.length ? `<div class="vc-frags">${frags.slice(0, 4).map(fid =>
                `<button type="button" class="vc-frag-btn" data-fid="${esc(fid)}">✦ 查看碎片 #${esc(fid)}</button>`
            ).join('')}</div>` : ''}
        </div>
    `;
}
