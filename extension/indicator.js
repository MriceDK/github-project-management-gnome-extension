// The top-bar button (GhTray's "pill") and its dropdown (GhTray's "flyout").

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Api, isCancelled, newSession} from './lib/api.js';
import {AvatarCache} from './lib/avatars.js';
import {GitHubClient, newTracker} from './lib/client.js';
import {activeView, loadConfig, readViews} from './lib/config.js';
import {
    CHECK_COLOR, STATUS_COLOR, activeCount, activePeople, ago, applyPalette, contributors, daysUntil, describeChecks,
    duration, eqi, isUnassigned, milestonePhases, personStatus, primaryItem, reviewText, statusText,
} from './lib/model.js';
import {detectRepoFolder} from './lib/repoFolder.js';
import * as W from './widgets.js';

const CHANGE_CHECK_SECONDS = 15;
const FACE_ROWS = 3;      // people are sorted active-first, so idle ones get cut first
const MAX_CARD_EXTRAS = 3;
const MAX_MINE = 6;
const MAX_REVIEWS = 4;
const MAX_MS_NOW = 3;           // milestone cards under "Now"
const MAX_MS_UPCOMING = 5;
const MAX_MS_OPEN = 10;         // open items in the milestone detail
const MAX_MS_CLOSED = 4;
const MAX_MS_COMMITS = 25;
const MS_DETAIL_TTL_MS = 2 * 60 * 1000;

// Per density: face size in the dropdown, the width one face takes in a row, and the popup's side padding.
const DENSITY = {
    comfortable: {face: 38, faceCell: 50, padding: 24},
    compact: {face: 30, faceCell: 38, padding: 16},
};

const MENU_KEYS = new Set([
    'popup-layout', 'popup-density', 'popup-width',
    'show-my-work', 'show-team', 'show-reviews', 'show-overview', 'show-ci', 'show-milestones',
]);

const capitalise = s => (s ? s[0].toUpperCase() + s.slice(1) : s);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export const Indicator = GObject.registerClass(
class GhTrayIndicator extends PanelMenu.Button {
    _init(ext) {
        super._init(0.5, 'GhTray', false);
        this._ext = ext;
        this._settings = ext.getSettings();
        this._gicon = Gio.icon_new_for_string(`${ext.path}/icons/ghtray-symbolic.svg`);

        this._cancellable = new Gio.Cancellable();
        this._session = newSession();
        this._avatars = new AvatarCache(this._session, this._cancellable, () => this._renderAll());

        this._last = null;          // last snapshot
        this._error = null;         // message shown over (or instead of) the data
        this._folder = null;        // detected repo folder
        this._busy = false;
        this._queued = false;
        this._checking = false;
        this._generation = 0;       // bumps when the view changes, so late results get dropped
        this._client = null;
        this._tracker = newTracker();
        this._trackerKey = null;
        this._lastCi = null;        // notification memory (null = first poll only seeds it)
        this._knownReviews = null;
        this._knownMine = null;     // url → {reviewDecision, checks} of "my work" items
        this._selected = null;      // login whose card is shown
        this._tab = 'team';         // dropdown tab (tabs layout)
        this._msSel = null;         // {repo, number} of the milestone whose detail is shown
        this._msCache = new Map();  // "repo#number" → {data, at, loading, error}
        this._sources = new Set();  // GLib source ids
        this._pollId = 0;
        this._debounceId = 0;
        this._dndId = 0;
        this._headMonitor = null;
        this._headPath = null;

        applyPalette(this._settings.get_string('color-scheme'));
        this._buildPanel();
        this._buildMenu();

        this._settingsId = this._settings.connect('changed', (_s, key) => this._onSettingChanged(key));
        this.connect('destroy', () => this._cleanup());

        this._startPoll();
        this._scheduleDndEnd();
        this._addTimer(CHANGE_CHECK_SECONDS, () => {
            this._checkForChanges();
            return GLib.SOURCE_CONTINUE;
        });

        this._renderAll();
        this._refresh();
    }

    // ================================================================ lifecycle

    _addTimer(seconds, fn) {
        const id = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            const keep = fn();
            if (keep === GLib.SOURCE_REMOVE)
                this._sources.delete(id);
            return keep;
        });
        this._sources.add(id);
        return id;
    }

    /** Runs `fn` once from the main loop, e.g. to rebuild widgets outside their own signal handler. */
    _later(fn) {
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._sources.delete(id);
            if (!this._destroyed)
                fn();
            return GLib.SOURCE_REMOVE;
        });
        this._sources.add(id);
    }

    _removeTimer(id) {
        if (id && this._sources.delete(id))
            GLib.source_remove(id);
    }

    _startPoll() {
        this._removeTimer(this._pollId);
        this._pollId = this._addTimer(this._settings.get_int('poll-minutes') * 60, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _debounce() {
        this._removeTimer(this._debounceId);
        this._debounceId = this._addTimer(1, () => {
            this._debounceId = 0;
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    _cleanup() {
        this._destroyed = true;
        this._cancellable.cancel();
        for (const id of this._sources)
            GLib.source_remove(id);
        this._sources.clear();
        if (this._settingsId)
            this._settings.disconnect(this._settingsId);
        this._settingsId = 0;
        this._headMonitor?.cancel();
        this._headMonitor = null;
        W.hideTooltip();
        this._avatars.destroy();
        this._session.abort();
    }

    _onSettingChanged(key) {
        switch (key) {
        case 'views':
        case 'active-view':
        case 'repo-folder':
            this._resetView(key === 'active-view');
            this._debounce();
            break;
        case 'poll-minutes':
            this._startPoll();
            break;
        case 'my-work-scope':
            this._knownMine = null;
            this._debounce();
            break;
        case 'panel-faces':
        case 'panel-style':
        case 'panel-review-badge':
            this._renderPanel();
            break;
        case 'color-scheme':
            applyPalette(this._settings.get_string('color-scheme'));
            this._renderAll();
            break;
        case 'dnd-until':
            this._scheduleDndEnd();
            this._renderPanel();
            this._updateDndItems();
            break;
        default:
            if (MENU_KEYS.has(key) && this.menu.isOpen)
                this._renderMenu();
        }
    }

    /** Different sources: forget notification memory so we don't announce what was already there. */
    _resetView(clearData) {
        this._generation++;
        this._lastCi = null;
        this._knownReviews = null;
        this._knownMine = null;
        this._client = null;
        this._msSel = null;
        this._msCache.clear();
        if (clearData) {
            this._last = null; // don't keep showing the other view's faces while loading
            this._error = null;
            this._renderAll();
        }
    }

    // ================================================================ refresh

    async _refresh() {
        if (this._busy) {
            this._queued = true;
            return;
        }
        this._busy = true;
        const generation = this._generation;
        try {
            const folderSetting = this._settings.get_string('repo-folder');
            this._folder = await detectRepoFolder(folderSetting);
            this._watchHead();
            const folderWarning = folderSetting && !this._folder
                ? `${GLib.path_get_basename(folderSetting)} has no GitHub 'origin' remote.`
                : null;

            const cfg = loadConfig(this._settings, this._folder?.repo ?? null);
            const api = new Api({account: cfg.account, session: this._session, cancellable: this._cancellable});
            const client = new GitHubClient(cfg, api);
            const snap = await client.fetch(this._folder);
            if (this._destroyed)
                return;
            if (generation !== this._generation) {
                this._queued = true; // the view changed while loading: fetch again
                return;
            }

            this._client = client;
            const key = JSON.stringify([cfg.name, cfg.account, cfg.project?.owner, cfg.project?.number, cfg.repos?.names]);
            if (key !== this._trackerKey) {
                this._tracker = newTracker(); // the next check only records state
                this._trackerKey = key;
            }
            this._notify(cfg, snap);
            this._last = snap;

            // Partial failures (one repo or the board unreachable) show as a warning over the data that did load.
            const problems = [folderWarning, ...snap.warnings].filter(Boolean);
            this._error = problems.length === 0 ? null
                : problems.length === 1 ? problems[0]
                    : `${problems[0]} (+${problems.length - 1} more)`;
        } catch (e) {
            if (isCancelled(e) || this._destroyed)
                return;
            if (generation === this._generation)
                this._error = e.name === 'GitHubError' || e.name === 'ConfigError' ? e.message : `Unexpected error: ${e.message}`;
            if (e.name !== 'GitHubError' && e.name !== 'ConfigError')
                console.error(e);
        } finally {
            this._busy = false;
            if (!this._destroyed) {
                this._renderAll();
                if (this._queued) {
                    this._queued = false;
                    this._refresh();
                }
            }
        }
    }

    /** Every 15 s: ask GitHub (cheaply) whether anything changed, and only then do a full refresh. */
    async _checkForChanges() {
        if (this._busy || this._checking || !this._client)
            return;
        this._checking = true;
        try {
            if (await this._client.hasChanges(this._tracker) && !this._destroyed)
                await this._refresh();
        } catch (e) {
            if (!isCancelled(e))
                console.debug(`ghtray: change check failed: ${e.message}`);
        } finally {
            this._checking = false;
        }
    }

    /** Refresh soon after `git checkout` in the repo folder, so "your branch" follows along. */
    _watchHead() {
        const path = this._folder ? GLib.build_filenamev([this._folder.folder, '.git', 'HEAD']) : null;
        if (path === this._headPath)
            return;
        this._headMonitor?.cancel();
        this._headMonitor = null;
        this._headPath = path;
        if (!path || !GLib.file_test(path, GLib.FileTest.EXISTS))
            return; // worktrees (.git file) just refresh on the poll
        try {
            this._headMonitor = Gio.File.new_for_path(path).monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._headMonitor.connect('changed', () => this._debounce());
        } catch {
            this._headMonitor = null;
        }
    }

    // ================================================================ notifications

    _notify(cfg, snap) {
        const ci = snap.ci;
        if (ci) {
            const prev = this._lastCi;
            if (this._settings.get_boolean('notify-main-failed') && prev && prev.repo === ci.repo &&
                prev.mainState !== 'failure' && ci.mainState === 'failure') {
                const who = ci.mainAuthor ? ` by ${ci.mainAuthor}` : '';
                const failedRun = ci.runs.find(r => r.branch === ci.defaultBranch && r.state === 'failure');
                this._toast(`${ci.repo}: ${ci.defaultBranch} is failing`,
                    `${(ci.mainSha ?? '').slice(0, 7)}${who}: ${ci.mainHeadline ?? ''}`,
                    failedRun?.url ?? ci.actionsUrl, true);
            }
            if (this._settings.get_boolean('notify-main-fixed') && prev && prev.repo === ci.repo &&
                prev.mainState === 'failure' && ci.mainState === 'success') {
                this._toast(`${ci.repo}: ${ci.defaultBranch} is green again`,
                    `${(ci.mainSha ?? '').slice(0, 7)}${ci.mainAuthor ? ` by ${ci.mainAuthor}` : ''}: ${ci.mainHeadline ?? ''}`,
                    ci.actionsUrl, false);
            }
            this._lastCi = ci;
        }

        if (snap.mine)
            this._notifyMine(snap.mine.items);

        const current = new Set(snap.reviews.map(r => r.url));
        if (this._knownReviews && this._settings.get_boolean('notify-review-requested')) {
            const fresh = snap.reviews.filter(r => !this._knownReviews.has(r.url));
            if (fresh.length === 1) {
                const r = fresh[0];
                this._toast('Review requested', `${r.repo}#${r.number} ${r.title}${r.author ? ` (by ${r.author})` : ''}`, r.url, false);
            } else if (fresh.length > 1) {
                this._toast(`${fresh.length} new review requests`,
                    fresh.slice(0, 3).map(r => `${r.repo}#${r.number} ${r.title}`).join('\n'),
                    'https://github.com/pulls/review-requested', false);
            }
        }
        this._knownReviews = current;
    }

    /** Assigned to you, your PR approved / changes requested, your PR's checks failed. */
    _notifyMine(items) {
        const prev = this._knownMine;
        this._knownMine = new Map(items.map(i => [i.url, {reviewDecision: i.reviewDecision, checks: i.checks.state}]));
        if (!prev)
            return; // first load only records what's there

        const ref = i => `${i.repo}#${i.number}`;
        const announce = (list, one, many, fallbackUrl, urgent = false) => {
            if (list.length === 1)
                this._toast(one(list[0]), `${ref(list[0])} ${list[0].title}`, list[0].url, urgent);
            else if (list.length > 1)
                this._toast(many(list.length), list.slice(0, 3).map(i => `${ref(i)} ${i.title}`).join('\n'), fallbackUrl, urgent);
        };

        if (this._settings.get_boolean('notify-assigned')) {
            const fresh = items.filter(i => i.role === 'assignee' && !prev.has(i.url));
            announce(fresh,
                i => `${i.kind === 'pr' ? 'Pull request' : 'Issue'} assigned to you`,
                n => `${n} items assigned to you`,
                'https://github.com/issues/assigned');
        }

        const changed = items.filter(i => i.kind === 'pr' && prev.has(i.url));
        if (this._settings.get_boolean('notify-my-pr-review')) {
            for (const decision of ['APPROVED', 'CHANGES_REQUESTED']) {
                const list = changed.filter(i => i.reviewDecision === decision && prev.get(i.url).reviewDecision !== decision);
                const what = decision === 'APPROVED' ? 'approved' : 'changes requested';
                announce(list,
                    () => `Your pull request: ${what}`,
                    n => `${n} of your pull requests: ${what}`,
                    'https://github.com/pulls');
            }
        }
        if (this._settings.get_boolean('notify-my-pr-checks')) {
            const failed = changed.filter(i => i.checks.state === 'failure' && prev.get(i.url).checks !== 'failure');
            announce(failed,
                () => 'Checks failed on your pull request',
                n => `Checks failed on ${n} of your pull requests`,
                'https://github.com/pulls',
                true);
        }
    }

    // ---------------------------------------------------------------- do not disturb

    /** dnd-until: 0 = off, -1 = until turned off, else Unix seconds. */
    _dndActive() {
        const until = this._settings.get_int64('dnd-until');
        return until === -1 || until > Math.floor(Date.now() / 1000);
    }

    _setDnd(until) {
        this._settings.set_int64('dnd-until', until);
    }

    _scheduleDndEnd() {
        this._removeTimer(this._dndId);
        this._dndId = 0;
        const until = this._settings.get_int64('dnd-until');
        if (until <= 0)
            return;
        const left = until - Math.floor(Date.now() / 1000);
        if (left <= 0) {
            this._setDnd(0); // expired while we weren't looking
            return;
        }
        this._dndId = this._addTimer(left, () => {
            this._dndId = 0;
            this._setDnd(0);
            return GLib.SOURCE_REMOVE;
        });
    }

    _toast(title, body, url, urgent) {
        if (this._dndActive())
            return; // the memory above is still updated, so nothing piles up for later
        const source = this._ext.getNotificationSource(this._gicon);
        const n = new MessageTray.Notification({
            source,
            title,
            body,
            urgency: urgent ? MessageTray.Urgency.HIGH : MessageTray.Urgency.NORMAL,
        });
        if (url)
            n.connect('activated', () => this._open(url));
        source.addNotification(n);
    }

    // ================================================================ actions

    _open(url) {
        if (!url)
            return;
        this.menu.close();
        try {
            Gio.AppInfo.launch_default_for_uri(url, global.create_app_launch_context(0, -1));
        } catch (e) {
            console.error(`ghtray: could not open ${url}: ${e.message}`);
        }
    }

    _openPrefs() {
        this.menu.close();
        this._ext.openPreferences();
    }

    // ================================================================ panel

    _buildPanel() {
        this._panelBox = new St.BoxLayout({style_class: 'panel-status-menu-box ghtray-panel'});
        this.add_child(this._panelBox);
    }

    _renderAll() {
        if (this._destroyed)
            return;
        this._renderPanel();
        if (this.menu.isOpen)
            this._renderMenu();
    }

    _renderPanel() {
        const box = this._panelBox;
        box.destroy_all_children();
        const s = this._last;
        const icon = () => new St.Icon({gicon: this._gicon, style_class: 'system-status-icon'});

        if (!s) {
            box.add_child(icon());
            box.add_child(W.label(this._error ? '!' : '…', {bold: true}));
            this._addPanelExtras(box, null);
            return;
        }

        const style = this._settings.get_string('panel-style');
        const ciDot = () => (s.ci ? W.dotWidget(CHECK_COLOR[s.ci.mainState], 8) : null);
        const add = w => w && box.add_child(w);

        switch (style) {
        case 'compact':
            add(icon());
            add(W.label(String(activeCount(s)), {bold: true}));
            add(ciDot());
            break;
        case 'text': {
            const n = activeCount(s);
            add(W.label(`${n} active`, {bold: true}));
            if (s.ci)
                add(W.label(`· ${s.ci.defaultBranch}`, {muted: true}));
            add(ciDot());
            break;
        }
        case 'minimal':
            add(ciDot() ?? icon());
            break;
        default:
            this._renderPanelFaces(box, s);
            add(W.label(String(activeCount(s)), {bold: true}));
            add(ciDot());
        }
        this._addPanelExtras(box, s);
    }

    /** Review badge, do-not-disturb and warning icons, after whichever style. */
    _addPanelExtras(box, s) {
        if (s && this._settings.get_boolean('panel-review-badge') && s.reviews.length > 0)
            box.add_child(W.badge(s.reviews.length, STATUS_COLOR['in-review']));
        if (this._dndActive()) {
            box.add_child(new St.Icon({
                icon_name: 'notifications-disabled-symbolic',
                style_class: 'system-status-icon ghtray-panel-dnd',
            }));
        }
        if (this._error)
            box.add_child(new St.Icon({icon_name: 'dialog-warning-symbolic', style_class: 'system-status-icon ghtray-panel-warning'}));
    }

    _renderPanelFaces(box, s) {
        const max = this._settings.get_int('panel-faces');
        if (max > 0) {
            let shown = s.people.filter(p => !isUnassigned(p) && p.items.length > 0);
            if (shown.length === 0)
                shown = s.people.filter(p => !isUnassigned(p));
            const faces = new St.BoxLayout({style_class: 'ghtray-panel-faces', y_align: Clutter.ActorAlign.CENTER});
            for (const p of shown.slice(0, max))
                faces.add_child(W.face(p, 18, this._avatars));
            if (faces.get_n_children() > 0)
                box.add_child(faces);
            else
                faces.destroy();
        }
        if (box.get_n_children() === 0)
            box.add_child(new St.Icon({gicon: this._gicon, style_class: 'system-status-icon'}));
    }

    // ================================================================ menu

    _buildMenu() {
        this.menu.box.add_style_class_name('ghtray-menu');

        // Plain widgets, not a menu item: a non-reactive menu item would style everything inside as insensitive.
        this._content = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'ghtray-popup'});
        this.menu.box.add_child(this._content);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._dndSwitch = new PopupMenu.PopupSwitchMenuItem('Do not disturb', this._dndActive());
        this._dndSwitch.connect('toggled', (_item, on) => this._setDnd(on ? -1 : 0));
        this.menu.addMenuItem(this._dndSwitch);
        this._snoozeMenu = new PopupMenu.PopupSubMenuMenuItem('Pause notifications for…');
        const now = () => Math.floor(Date.now() / 1000);
        this._snoozeMenu.menu.addAction('1 hour', () => this._setDnd(now() + 3600));
        this._snoozeMenu.menu.addAction('4 hours', () => this._setDnd(now() + 4 * 3600));
        this._snoozeMenu.menu.addAction('Until tomorrow 09:00', () => {
            const t = GLib.DateTime.new_now_local().add_days(1);
            this._setDnd(GLib.DateTime.new_local(t.get_year(), t.get_month(), t.get_day_of_month(), 9, 0, 0).to_unix());
        });
        this.menu.addMenuItem(this._snoozeMenu);

        this._viewMenu = new PopupMenu.PopupSubMenuMenuItem('View');
        this.menu.addMenuItem(this._viewMenu);
        this._openItem = this.menu.addAction('Open in browser', () => this._open(this._last?.boardUrl));
        this._folderItem = this.menu.addAction('Forget repo folder', () => this._settings.set_string('repo-folder', ''));
        this.menu.addAction('Settings…', () => this._openPrefs());

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this._renderMenu();
                this._updateMenuItems();
            }
        });
    }

    _updateDndItems() {
        if (!this._dndSwitch)
            return;
        const on = this._dndActive();
        this._dndSwitch.setToggleState(on);
        const until = this._settings.get_int64('dnd-until');
        this._dndSwitch.label.text = on && until > 0
            ? `Do not disturb · until ${GLib.DateTime.new_from_unix_local(until).format('%a %H:%M')}`
            : 'Do not disturb';
        this._snoozeMenu.visible = !on;
    }

    _updateMenuItems() {
        this._updateDndItems();

        // views
        this._viewMenu.menu.removeAll();
        const views = readViews(this._settings);
        const active = activeView(this._settings, views);
        this._viewMenu.visible = views.length > 1;
        this._viewMenu.label.text = active ? `View: ${active.name}` : 'View';
        for (const v of views) {
            const item = new PopupMenu.PopupMenuItem(v.name || '(unnamed)');
            item.setOrnament(v === active ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
            item.connect('activate', () => {
                if (v !== active)
                    this._settings.set_string('active-view', v.name);
            });
            this._viewMenu.menu.addMenuItem(item);
        }

        const url = this._last?.boardUrl;
        this._openItem.visible = !!url;
        this._openItem.label.text = url?.includes('/projects/') ? 'Open project in browser' : 'Open repository in browser';

        const folder = this._settings.get_string('repo-folder');
        this._folderItem.visible = !!folder;
        if (folder) {
            const clip = (t, n) => t.length > n ? `${t.slice(0, n - 1)}…` : t;
            const branch = this._folder?.branch ? ` (${clip(this._folder.branch, 24)})` : '';
            const label = [GLib.path_get_basename(folder), branch].filter(Boolean).join(' ');
            this._folderItem.label.text = `Forget repo folder ${clip(label, 24)}`;
        }
    }

    _renderMenu() {
        const c = this._content;
        c.destroy_all_children();
        const s = this._last;

        // ---- look: width and density
        const densityName = this._settings.get_string('popup-density');
        const density = DENSITY[densityName] ?? DENSITY.comfortable;
        const width = this._settings.get_int('popup-width');
        c.style = `width: ${width}px;`;
        if (densityName === 'compact')
            c.add_style_class_name('ghtray-compact');
        else
            c.remove_style_class_name('ghtray-compact');
        this._innerWidth = width - density.padding;

        // ---- header
        const header = new St.BoxLayout({style_class: 'ghtray-header', x_expand: true});
        const title = W.row({
            text: s?.title ?? 'GitHub',
            bold: true,
            onClick: s?.boardUrl ? () => this._open(s.boardUrl) : null,
        });
        title.add_style_class_name('ghtray-title');
        header.add_child(title);
        header.add_child(W.iconButton('view-refresh-symbolic', 'Refresh now', () => {
            this._refresh();
            if (this._msSel)
                this._loadMilestone(true);
        }));
        c.add_child(header);

        let sub = '';
        if (!s) {
            sub = this._error ? '' : 'Loading…';
        } else {
            const time = GLib.DateTime.new_from_unix_local(Math.floor(s.fetchedAt / 1000)).format('%H:%M');
            sub = `${plural(contributors(s), 'contributor')} · ${activePeople(s)} active · updated ${time}`;
        }
        if (sub)
            c.add_child(W.label(sub, {muted: true, small: true}));
        if (this._error) {
            const err = W.label(`⚠ ${this._error}`, {wrap: true, color: CHECK_COLOR.failure});
            err.add_style_class_name('ghtray-error');
            c.add_child(err);
        }
        if (!s && this._error && /Settings/.test(this._error)) {
            c.add_child(W.row({text: 'Open Settings…', onClick: () => this._openPrefs(), dot: CHECK_COLOR.none}));
        }

        if (!s)
            return;

        if (this._msSel) {
            this._renderMilestoneDetail(c, s);
            return;
        }

        // ---- sections, either as tabs or all below each other
        const tabs = this._settings.get_string('popup-layout') !== 'list';
        const show = key => this._settings.get_boolean(key);
        const sections = {
            mine: show('show-my-work') ? () => this._renderMine(c, s) : null,
            team: show('show-team') ? () => this._renderTeam(c, s, density) : null,
            reviews: show('show-reviews') && (tabs || s.reviews.length > 0) ? () => this._renderReviews(c, s) : null,
            overview: show('show-overview') && s.overview ? () => this._renderOverview(c, s) : null,
            ci: show('show-ci') && s.ci ? () => this._renderCi(c, s.ci) : null,
            milestones: show('show-milestones') && s.milestones ? () => this._renderMilestones(c, s) : null,
        };

        const mineCount = (show('show-my-work') ? s.mine?.items.length ?? 0 : 0) +
            (show('show-reviews') ? s.reviews.length : 0);
        const groups = tabs
            ? [
                {id: 'team', label: 'Team', parts: ['team']},
                {id: 'mine', label: mineCount > 0 ? `Mine (${mineCount})` : 'Mine', parts: ['mine', 'reviews']},
                {id: 'project', label: 'Project', parts: ['overview', 'ci']},
                {id: 'milestones', label: 'Milestones', parts: ['milestones']},
            ]
            : [{id: 'all', parts: ['mine', 'team', 'reviews', 'milestones', 'overview', 'ci']}];
        const usable = groups.filter(g => g.parts.some(part => sections[part]));
        if (usable.length === 0) {
            c.add_child(W.label('Every section is turned off. Turn some on in Settings › Appearance.', {muted: true, wrap: true}));
            return;
        }
        const group = usable.find(g => g.id === this._tab) ?? usable[0];
        if (tabs && usable.length > 1) {
            c.add_child(W.tabBar(usable, group.id, id => {
                this._tab = id;
                this._later(() => this._renderMenu()); // not from inside the button's own click handler
            }));
        }

        let first = true;
        for (const part of group.parts) {
            if (!sections[part])
                continue;
            if (!first)
                c.add_child(W.divider());
            first = false;
            sections[part]();
        }
    }

    /** A bold section title with an optional muted text on the right. */
    _sectionHead(c, text, {right = '', url = null} = {}) {
        const head = W.row({text, bold: true, right, onClick: url ? () => this._open(url) : null});
        c.add_child(head);
    }

    /** "owner/repo" + 12 → "#12" when the view has one repository, else "repo #12". */
    _ref(repo, number) {
        const repos = this._last?.overview?.repos ?? [];
        if (repos.length === 1 && eqi(repos[0].repo, repo))
            return `#${number}`;
        return `${repo.split('/').pop()} #${number}`;
    }

    // ---------------------------------------------------------------- team

    _renderTeam(c, s, density) {
        const perRow = Math.max(4, Math.floor((this._innerWidth + 4) / density.faceCell));
        const people = s.people.slice(0, perRow * FACE_ROWS);
        if (people.length === 0) {
            c.add_child(W.label('Nobody has anything in progress.', {muted: true}));
            return;
        }
        if (!people.some(p => p.login === this._selected))
            this._selected = people[0].login;

        const grid = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'ghtray-faces'});
        const card = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'ghtray-card', x_expand: true});
        let rowBox = null;
        people.forEach((p, i) => {
            if (i % perRow === 0) {
                rowBox = new St.BoxLayout({style_class: 'ghtray-faces-row'});
                grid.add_child(rowBox);
            }
            const b = new St.Button({
                child: W.face(p, density.face, this._avatars),
                style_class: 'ghtray-face-button',
                can_focus: true,
                track_hover: true,
                accessible_name: p.login,
            });
            if (p.login === this._selected)
                b.add_style_pseudo_class('checked');
            const select = () => {
                if (this._selected === p.login)
                    return;
                this._selected = p.login;
                for (const other of grid.get_children().flatMap(r => r.get_children()))
                    other.remove_style_pseudo_class('checked');
                b.add_style_pseudo_class('checked');
                this._fillCard(card, p);
            };
            b.connect('notify::hover', () => {
                if (b.hover)
                    select();
            });
            b.connect('key-focus-in', select);
            b.connect('clicked', () => this._open(primaryItem(p)?.url ??
                (isUnassigned(p) ? s.boardUrl : `https://github.com/${p.login}`)));
            rowBox.add_child(b);
        });
        c.add_child(grid);
        c.add_child(card);
        this._pinCardHeight(card, people);
        this._fillCard(card, people.find(p => p.login === this._selected));
    }

    // ---------------------------------------------------------------- my work

    _renderMine(c, s) {
        const mine = s.mine;
        const where = mine?.scoped === false ? 'everywhere' : 'in this view';
        this._sectionHead(c, 'My work', {
            right: mine ? `${mine.items.length} open ${where}` : '',
            url: 'https://github.com/issues/assigned',
        });
        if (!mine) {
            c.add_child(W.label('Could not load your work (see the warning above).', {muted: true, small: true}));
            return;
        }
        if (mine.items.length === 0) {
            c.add_child(W.label(`Nothing assigned to you or opened by you ${where}.`, {muted: true, small: true, wrap: true}));
            return;
        }
        // PRs go under the issue they close, when both are in the list.
        const byUrl = new Map(mine.items.map(i => [i.url, i]));
        const parentOf = new Map(); // PR url → issue
        for (const i of mine.items) {
            for (const url of i.linked ?? []) {
                const other = byUrl.get(url);
                if (!other || other.kind === i.kind)
                    continue;
                const [pr, issue] = i.kind === 'pr' ? [i, other] : [other, i];
                if (!parentOf.has(pr.url))
                    parentOf.set(pr.url, issue);
            }
        }
        const children = new Map(); // issue → [PR]
        for (const i of mine.items) {
            const issue = parentOf.get(i.url);
            if (issue && i.kind === 'pr')
                children.set(issue, [...children.get(issue) ?? [], i]);
        }
        // Issues with a PR sort with the PRs, by their latest activity.
        const latest = i => Math.max(i.updatedAt, ...(children.get(i) ?? []).map(c => c.updatedAt));
        const rank = i => (i.kind === 'pr' || children.has(i) ? 0 : 1);
        const groups = mine.items.filter(i => !parentOf.has(i.url))
            .sort((a, b) => rank(a) - rank(b) || latest(b) - latest(a));

        let rows = 0;
        for (const g of groups) {
            const members = [g, ...children.get(g) ?? []];
            if (rows > 0 && rows + members.length > MAX_MINE)
                break;
            for (const i of members) {
                this._mineRow(c, i, i !== g);
                rows++;
            }
        }
        if (mine.items.length > rows) {
            c.add_child(W.row({
                text: `+${mine.items.length - rows} more`,
                muted: true,
                small: true,
                onClick: () => this._open('https://github.com/issues/assigned'),
            }));
        }
    }

    /** One "my work" line; `child` indents a PR under the issue it closes. */
    _mineRow(c, i, child) {
        let right;
        let rightColor = null;
        let dot;
        if (i.kind === 'pr') {
            dot = CHECK_COLOR[i.checks.state];
            right = reviewText(i.reviewDecision, i.isDraft) ?? (i.checks.state === 'none' ? 'PR' : describeChecks(i.checks));
            if (i.reviewDecision === 'APPROVED' && !i.isDraft)
                rightColor = CHECK_COLOR.success;
            else if (i.reviewDecision === 'CHANGES_REQUESTED' && !i.isDraft)
                rightColor = CHECK_COLOR.failure;
            else if (i.checks.state === 'failure')
                rightColor = CHECK_COLOR.failure;
        } else {
            dot = STATUS_COLOR['in-progress'];
            right = `issue · ${ago(i.updatedAt)}`;
        }
        c.add_child(W.row({
            text: `${this._ref(i.repo, i.number)}  ${i.title}`,
            dot,
            right,
            rightColor,
            child,
            onClick: () => this._open(i.url),
        }));
    }

    // ---------------------------------------------------------------- reviews

    _renderReviews(c, s) {
        this._sectionHead(c, 'Waiting for your review', {
            right: String(s.reviews.length),
            url: 'https://github.com/pulls/review-requested',
        });
        if (s.reviews.length === 0) {
            c.add_child(W.label('Nothing waiting for your review.', {muted: true, small: true}));
            return;
        }
        for (const r of s.reviews.slice(0, MAX_REVIEWS)) {
            c.add_child(W.row({
                text: `${this._ref(r.repo, r.number)}  ${r.title}`,
                dot: STATUS_COLOR['in-review'],
                right: r.author ?? '',
                onClick: () => this._open(r.url),
            }));
        }
        if (s.reviews.length > MAX_REVIEWS) {
            c.add_child(W.row({
                text: `+${s.reviews.length - MAX_REVIEWS} more`,
                muted: true,
                small: true,
                onClick: () => this._open('https://github.com/pulls/review-requested'),
            }));
        }
    }

    // ---------------------------------------------------------------- project overview

    _renderOverview(c, s) {
        const o = s.overview;
        const t = o.totals;
        this._sectionHead(c, 'Project overview', {url: s.boardUrl});

        if (!t && o.onBoard) { // board-only view: count what's on the board
            const b = o.onBoard;
            const tiles = new St.BoxLayout({style_class: 'ghtray-stats', x_expand: true});
            tiles.add_child(W.statTile(b.openPrs, 'open PRs'));
            tiles.add_child(W.statTile(b.openIssues, 'open issues'));
            if (b.drafts > 0)
                tiles.add_child(W.statTile(b.drafts, 'drafts'));
            c.add_child(tiles);
        }

        if (t) {
            const repoQ = o.repos.map(r => `repo:${r.repo}`).join(' ');
            const search = (type, q) => `https://github.com/search?type=${type}&q=${encodeURIComponent(`${q} ${repoQ}`)}`;

            const tiles = new St.BoxLayout({style_class: 'ghtray-stats', x_expand: true});
            tiles.add_child(W.statTile(t.openPrs, 'open PRs', {onClick: () => this._open(search('pullrequests', 'is:pr is:open'))}));
            if (t.openIssues !== null)
                tiles.add_child(W.statTile(t.openIssues, 'open issues', {onClick: () => this._open(search('issues', 'is:issue is:open'))}));
            if (o.mergedWeek !== null)
                tiles.add_child(W.statTile(o.mergedWeek, 'merged · 7d', {onClick: () => this._open(search('pullrequests', 'is:pr is:merged sort:updated-desc'))}));
            if (t.failing > 0)
                tiles.add_child(W.statTile(t.failing, 'failing PRs', {color: CHECK_COLOR.failure}));
            c.add_child(tiles);

            if (t.sampled > 0) {
                const parts = [
                    {name: 'Awaiting review', count: t.awaitingReview, color: CHECK_COLOR.pending,
                        q: 'is:pr is:open draft:false -review:approved -review:changes_requested'},
                    {name: 'Approved', count: t.approved, color: CHECK_COLOR.success, q: 'is:pr is:open review:approved'},
                    {name: 'Changes requested', count: t.changesRequested, color: CHECK_COLOR.failure,
                        q: 'is:pr is:open review:changes_requested'},
                    {name: 'Draft', count: t.drafts, color: CHECK_COLOR.none, q: 'is:pr is:open draft:true'},
                ];
                c.add_child(W.segmentBar(parts, this._innerWidth));
                for (const part of parts) {
                    c.add_child(W.row({
                        text: part.name,
                        dot: part.color,
                        right: String(part.count),
                        onClick: () => this._open(search('pullrequests', part.q)),
                    }));
                }
                if (t.sampled < t.openPrs)
                    c.add_child(W.label(`Breakdown of the ${t.sampled} most recently updated PRs.`, {muted: true, small: true}));
            }

            if (o.repos.length > 1) {
                c.add_child(W.label('Per repository', {muted: true, small: true}));
                for (const r of o.repos) {
                    const issues = r.openIssues === null ? '' : ` · ${plural(r.openIssues, 'issue')}`;
                    c.add_child(W.row({
                        text: r.repo.split('/').pop(),
                        right: `${plural(r.openPrs, 'PR')}${issues}`,
                        onClick: () => this._open(`${r.url}/pulls`),
                    }));
                }
            }
        }

        if (o.columns.length > 0) {
            this._sectionHead(c, 'Board', {right: plural(o.boardItems, 'item'), url: s.boardUrl});
            c.add_child(W.segmentBar(o.columns, this._innerWidth));
            for (const col of o.columns) {
                c.add_child(W.row({
                    text: col.name,
                    dot: col.color,
                    bold: col.active,
                    right: String(col.count),
                }));
            }
        }
    }

    _renderCi(c, ci) {
        const head = new St.BoxLayout({x_expand: true});
        const title = W.row({text: 'CI/CD', bold: true, onClick: () => this._open(ci.actionsUrl)});
        head.add_child(title);
        const mainText = {
            success: `${ci.defaultBranch} passing`,
            failure: `${ci.defaultBranch} failing`,
            pending: `${ci.defaultBranch} running`,
            none: `${ci.defaultBranch}: no checks`,
        }[ci.mainState];
        head.add_child(W.pill(mainText, CHECK_COLOR[ci.mainState]));
        c.add_child(head);
        if (ci.mainHeadline) {
            c.add_child(W.label(`${(ci.mainSha ?? '').slice(0, 7)} ${ci.mainHeadline}${ci.mainAuthor ? ` · ${ci.mainAuthor}` : ''}`,
                {muted: true, small: true}));
        }

        if (ci.currentBranch) {
            const br = ci.currentBranchRun;
            c.add_child(W.row({
                text: `your branch · ${ci.currentBranch}`,
                dot: CHECK_COLOR[br?.state ?? 'none'],
                right: !br ? 'no runs' : br.running ? 'running' : br.state === 'failure' ? 'failed' : ago(br.when),
                rightColor: br?.state === 'failure' ? CHECK_COLOR.failure : null,
                onClick: br?.url ? () => this._open(br.url) : null,
            }));
        }

        for (const run of ci.runs.slice(0, 4)) {
            c.add_child(W.row({
                text: `${run.branch} · ${run.name}`,
                dot: CHECK_COLOR[run.state],
                right: run.running ? 'running'
                    : run.state === 'failure' ? `failed · ${run.actor ?? ''}`
                        : `${ago(run.when)}${run.duration !== null ? ` · ${duration(run.duration)}` : ''}`,
                rightColor: run.state === 'failure' ? CHECK_COLOR.failure : null,
                onClick: run.url ? () => this._open(run.url) : null,
            }));
        }
        if (ci.runs.length === 0 && !ci.currentBranch)
            c.add_child(W.label('No workflow runs', {muted: true}));

        const dep = ci.deploy;
        if (dep) {
            const behind = dep.behind === null ? '' : dep.behind === 0 ? 'up to date'
                : dep.behind === 1 ? '1 commit behind' : `${dep.behind} commits behind`;
            c.add_child(W.row({
                text: `${dep.environment} ${dep.sha} · ${ago(dep.when)}`,
                dot: CHECK_COLOR.none,
                right: behind,
                rightColor: dep.behind > 0 ? CHECK_COLOR.pending : null,
                onClick: () => this._open(dep.url),
            }));
        }
    }

    // ---------------------------------------------------------------- milestones

    /** "3 days left", "overdue by 2 days", "due Dec 20"… and a colour for the urgent ones. */
    _due(m) {
        const d = daysUntil(m.dueOn);
        if (d === null)
            return {text: 'no due date', color: null};
        const date = GLib.DateTime.new_from_unix_local(Math.floor(m.dueOn / 1000)).format('%b %-d');
        if (d < 0)
            return {text: `overdue by ${plural(-d, 'day')}`, color: CHECK_COLOR.failure, date};
        if (d === 0)
            return {text: 'due today', color: CHECK_COLOR.pending, date};
        if (d === 1)
            return {text: 'due tomorrow', color: CHECK_COLOR.pending, date};
        if (d <= 14)
            return {text: `${d} days left`, color: d <= 3 ? CHECK_COLOR.pending : null, date};
        return {text: `due ${date}`, color: null, date};
    }

    /** Colours for done / open PRs / open issues, and the detail's per-state breakdown. */
    _msColor(state) {
        return {
            'done': CHECK_COLOR.success,
            'in-review': STATUS_COLOR['in-review'],
            'in-progress': CHECK_COLOR.pending,
            'blocked': STATUS_COLOR.blocked,
            'todo': STATUS_COLOR.idle,
        }[state] ?? STATUS_COLOR.idle;
    }

    _msRepoPrefix(m) {
        const repos = this._last?.overview?.repos ?? [];
        return repos.length > 1 ? `${m.repo.split('/').pop()} · ` : '';
    }

    _openMilestone(m) {
        this._msSel = {repo: m.repo, number: m.number};
        this._later(() => this._renderMenu()); // not from inside the button's own click handler
    }

    _renderMilestones(c, s) {
        const list = s.milestones;
        const repos = s.overview?.repos ?? [];
        this._sectionHead(c, 'Milestones', {
            right: list.length > 0 ? `${list.length} open` : '',
            url: repos.length === 1 ? `${repos[0].url}/milestones` : null,
        });
        if (list.length === 0) {
            c.add_child(W.label('No open milestones.', {muted: true, small: true}));
            return;
        }
        const phases = milestonePhases(list);
        const now = list.filter(m => phases.get(m) !== 'upcoming');
        const upcoming = list.filter(m => phases.get(m) === 'upcoming');

        const group = text => {
            const l = W.label(text, {muted: true, small: true});
            l.add_style_class_name('ghtray-ms-group');
            c.add_child(l);
        };

        group('Now');
        if (now.length === 0)
            c.add_child(W.label('Nothing due yet. Give a milestone a due date to see it here.', {muted: true, small: true, wrap: true}));
        for (const m of now.slice(0, MAX_MS_NOW))
            c.add_child(this._milestoneCard(m));
        const nowRest = now.length - MAX_MS_NOW;

        const rest = [...now.slice(MAX_MS_NOW), ...upcoming];
        if (rest.length > 0) {
            group(nowRest > 0 ? 'More' : 'Upcoming');
            for (const m of rest.slice(0, MAX_MS_UPCOMING)) {
                const due = this._due(m);
                c.add_child(W.row({
                    text: `${this._msRepoPrefix(m)}${m.title}`,
                    dot: due.color ?? this._msColor(m.percent >= 100 ? 'done' : m.done > 0 ? 'in-progress' : 'todo'),
                    right: `${due.date ?? 'no date'} · ${m.percent}%`,
                    rightColor: due.color,
                    onClick: () => this._openMilestone(m),
                }));
            }
            if (rest.length > MAX_MS_UPCOMING) {
                c.add_child(W.row({
                    text: `+${rest.length - MAX_MS_UPCOMING} more`,
                    muted: true,
                    small: true,
                    onClick: repos.length === 1 ? () => this._open(`${repos[0].url}/milestones`) : null,
                }));
            }
        }
    }

    /** Title, due, a progress bar and the counts; click for the detail. */
    _milestoneCard(m) {
        const inner = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'ghtray-ms-inner'});
        const head = new St.BoxLayout({x_expand: true});
        head.add_child(W.label(`${this._msRepoPrefix(m)}${m.title}`, {bold: true, expand: true}));
        const due = this._due(m);
        const dueLabel = W.label(due.text, {small: true, muted: !due.color, color: due.color});
        dueLabel.add_style_class_name('ghtray-right');
        head.add_child(dueLabel);
        inner.add_child(head);
        inner.add_child(W.segmentBar([
            {count: m.done, color: this._msColor('done')},
            {count: m.openPrs, color: this._msColor('in-review')},
            {count: m.openIssues, color: this._msColor('todo')},
        ], Math.max(0, (this._innerWidth ?? 0) - 16)));
        inner.add_child(W.label(
            `${m.percent}% · ${m.done}/${m.total} done · ${plural(m.openIssues, 'open issue')} · ${plural(m.openPrs, 'open PR')}`,
            {small: true, muted: true}));

        const b = new St.Button({child: inner, style_class: 'ghtray-ms-card ghtray-link', x_expand: true, can_focus: true, track_hover: true});
        b.connect('clicked', () => this._openMilestone(m));
        return b;
    }

    /** Fetches the selected milestone's detail unless a fresh copy (or a fresh error) is cached. */
    async _loadMilestone(force) {
        const sel = this._msSel;
        if (!sel || !this._client)
            return;
        const key = `${sel.repo.toLowerCase()}#${sel.number}`;
        const cached = this._msCache.get(key);
        if (cached?.loading || (!force && cached && Date.now() - cached.at < MS_DETAIL_TTL_MS))
            return;
        const entry = {data: cached?.data ?? null, at: cached?.at ?? 0, loading: true, error: null};
        this._msCache.set(key, entry);
        const generation = this._generation;
        try {
            entry.data = await this._client.fetchMilestone(sel.repo, sel.number);
        } catch (e) {
            if (isCancelled(e) || this._destroyed)
                return;
            const expected = e.name === 'GitHubError' || e.name === 'ConfigError';
            entry.error = expected ? e.message : `Unexpected error: ${e.message}`;
            if (!expected)
                console.error(e);
        } finally {
            entry.loading = false;
            entry.at = Date.now(); // errors are cached too, so a failing fetch isn't retried on every render
        }
        if (this._destroyed || generation !== this._generation)
            return;
        const now = this._msSel;
        if (this.menu.isOpen && now && eqi(now.repo, sel.repo) && now.number === sel.number)
            this._renderMenu();
    }

    _renderMilestoneDetail(c, s) {
        const sel = this._msSel;
        const entry = this._msCache.get(`${sel.repo.toLowerCase()}#${sel.number}`);
        const d = entry?.data ?? null;
        const m = d ?? (s.milestones ?? []).find(x => eqi(x.repo, sel.repo) && x.number === sel.number) ?? null;
        this._loadMilestone(false);

        const nav = new St.BoxLayout({x_expand: true, style_class: 'ghtray-ms-nav'});
        nav.add_child(W.iconButton('go-previous-symbolic', 'Back to milestones', () => {
            this._msSel = null;
            this._later(() => this._renderMenu());
        }));
        nav.add_child(W.row({
            text: m?.title ?? `Milestone #${sel.number}`,
            bold: true,
            onClick: m?.url ? () => this._open(m.url) : null,
        }));
        c.add_child(nav);

        if (entry?.error)
            c.add_child(W.label(`⚠ ${entry.error}`, {wrap: true, color: CHECK_COLOR.failure}));
        if (!m) {
            if (!entry?.error)
                c.add_child(W.label('Loading…', {muted: true}));
            return;
        }

        const due = this._due(m);
        const dueText = due.date && !due.text.includes(due.date) ? `${due.text} (${due.date})` : due.text;
        const sub = W.label(`${sel.repo.split('/').pop()} · ${dueText}`, {small: true, muted: !due.color, color: due.color});
        sub.add_style_class_name('ghtray-ms-desc');
        c.add_child(sub);

        // Everything below scrolls, so a big milestone can't push the menu off the screen.
        const body = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'ghtray-ms-body'});
        const monitor = Main.layoutManager.findMonitorForActor(this) ?? Main.layoutManager.primaryMonitor;
        const scroll = new St.ScrollView({
            child: body,
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            style: `max-height: ${Math.round((monitor?.height ?? 900) * 0.55)}px;`,
        });
        c.add_child(scroll);

        if (d?.description) {
            const text = d.description.length > 280 ? `${d.description.slice(0, 279)}…` : d.description;
            const desc = W.label(text, {small: true, muted: true, wrap: true});
            desc.add_style_class_name('ghtray-ms-desc');
            body.add_child(desc);
        }

        // ---- progress
        const tiles = new St.BoxLayout({style_class: 'ghtray-stats', x_expand: true});
        tiles.add_child(W.statTile(`${m.percent}%`, 'done', {color: m.percent >= 100 ? CHECK_COLOR.success : null}));
        tiles.add_child(W.statTile(`${m.closedIssues}/${m.closedIssues + m.openIssues}`, 'issues closed'));
        tiles.add_child(W.statTile(`${m.closedPrs}/${m.closedPrs + m.openPrs}`, 'PRs closed'));
        tiles.add_child(W.statTile(d ? d.commitCount : '…', 'commits'));
        body.add_child(tiles);

        const states = [
            ['done', 'Done'], ['in-review', 'In review'], ['in-progress', 'In progress'], ['blocked', 'Blocked'], ['todo', 'To do'],
        ];
        if (d) {
            const parts = states.map(([key, name]) => ({key, name, count: d.breakdown[key], color: this._msColor(key)}));
            body.add_child(W.segmentBar(parts, this._innerWidth - 4));
            for (const part of parts.filter(p => p.count > 0))
                body.add_child(W.row({text: part.name, dot: part.color, right: String(part.count), small: true}));
        } else {
            body.add_child(W.segmentBar([
                {count: m.done, color: this._msColor('done')},
                {count: m.openPrs, color: this._msColor('in-review')},
                {count: m.openIssues, color: this._msColor('todo')},
            ], this._innerWidth - 4));
            body.add_child(W.label(entry?.error ? '' : 'Loading details…', {muted: true, small: true}));
            return;
        }

        const ref = i => `${i.kind === 'pr' ? 'PR ' : ''}#${i.number}`;
        const order = {'blocked': 0, 'in-review': 1, 'in-progress': 2, 'todo': 3};

        // ---- open work
        const open = d.items.filter(i => i.open)
            .sort((a, b) => order[a.status] - order[b.status] || b.updatedAt - a.updatedAt);
        body.add_child(W.divider());
        this._sectionHead(body, 'Open', {right: String(m.openIssues + m.openPrs), url: m.url});
        if (open.length === 0)
            body.add_child(W.label('Nothing open. 🎉', {muted: true, small: true}));
        for (const i of open.slice(0, MAX_MS_OPEN)) {
            body.add_child(W.row({
                text: `${ref(i)}  ${i.title}`,
                dot: this._msColor(i.status),
                right: i.who.length > 0 ? i.who.join(', ') : 'unassigned',
                onClick: i.url ? () => this._open(i.url) : null,
            }));
        }
        if (m.openIssues + m.openPrs > Math.min(open.length, MAX_MS_OPEN)) {
            body.add_child(W.row({
                text: `+${m.openIssues + m.openPrs - Math.min(open.length, MAX_MS_OPEN)} more on GitHub`,
                muted: true,
                small: true,
                onClick: m.url ? () => this._open(m.url) : null,
            }));
        }

        // ---- recently closed
        const closed = d.items.filter(i => !i.open).sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
        if (closed.length > 0) {
            this._sectionHead(body, 'Recently closed', {right: String(m.done)});
            for (const i of closed.slice(0, MAX_MS_CLOSED)) {
                body.add_child(W.row({
                    text: `${ref(i)}  ${i.title}`,
                    dot: this._msColor('done'),
                    right: ago(i.closedAt),
                    muted: true,
                    onClick: i.url ? () => this._open(i.url) : null,
                }));
            }
        }

        // ---- commits on the milestone's pull requests
        body.add_child(W.divider());
        this._sectionHead(body, 'Commits', {right: d.commitCount > 0 ? plural(d.commitCount, 'commit') : ''});
        if (d.commits.length === 0) {
            body.add_child(W.label('No commits on this milestone\'s pull requests yet.', {muted: true, small: true, wrap: true}));
            return;
        }
        const byAuthor = new Map();
        for (const commit of d.commits) {
            const who = commit.author ?? 'unknown';
            byAuthor.set(who, (byAuthor.get(who) ?? 0) + 1);
        }
        const authors = [...byAuthor].sort((a, b) => b[1] - a[1]);
        const shownAuthors = authors.slice(0, 4).map(([who, n]) => `${who} ${n}`).join(' · ');
        body.add_child(W.label(
            `${shownAuthors}${authors.length > 4 ? ` · +${authors.length - 4} more` : ''} · last ${ago(d.commits[0].when)}`,
            {muted: true, small: true, wrap: true}));
        const prColor = {merged: CHECK_COLOR.success, open: CHECK_COLOR.pending, closed: CHECK_COLOR.none};
        for (const commit of d.commits.slice(0, MAX_MS_COMMITS)) {
            body.add_child(W.row({
                text: `${commit.sha}  ${commit.headline}`,
                dot: prColor[commit.prState],
                right: `#${commit.pr} · ${commit.author ?? '?'} · ${ago(commit.when)}`,
                small: true,
                onClick: commit.url ? () => this._open(commit.url) : null,
            }));
        }
        const hidden = d.commitCount - Math.min(d.commits.length, MAX_MS_COMMITS);
        if (hidden > 0)
            body.add_child(W.label(`+${hidden} older commits`, {muted: true, small: true}));
    }

    // ================================================================ hover card

    /**
     * Gives the card the height of the tallest person's card, so hovering faces doesn't make the menu jump.
     * Min and natural are pinned to the same value (Clutter aborts if natural < minimum).
     */
    _pinCardHeight(card, people) {
        const inner = this._innerWidth ?? 0;
        if (inner <= 0)
            return;
        let tallest = 0;
        for (const p of people) {
            // A fresh actor per person: a reused one can answer from its cached size request.
            const probe = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: card.style_class, opacity: 0});
            this._content.add_child(probe);
            this._fillCard(probe, p);
            const [min, natural] = probe.get_preferred_height(inner);
            tallest = Math.max(tallest, min, natural);
            probe.destroy();
        }
        if (tallest > 0) {
            tallest += card.get_theme_node().get_padding(St.Side.BOTTOM); // measured short by about this much
            card.min_height = tallest;
            card.natural_height = tallest;
        }
    }

    /**
     * "owner/repo#146" → "repo #146", or just "#146" when everything in the view comes from one repository.
     */
    _shortRef(item) {
        if (item.kind === 'draft')
            return 'draft';
        const repos = new Set();
        for (const p of this._last?.people ?? []) {
            for (const i of p.items) {
                if (i.kind !== 'draft')
                    repos.add(i.ref.split('#')[0].toLowerCase());
            }
        }
        const number = item.ref.split('#').pop();
        return repos.size <= 1 ? `#${number}` : `${item.ref.split('#')[0].split('/').pop()} #${number}`;
    }

    /**
     *   person ............ [status]
     *   Issue title (bold, wraps)
     *   repo #123 · issue · updated 2d ago
     *   ● PR #151 · all checks passed
     *   Also working on
     *   ● Other title ............ #26
     */
    _fillCard(card, p) {
        card.destroy_all_children();
        const boardUrl = this._last?.boardUrl ?? null;

        const head = new St.BoxLayout({x_expand: true, style_class: 'ghtray-card-head'});
        head.add_child(W.row({
            text: p.login,
            bold: true,
            onClick: isUnassigned(p) ? null : () => this._open(`https://github.com/${p.login}`),
        }));
        const status = personStatus(p);
        head.add_child(isUnassigned(p)
            ? W.pill('Not assigned', STATUS_COLOR.idle)
            : W.pill(statusText(status), STATUS_COLOR[status]));
        card.add_child(head);

        const item = primaryItem(p);
        if (!item) {
            card.add_child(W.label('No item in progress', {muted: true}));
            card.add_child(W.label(p.lastActive ? `Last commit ${ago(p.lastActive)}` : 'No recent commits', {muted: true, small: true}));
        } else {
            const itemUrl = item.url ?? boardUrl;
            const title = W.row({text: item.title, bold: true, wrap: true, onClick: itemUrl ? () => this._open(itemUrl) : null});
            title.add_style_class_name('ghtray-card-title');
            card.add_child(title);

            const kind = item.kind === 'pr' ? 'pull request' : item.kind === 'draft' ? 'board draft' : 'issue';
            const where = item.kind === 'draft' ? kind : `${this._shortRef(item)} · ${kind}`;
            card.add_child(W.label(`${where} · updated ${ago(item.updatedAt)}`, {muted: true, small: true}));

            const infos = item.kind === 'pr' ? [item.pr] : item.prs ?? (item.pr ? [item.pr] : []);
            infos.filter(Boolean).forEach((info, n) => {
                const review = item.kind === 'pr' ? null : reviewText(info.reviewDecision);
                const text = item.kind === 'pr'
                    ? `${info.isDraft ? 'Draft · ' : ''}${capitalise(describeChecks(info.checks))}`
                    : `PR #${info.number}${info.isDraft ? ' (draft)' : ''} · ${review ? `${review} · ` : ''}${describeChecks(info.checks)}`;
                const prRow = W.row({
                    text,
                    dot: CHECK_COLOR[info.checks.state],
                    right: info.branch ?? '',
                    child: item.kind !== 'pr',
                    onClick: info.url ? () => this._open(info.url) : null,
                });
                if (n === 0)
                    prRow.add_style_class_name('ghtray-card-pr');
                card.add_child(prRow);
            });

            // A PR whose issue isn't on this person's list: say which issue it closes.
            for (const issue of item.kind === 'pr' ? item.issues ?? [] : []) {
                card.add_child(W.row({
                    text: `Closes ${this._shortRef({kind: 'issue', ref: issue.ref})} · ${issue.title}`,
                    dot: STATUS_COLOR[item.status],
                    child: true,
                    onClick: () => this._open(issue.url),
                }));
            }

            const others = p.items.filter(i => i !== item).sort((a, b) => b.updatedAt - a.updatedAt);
            if (others.length > 0) {
                const also = W.label('Also working on', {muted: true, small: true});
                also.add_style_class_name('ghtray-card-section');
                card.add_child(also);
                for (const o of others.slice(0, MAX_CARD_EXTRAS)) {
                    const url = o.url ?? boardUrl;
                    const linked = (o.prs ?? []).map(pr => `PR #${pr.number}`);
                    card.add_child(W.row({
                        text: o.title,
                        dot: STATUS_COLOR[o.status],
                        right: [this._shortRef(o).split(' ').pop(), ...linked].join(' · '),
                        onClick: url ? () => this._open(url) : null,
                    }));
                }
                if (others.length > MAX_CARD_EXTRAS)
                    card.add_child(W.label(`+${others.length - MAX_CARD_EXTRAS} more`, {muted: true, small: true}));
            }
        }
    }
});
