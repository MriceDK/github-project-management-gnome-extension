import {ConfigError} from './api.js';
import {eqi} from './model.js';

/*
 * A view, as stored (JSON) in the "views" GSettings key:
 * {
 *   name: "School project",
 *   account: "school-login",            // gh login; empty = gh's active account
 *   project: {                           // optional board
 *     ownerType: "organization" | "user", owner: "my-org", number: 41,
 *     statusField: "Status", activeStatuses: ["In progress", "In review"], includeDrafts: true
 *   },
 *   repos: {                             // the first repo shows the CI/CD data
 *     names: ["my-org/api"], includePullRequests: true, includeAssignedIssues: true,
 *     commitDays: 14, blockedLabels: ["blocked"]
 *   },
 *   ci: { enabled: true, deployEnvironment: "production" }
 * }
 */

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const strList = (v, fallback) => (Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()) : fallback);
const bool = (v, fallback) => (typeof v === 'boolean' ? v : fallback);

export function normalizeView(v = {}) {
    const p = v.project;
    const r = v.repos;
    const c = v.ci ?? {};
    return {
        name: typeof v.name === 'string' ? v.name : '',
        account: typeof v.account === 'string' && v.account.trim() ? v.account.trim() : null,
        project: p && typeof p === 'object' ? {
            ownerType: (p.ownerType ?? 'organization').toString().trim().toLowerCase(),
            owner: (p.owner ?? '').toString().trim(),
            number: Number.parseInt(p.number, 10) || 0,
            statusField: typeof p.statusField === 'string' && p.statusField.trim() ? p.statusField.trim() : 'Status',
            activeStatuses: strList(p.activeStatuses, ['In Progress', 'In Review', 'Blocked']),
            includeDrafts: bool(p.includeDrafts, true),
        } : null,
        repos: r && typeof r === 'object' ? {
            names: strList(r.names, []),
            includePullRequests: bool(r.includePullRequests, true),
            includeAssignedIssues: bool(r.includeAssignedIssues, true),
            commitDays: clamp(Number.isInteger(r.commitDays) ? r.commitDays : 14, 0, 90),
            blockedLabels: strList(r.blockedLabels, ['blocked']),
        } : null,
        ci: {
            enabled: bool(c.enabled, true),
            deployEnvironment: typeof c.deployEnvironment === 'string' ? c.deployEnvironment.trim() : 'production',
        },
    };
}

/** Views as written in settings. Bad JSON gives an empty list. */
export function readViews(settings) {
    try {
        const v = JSON.parse(settings.get_string('views'));
        return Array.isArray(v) ? v.map(normalizeView) : [];
    } catch {
        return [];
    }
}

export function writeViews(settings, views) {
    settings.set_string('views', JSON.stringify(views.map(normalizeView)));
}

/** The view to show: the active one, else the first. Null if there are no views. */
export function activeView(settings, views = readViews(settings)) {
    const name = settings.get_string('active-view');
    return views.find(v => eqi(v.name, name)) ?? views[0] ?? null;
}

/**
 * Resolves the config used for one refresh: the active view, plus the repo folder's repo in front.
 *
 * @param {string|null} folderRepo  owner/name of the chosen repo folder, if any
 */
export function loadConfig(settings, folderRepo) {
    let view = activeView(settings);
    if (!view) {
        if (!folderRepo)
            throw new ConfigError('Nothing to show yet. Open Settings to pick a repository or a board.');
        view = normalizeView({name: '', repos: {names: []}});
    }
    const cfg = JSON.parse(JSON.stringify(view));

    if (folderRepo) {
        cfg.repos ??= normalizeView({repos: {}}).repos;
        if (!cfg.repos.names.some(n => eqi(n, folderRepo)))
            cfg.repos.names.unshift(folderRepo);
    }

    validate(cfg);
    cfg.pollMinutes = clamp(settings.get_int('poll-minutes'), 1, 24 * 60);
    cfg.myWorkScope = settings.get_string('my-work-scope') === 'all' ? 'all' : 'view';
    return cfg;
}

function validate(cfg) {
    const viewName = cfg.name ? `View "${cfg.name}": ` : '';
    if (!cfg.project && !cfg.repos)
        throw new ConfigError(`${viewName}pick a board or at least one repository in Settings.`);

    const p = cfg.project;
    if (p) {
        if (p.ownerType !== 'organization' && p.ownerType !== 'user')
            throw new ConfigError(`${viewName}the board owner type must be "organization" or "user".`);
        if (!p.owner)
            throw new ConfigError(`${viewName}the board has no owner.`);
        if (p.number <= 0)
            throw new ConfigError(`${viewName}the board number must be the number from its URL.`);
        if (p.activeStatuses.length === 0)
            throw new ConfigError(`${viewName}select at least one active board column.`);
    }

    const r = cfg.repos;
    if (r) {
        if (r.names.length === 0 && !p)
            throw new ConfigError(`${viewName}pick at least one repository.`);
        for (const n of r.names) {
            if (!/^[^/\s]+\/[^/\s]+$/.test(n))
                throw new ConfigError(`${viewName}"${n}" should look like owner/name.`);
        }
    }
}

export const primaryRepo = cfg => cfg.repos?.names[0] ?? null;
