// ========================================
// 记忆星图 — 观测面板手风琴与窄屏适配
// 桌面端提供静谧胶囊条 + 单浮层展开；窄屏（<=720px）切换全屏观测抽屉
// ========================================

const OBS_PANELS = [
    { id: 'model-panel',       header: 'mp-header' },
    { id: 'intuition-panel',   header: 'intu-header' },
    { id: 'possessions-panel', header: 'poss-header' },
    { id: 'archlog',           header: 'arch-header' },
];

const $ = id => document.getElementById(id);

export const isNarrow = () => window.matchMedia('(max-width: 720px)').matches;

function syncDesktopTabs() {
    document.querySelectorAll('#obs-desktop-tabs .obs-tab').forEach(btn => {
        const panel = $(btn.dataset.panel);
        btn.classList.toggle('active', !!panel && panel.classList.contains('expanded'));
    });
}

function setExclusiveExpanded(targetId) {
    OBS_PANELS.forEach(({ id }) => {
        const el = $(id);
        if (!el) return;
        const shouldOpen = id === targetId && !el.classList.contains('expanded');
        el.classList.toggle('expanded', shouldOpen);
        el.classList.toggle('collapsed', !shouldOpen);
        el.style.bottom = '';
    });
    syncDesktopTabs();
}

export function initMobileUI({ closeModelDetail } = {}) {
    const dock = $('obs-dock');
    const launcher = $('obs-launcher');
    const closeBtn = $('obs-dock-close');

    // Desktop pill tabs: click toggles single active glass card above dock strip
    document.querySelectorAll('#obs-desktop-tabs .obs-tab').forEach(btn => {
        btn.addEventListener('click', e => {
            e.stopPropagation();
            const targetId = btn.dataset.panel;
            setExclusiveExpanded(targetId);
            if (typeof closeModelDetail === 'function') closeModelDetail();
        });
    });

    // Clicking panel headers (mobile accordion or desktop collapse) enforces exclusivity
    OBS_PANELS.forEach(({ id, header }) => {
        const h = $(header);
        if (!h) return;
        h.addEventListener('click', () => {
            const el = $(id);
            if (!el) return;
            const willExpand = el.classList.contains('collapsed');
            OBS_PANELS.forEach(other => {
                const oel = $(other.id);
                if (!oel) return;
                if (other.id === id) {
                    oel.classList.toggle('expanded', willExpand);
                    oel.classList.toggle('collapsed', !willExpand);
                } else {
                    oel.classList.remove('expanded');
                    oel.classList.add('collapsed');
                }
                oel.style.bottom = '';
            });
            syncDesktopTabs();
            if (typeof closeModelDetail === 'function') closeModelDetail();
        });
    });

    function openDock() {
        if (!dock || !isNarrow()) return;
        dock.classList.add('open');
        document.body.classList.add('obs-open');
    }

    function closeDock() {
        if (!dock) return;
        dock.classList.remove('open');
        document.body.classList.remove('obs-open');
        if (typeof closeModelDetail === 'function') closeModelDetail();
    }

    launcher?.addEventListener('click', openDock);
    closeBtn?.addEventListener('click', closeDock);

    window.matchMedia('(max-width: 720px)').addEventListener('change', e => {
        if (!e.matches) {
            closeDock();
            OBS_PANELS.forEach(({ id }) => {
                const el = $(id);
                if (el) el.style.bottom = '';
            });
        }
    });

    return { openDock, closeDock, isOpen: () => !!dock?.classList.contains('open') };
}
