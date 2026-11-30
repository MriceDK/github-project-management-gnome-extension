// Shared data shapes and small helpers (no Shell or GTK imports, so prefs can use them too).
//
// WorkStatus: 'in-progress' | 'in-review' | 'blocked' | 'idle'   (this is also the face sort order)
// CheckState: 'none' | 'success' | 'failure' | 'pending'
// ItemKind:   'issue' | 'pr' | 'draft'

export const UNASSIGNED = 'Unassigned';

export const EMPTY_CHECKS = Object.freeze({state: 'none', total: 0, passed: 0, failed: 0, pending: 0});

/*
 * Colour schemes. STATUS_COLOR and CHECK_COLOR are updated in place by applyPalette(), so every
 * module that imported them sees the current scheme.
 */
export const PALETTES = {
    github: {
        label: 'GitHub',
        status: {'in-progress': '#3fb950', 'in-review': '#a371f7', 'blocked': '#f85149', 'idle': '#6e7681'},
        check: {success: '#3fb950', failure: '#f85149', pending: '#e3b341', none: '#6e7681'},
    },
    pastel: {
        label: 'Pastel',
        status: {'in-progress': '#7ee2a8', 'in-review': '#c9a7ff', 'blocked': '#ff8a80', 'idle': '#9aa4ae'},
        check: {success: '#7ee2a8', failure: '#ff8a80', pending: '#ffd479', none: '#9aa4ae'},
    },
    colorblind: {
        label: 'Colour-blind safe',
        status: {'in-progress': '#56b4e9', 'in-review': '#cc79a7', 'blocked': '#d55e00', 'idle': '#999999'},
        check: {success: '#0072b2', failure: '#d55e00', pending: '#e69f00', none: '#999999'},
    },
    muted: {
        label: 'Muted',
        status: {'in-progress': '#6a9f7a', 'in-review': '#9a86c4', 'blocked': '#c2706a', 'idle': '#7d848c'},
        check: {success: '#6a9f7a', failure: '#c2706a', pending: '#c2a35c', none: '#7d848c'},
    },
};

export const STATUS_COLOR = {...PALETTES.github.status};
export const CHECK_COLOR = {...PALETTES.github.check};

export function applyPalette(name) {
    const p = PALETTES[name] ?? PALETTES.github;
    Object.assign(STATUS_COLOR, p.status);
    Object.assign(CHECK_COLOR, p.check);
}

/** GitHub's project option colours (ProjectV2SingleSelectFieldOptionColor). */
export const COLUMN_COLOR = {
    GRAY: '#6e7681', BLUE: '#388bfd', GREEN: '#3fb950', YELLOW: '#d29922',
    ORANGE: '#db6d28', RED: '#f85149', PINK: '#db61a2', PURPLE: '#a371f7',
};

/** reviewDecision → short text, or null. */
export function reviewText(decision, isDraft = false) {
    if (isDraft)
        return 'draft';
    switch (decision) {
    case 'APPROVED': return 'approved';
    case 'CHANGES_REQUESTED': return 'changes requested';
    case 'REVIEW_REQUIRED': return 'awaiting review';
    default: return null;
    }
}

const STATUS_TEXT = {
    'in-progress': 'In progress',
    'in-review': 'In review',
    'blocked': 'Blocked',
    'idle': 'Nothing active',
};

export const statusText = s => STATUS_TEXT[s] ?? STATUS_TEXT.idle;

export function describeChecks(c) {
    switch (c.state) {
    case 'none': return 'no checks';
    case 'success': return c.total > 0 ? 'all checks passed' : 'checks passed';
    case 'failure': return c.failed > 0 ? `${c.failed} of ${c.total} checks failed` : 'checks failed';
    default: return c.total > 0 ? `checks running ${c.passed}/${c.total}` : 'checks pending';
    }
}

export const itemKey = i => i.url ?? `${i.kind}:${i.ref}:${i.title}`;

/** The item a person touched last. */
export function primaryItem(person) {
    let best = null;
    for (const i of person.items) {
        if (!best || i.updatedAt > best.updatedAt)
            best = i;
    }
    return best;
}

export const personStatus = p => primaryItem(p)?.status ?? 'idle';
export const isUnassigned = p => p.login === UNASSIGNED;

export function activeCount(snapshot) {
    const keys = new Set();
    for (const p of snapshot.people) {
        for (const i of p.items)
            keys.add(itemKey(i));
    }
    return keys.size;
}

export const activePeople = s => s.people.filter(p => !isUnassigned(p) && p.items.length > 0).length;
export const contributors = s => s.people.filter(p => !isUnassigned(p)).length;

/** "just now", "5m ago", "3h ago", "yesterday", "4d ago". */
export function ago(when) {
    if (when === null || when === undefined)
        return '';
    const mins = (Date.now() - when) / 60000;
    if (mins < 1)
        return 'just now';
    if (mins < 60)
        return `${Math.floor(mins)}m ago`;
    if (mins < 24 * 60)
        return `${Math.floor(mins / 60)}h ago`;
    if (mins < 48 * 60)
        return 'yesterday';
    return `${Math.floor(mins / 1440)}d ago`;
}

/** 1h05m or 3m07s. */
export function duration(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    const pad = n => String(n).padStart(2, '0');
    if (s >= 3600)
        return `${Math.floor(s / 3600)}h${pad(Math.floor(s / 60) % 60)}m`;
    return `${Math.floor(s / 60)}m${pad(s % 60)}s`;
}

export const parseDate = s => {
    if (typeof s !== 'string')
        return null;
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
};

export const eqi = (a, b) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase();

// ---------------------------------------------------------------- milestones

/** Whole calendar days from today until `when` (negative when past), or null. */
export function daysUntil(when) {
    if (when === null || when === undefined)
        return null;
    const d = new Date(when);
    const t = new Date();
    return Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) -
        Date.UTC(t.getFullYear(), t.getMonth(), t.getDate())) / 86400000);
}

/**
 * Milestone → 'overdue' | 'current' | 'upcoming', per repository.
 * Current is the next one due (ties included). Without any dated milestone ahead, undated ones that
 * already have closed work count as current.
 */
export function milestonePhases(list) {
    const phases = new Map();
    const byRepo = new Map();
    for (const m of list) {
        const key = m.repo.toLowerCase();
        byRepo.set(key, [...byRepo.get(key) ?? [], m]);
    }
    for (const ms of byRepo.values()) {
        const ahead = ms.filter(m => m.dueOn !== null && daysUntil(m.dueOn) >= 0);
        const next = ahead.length > 0 ? Math.min(...ahead.map(m => daysUntil(m.dueOn))) : null;
        for (const m of ms) {
            const d = daysUntil(m.dueOn);
            if (d !== null && d < 0)
                phases.set(m, 'overdue');
            else if (d !== null && d === next)
                phases.set(m, 'current');
            else if (d === null && next === null && m.done > 0)
                phases.set(m, 'current');
            else
                phases.set(m, 'upcoming');
        }
    }
    return phases;
}
