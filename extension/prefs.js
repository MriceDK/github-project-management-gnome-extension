import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {Api, newSession} from './lib/api.js';
import * as catalog from './lib/catalog.js';
import {activeView, normalizeView, readViews, writeViews} from './lib/config.js';
import {PALETTES, eqi} from './lib/model.js';
import {detectRepoFolder} from './lib/repoFolder.js';

Gio._promisify(Gtk.FileDialog.prototype, 'select_folder', 'select_folder_finish');
Gio._promisify(Adw.AlertDialog.prototype, 'choose', 'choose_finish');

const esc = s => GLib.markup_escape_text(s ?? '', -1);
const SIGN_IN = 'gh auth login -s read:project,read:org';

export default class GhTrayPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const session = newSession();
        window._ghtraySettings = settings; // keep alive with the window
        window.set_default_size(680, 780);
        window.search_enabled = false;

        const handlers = [];
        const watch = (signal, fn) => handlers.push(settings.connect(signal, fn));
        window.connect('close-request', () => {
            handlers.forEach(id => settings.disconnect(id));
            session.abort();
            return false;
        });

        window.add(viewsPage(window, settings, session, watch));
        window.add(appearancePage(settings, watch));
        window.add(generalPage(window, settings, watch));
    }
}

// ==================================================================== views page

function describeView(v) {
    const parts = [];
    if (v.account)
        parts.push(v.account);
    if (v.project)
        parts.push(`board ${v.project.owner} #${v.project.number}`);
    const n = v.repos?.names.length ?? 0;
    if (n > 0)
        parts.push(n === 1 ? v.repos.names[0] : `${n} repositories`);
    return parts.join(' · ') || 'empty';
}

function viewsPage(window, settings, session, watch) {
    const page = new Adw.PreferencesPage({title: 'Views', icon_name: 'view-list-symbolic'});

    const group = new Adw.PreferencesGroup({
        title: 'Views',
        description: 'A view is one GitHub account, an optional project board and one or more repositories. ' +
            'The first repository shows the CI/CD data. The selected view is shown in the top bar.',
    });
    const add = new Gtk.Button({icon_name: 'list-add-symbolic', valign: Gtk.Align.CENTER, tooltip_text: 'Add a view'});
    add.add_css_class('flat');
    add.connect('clicked', () => editView(window, settings, session, null));
    group.set_header_suffix(add);
    page.add(group);

    let rows = [];
    const rebuild = () => {
        rows.forEach(r => group.remove(r));
        rows = [];
        const views = readViews(settings);
        const active = activeView(settings, views);
        if (views.length === 0) {
            const r = new Adw.ActionRow({title: 'No views yet', subtitle: 'Click + to pick a repository or a board.'});
            group.add(r);
            rows.push(r);
            return;
        }
        let radioGroup = null;
        views.forEach((v, index) => {
            const r = new Adw.ActionRow({title: esc(v.name || '(unnamed)'), subtitle: esc(describeView(v))});
            const radio = new Gtk.CheckButton({active: v === active, valign: Gtk.Align.CENTER, tooltip_text: 'Show this view'});
            if (radioGroup)
                radio.set_group(radioGroup);
            else
                radioGroup = radio;
            radio.connect('toggled', () => {
                if (radio.active && !eqi(settings.get_string('active-view'), v.name))
                    settings.set_string('active-view', v.name);
            });
            r.add_prefix(radio);

            const edit = new Gtk.Button({icon_name: 'document-edit-symbolic', valign: Gtk.Align.CENTER, tooltip_text: 'Edit'});
            edit.add_css_class('flat');
            edit.connect('clicked', () => editView(window, settings, session, index));
            r.add_suffix(edit);

            const del = new Gtk.Button({icon_name: 'user-trash-symbolic', valign: Gtk.Align.CENTER, tooltip_text: 'Delete'});
            del.add_css_class('flat');
            del.connect('clicked', async () => {
                const dlg = new Adw.AlertDialog({heading: `Delete “${v.name}”?`, body: 'This only removes the view from GhTray.'});
                dlg.add_response('cancel', 'Cancel');
                dlg.add_response('delete', 'Delete');
                dlg.set_response_appearance('delete', Adw.ResponseAppearance.DESTRUCTIVE);
                if (await dlg.choose(window, null) !== 'delete')
                    return;
                const list = readViews(settings);
                list.splice(index, 1);
                writeViews(settings, list);
            });
            r.add_suffix(del);
            r.activatable_widget = edit;

            group.add(r);
            rows.push(r);
        });
    };
    watch('changed::views', rebuild);
    watch('changed::active-view', rebuild);
    rebuild();

    // ---- gh status
    const ghGroup = new Adw.PreferencesGroup({
        title: 'GitHub CLI',
        description: `GhTray signs in through the GitHub CLI. Add an account in a terminal with: ${SIGN_IN}`,
    });
    page.add(ghGroup);
    const ghRow = new Adw.ActionRow({title: 'Checking accounts…'});
    ghGroup.add(ghRow);
    catalog.listLogins().then(({logins, ghFound}) => {
        if (!ghFound) {
            ghRow.title = 'GitHub CLI not found';
            ghRow.subtitle = 'Install the gh package, then sign in.';
        } else if (logins.length === 0) {
            ghRow.title = 'Not signed in';
            ghRow.subtitle = esc(`Run: ${SIGN_IN}`);
        } else {
            ghRow.title = logins.length === 1 ? 'Signed in as' : 'Signed in accounts';
            ghRow.subtitle = esc(logins.map(l => (l.active ? `${l.login} (active)` : l.login)).join(', '));
        }
    }).catch(e => {
        ghRow.title = 'Could not check gh';
        ghRow.subtitle = esc(e.message);
    });

    return page;
}

// ==================================================================== view editor

function editView(window, settings, session, index) {
    const views = readViews(settings);
    const original = index === null ? normalizeView({name: '', repos: {names: []}}) : views[index];
    const draft = JSON.parse(JSON.stringify(original));
    draft.repos ??= normalizeView({repos: {}}).repos;
    let columnChoices = null;   // null until the board's columns are loaded
    let loadGen = 0;

    const dialog = new Adw.Dialog({
        title: index === null ? 'New view' : 'Edit view',
        content_width: 600,
        content_height: 760,
    });
    const toolbar = new Adw.ToolbarView();
    const header = new Adw.HeaderBar({show_start_title_buttons: false, show_end_title_buttons: false});
    const cancel = new Gtk.Button({label: 'Cancel'});
    const save = new Gtk.Button({label: 'Save'});
    save.add_css_class('suggested-action');
    header.pack_start(cancel);
    header.pack_end(save);
    toolbar.add_top_bar(header);
    const toasts = new Adw.ToastOverlay();
    const page = new Adw.PreferencesPage();
    toasts.set_child(page);
    toolbar.set_content(toasts);
    dialog.set_child(toolbar);
    const toast = msg => toasts.add_toast(new Adw.Toast({title: esc(msg), timeout: 5}));

    // ---- general
    const general = new Adw.PreferencesGroup();
    page.add(general);
    const nameRow = new Adw.EntryRow({title: 'Name', text: draft.name});
    general.add(nameRow);

    const accounts = [null];
    const accountModel = Gtk.StringList.new(['Active gh account']);
    const accountRow = new Adw.ComboRow({title: 'Account', subtitle: 'GitHub CLI login used for this view', model: accountModel});
    general.add(accountRow);

    // ---- board
    const boardGroup = new Adw.PreferencesGroup({title: 'Project board', description: 'Optional. Board columns decide each person\'s status.'});
    page.add(boardGroup);
    let boards = [null];
    const boardModel = Gtk.StringList.new(['(no board)']);
    const boardRow = new Adw.ComboRow({title: 'Board', model: boardModel, enable_search: true});
    boardRow.expression = Gtk.PropertyExpression.new(Gtk.StringObject, null, 'string');
    boardGroup.add(boardRow);
    const columnsRow = new Adw.ExpanderRow({title: 'Active columns', subtitle: 'Columns that show active work'});
    boardGroup.add(columnsRow);
    let columnRows = [];
    const statusFieldRow = new Adw.EntryRow({title: 'Status field', text: draft.project?.statusField ?? 'Status', show_apply_button: true});
    boardGroup.add(statusFieldRow);
    const draftsRow = new Adw.SwitchRow({title: 'Include board drafts', active: draft.project?.includeDrafts ?? true});
    boardGroup.add(draftsRow);

    // ---- repositories
    const repoGroup = new Adw.PreferencesGroup({
        title: 'Repositories',
        description: 'The first repository shows the CI/CD data.',
    });
    page.add(repoGroup);
    let repoRows = [];
    let repoChoices = [];
    const pickModel = Gtk.StringList.new(['Choose…']);
    const pickRow = new Adw.ComboRow({title: 'Add one of your repositories', model: pickModel, enable_search: true});
    pickRow.expression = Gtk.PropertyExpression.new(Gtk.StringObject, null, 'string');
    const manualRow = new Adw.EntryRow({title: 'Add by name (owner/name)', show_apply_button: true});
    repoGroup.add(pickRow);
    repoGroup.add(manualRow);

    const repoOptions = new Adw.PreferencesGroup({title: 'Repository options'});
    page.add(repoOptions);
    const prsRow = new Adw.SwitchRow({title: 'Open pull requests', subtitle: 'Shown under their assignees, or the author', active: draft.repos.includePullRequests});
    const issuesRow = new Adw.SwitchRow({title: 'Assigned issues', active: draft.repos.includeAssignedIssues});
    const commitRow = Adw.SpinRow.new_with_range(0, 90, 1);
    commitRow.title = 'Recent committers (days)';
    commitRow.subtitle = 'People who committed to the default branch in this window show with a grey dot';
    commitRow.value = draft.repos.commitDays;
    const labelsRow = new Adw.EntryRow({title: 'Blocked labels (comma separated)', text: draft.repos.blockedLabels.join(', ')});
    [prsRow, issuesRow, commitRow, labelsRow].forEach(r => repoOptions.add(r));

    const ciGroup = new Adw.PreferencesGroup({title: 'CI/CD'});
    page.add(ciGroup);
    const ciRow = new Adw.SwitchRow({title: 'Show CI/CD', subtitle: 'Default branch status, workflow runs and deployment', active: draft.ci.enabled});
    const envRow = new Adw.EntryRow({title: 'Deployment environment (empty hides the line)', text: draft.ci.deployEnvironment ?? ''});
    ciGroup.add(ciRow);
    ciGroup.add(envRow);

    // ---------------------------------------------------------------- helpers

    const api = () => new Api({account: draft.account, session});
    const projectLabel = p => `${p.title}   (${p.owner} #${p.number})${p.closed ? '  [closed]' : ''}`;
    const sameProject = (a, b) => a && b && eqi(a.owner, b.owner) && a.number === b.number;

    const renderRepos = () => {
        repoRows.forEach(r => repoGroup.remove(r));
        repoRows = [];
        draft.repos.names.forEach((name, i) => {
            const r = new Adw.ActionRow({title: esc(name), subtitle: i === 0 ? 'CI/CD' : ''});
            if (i > 0) {
                const top = new Gtk.Button({icon_name: 'go-top-symbolic', valign: Gtk.Align.CENTER, tooltip_text: 'Use for CI/CD'});
                top.add_css_class('flat');
                top.connect('clicked', () => {
                    draft.repos.names.splice(i, 1);
                    draft.repos.names.unshift(name);
                    renderRepos();
                });
                r.add_suffix(top);
            }
            const del = new Gtk.Button({icon_name: 'list-remove-symbolic', valign: Gtk.Align.CENTER, tooltip_text: 'Remove'});
            del.add_css_class('flat');
            del.connect('clicked', () => {
                draft.repos.names.splice(i, 1);
                renderRepos();
            });
            r.add_suffix(del);
            repoGroup.add(r);
            repoRows.push(r);
        });
        // keep the "add" rows last
        repoGroup.remove(pickRow);
        repoGroup.remove(manualRow);
        repoGroup.add(pickRow);
        repoGroup.add(manualRow);
    };

    const addRepo = name => {
        name = name.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/$/, '');
        if (!/^[^/\s]+\/[^/\s]+$/.test(name)) {
            toast(`"${name}" should look like owner/name.`);
            return false;
        }
        if (!draft.repos.names.some(n => eqi(n, name)))
            draft.repos.names.push(name);
        renderRepos();
        return true;
    };

    const renderColumns = (options, error = null) => {
        columnRows.forEach(r => columnsRow.remove(r));
        columnRows = [];
        columnChoices = options;
        const selected = new Set((draft.project?.activeStatuses ?? []).map(s => s.toLowerCase()));
        for (const name of options) {
            const r = new Adw.SwitchRow({title: esc(name), active: selected.has(name.toLowerCase())});
            r._column = name;
            columnsRow.add_row(r);
            columnRows.push(r);
        }
        const on = columnRows.filter(r => r.active).map(r => r._column);
        columnsRow.subtitle = esc(error ?? (on.length ? on.join(', ') : 'None selected'));
        columnRows.forEach(r => r.connect('notify::active', () => {
            const sel = columnRows.filter(x => x.active).map(x => x._column);
            columnsRow.subtitle = esc(sel.length ? sel.join(', ') : 'None selected');
        }));
    };

    const updateBoardSensitivity = () => {
        const has = !!draft.project;
        columnsRow.sensitive = has;
        statusFieldRow.sensitive = has;
        draftsRow.sensitive = has;
    };

    const loadColumns = async (pickDefaults = false) => {
        updateBoardSensitivity();
        if (!draft.project) {
            renderColumns([]);
            return;
        }
        const project = draft.project;
        columnsRow.subtitle = 'Loading columns…';
        try {
            const options = await catalog.listColumns(api(), project, statusFieldRow.text.trim() || 'Status');
            if (draft.project !== project)
                return;
            if (pickDefaults || project.activeStatuses.length === 0)
                project.activeStatuses = options.filter(o => /progress|review|block/i.test(o));
            renderColumns(options);
        } catch (e) {
            if (draft.project !== project)
                return;
            renderColumns(project.activeStatuses, `Could not load columns: ${e.message}`);
        }
    };

    let filling = false;
    const fillBoards = projects => {
        filling = true;
        boards = [null, ...projects];
        if (draft.project && !projects.some(p => sameProject(p, draft.project)))
            boards.push({...draft.project, title: 'Current board', closed: false});
        boardModel.splice(0, boardModel.get_n_items(), boards.map(p => (p ? projectLabel(p) : '(no board)')));
        const sel = draft.project ? boards.findIndex(p => p && sameProject(p, draft.project)) : 0;
        boardRow.selected = Math.max(0, sel);
        filling = false;
    };

    const loadCatalog = async () => {
        const gen = ++loadGen;
        boardGroup.description = 'Loading boards…';
        pickRow.subtitle = 'Loading…';
        fillBoards([]);

        const [projects, repos] = await Promise.allSettled([catalog.listProjects(api()), catalog.listRepos(api())]);
        if (gen !== loadGen)
            return;

        if (projects.status === 'fulfilled') {
            fillBoards(projects.value.projects);
            boardGroup.description = esc(projects.value.note ?? 'Optional. Board columns decide each person\'s status.');
        } else {
            boardGroup.description = esc(`Could not load boards: ${projects.reason.message}`);
        }

        if (repos.status === 'fulfilled') {
            repoChoices = repos.value;
            filling = true;
            pickModel.splice(0, pickModel.get_n_items(), ['Choose…', ...repoChoices]);
            pickRow.selected = 0;
            filling = false;
            pickRow.subtitle = `${repoChoices.length} repositories`;
        } else {
            pickRow.subtitle = esc(`Could not load: ${repos.reason.message}`);
        }
        loadColumns();
    };

    // ---------------------------------------------------------------- events

    accountRow.connect('notify::selected', () => {
        if (filling)
            return;
        draft.account = accounts[accountRow.selected] ?? null;
        loadCatalog();
    });

    boardRow.connect('notify::selected', () => {
        if (filling)
            return;
        const p = boards[boardRow.selected] ?? null;
        if (sameProject(p, draft.project))
            return;
        draft.project = p ? {
            ownerType: p.ownerType,
            owner: p.owner,
            number: p.number,
            statusField: statusFieldRow.text.trim() || 'Status',
            activeStatuses: [],
            includeDrafts: draftsRow.active,
        } : null;
        loadColumns(true);
    });

    statusFieldRow.connect('apply', () => loadColumns(true));

    pickRow.connect('notify::selected', () => {
        if (filling || pickRow.selected === 0 || pickRow.selected === Gtk.INVALID_LIST_POSITION)
            return;
        const name = repoChoices[pickRow.selected - 1];
        if (name)
            addRepo(name);
        pickRow.selected = 0;
    });

    manualRow.connect('apply', () => {
        if (addRepo(manualRow.text))
            manualRow.text = '';
    });

    cancel.connect('clicked', () => dialog.close());

    save.connect('clicked', () => {
        const name = nameRow.text.trim();
        if (!name) {
            toast('Give the view a name.');
            return;
        }
        const all = readViews(settings);
        if (all.some((v, i) => i !== index && eqi(v.name, name))) {
            toast(`There is already a view named "${name}".`);
            return;
        }
        if (manualRow.text.trim() && !addRepo(manualRow.text))
            return;

        let project = null;
        if (draft.project) {
            const active = columnChoices !== null
                ? columnRows.filter(r => r.active).map(r => r._column)
                : draft.project.activeStatuses;
            if (active.length === 0) {
                toast('Select at least one active board column.');
                return;
            }
            project = {
                ...draft.project,
                statusField: statusFieldRow.text.trim() || 'Status',
                activeStatuses: active,
                includeDrafts: draftsRow.active,
            };
        }
        if (!project && draft.repos.names.length === 0) {
            toast('Pick a board or at least one repository.');
            return;
        }

        const view = normalizeView({
            name,
            account: draft.account,
            project,
            repos: draft.repos.names.length > 0 || !project ? {
                names: draft.repos.names,
                includePullRequests: prsRow.active,
                includeAssignedIssues: issuesRow.active,
                commitDays: Math.round(commitRow.value),
                blockedLabels: labelsRow.text.split(',').map(s => s.trim()).filter(Boolean),
            } : null,
            ci: {enabled: ciRow.active, deployEnvironment: envRow.text.trim()},
        });

        if (index === null)
            all.push(view);
        else
            all[index] = view;
        writeViews(settings, all);
        settings.set_string('active-view', name); // the view you edited becomes the one shown
        dialog.close();
    });

    // ---------------------------------------------------------------- start

    renderRepos();
    renderColumns(draft.project?.activeStatuses ?? []);
    updateBoardSensitivity();
    dialog.present(window);

    catalog.listLogins().then(({logins}) => {
        filling = true;
        for (const l of logins) {
            accounts.push(l.login);
            accountModel.append(l.active ? `${l.login} (active in gh)` : l.login);
        }
        if (draft.account && !accounts.some(a => eqi(a, draft.account))) {
            accounts.push(draft.account);
            accountModel.append(`${draft.account} (not signed in)`);
        }
        accountRow.selected = Math.max(0, accounts.findIndex(a => a !== null && eqi(a, draft.account)));
        filling = false;
        loadCatalog();
    }).catch(() => loadCatalog());
}

// ==================================================================== general page

function generalPage(window, settings, watch) {
    const page = new Adw.PreferencesPage({title: 'General', icon_name: 'preferences-system-symbolic'});

    const intRow = (key, title, subtitle, min, max) => {
        const r = Adw.SpinRow.new_with_range(min, max, 1);
        r.title = title;
        r.subtitle = subtitle;
        r.value = settings.get_int(key);
        r.connect('notify::value', () => {
            if (settings.get_int(key) !== Math.round(r.value))
                settings.set_int(key, Math.round(r.value));
        });
        watch(`changed::${key}`, () => {
            r.value = settings.get_int(key);
        });
        return r;
    };
    const boolRow = (key, title, subtitle) => {
        const r = new Adw.SwitchRow({title, subtitle});
        settings.bind(key, r, 'active', Gio.SettingsBindFlags.DEFAULT);
        return r;
    };

    const refresh = new Adw.PreferencesGroup({
        title: 'Updates',
        description: 'Every 15 seconds GhTray asks GitHub whether anything changed (unchanged answers don\'t count ' +
            'against the rate limit) and refreshes when it did. It also does a full refresh on this interval.',
    });
    refresh.add(intRow('poll-minutes', 'Full refresh every (minutes)', '', 1, 1440));
    page.add(refresh);

    const notes = new Adw.PreferencesGroup({title: 'Notifications'});
    notes.add(boolRow('notify-main-failed', 'Default branch fails', 'When the checks on the default branch go red'));
    notes.add(boolRow('notify-main-fixed', 'Default branch fixed', 'When the default branch is green again after failing'));
    notes.add(boolRow('notify-review-requested', 'Review requested', 'When someone asks for your review'));
    notes.add(boolRow('notify-assigned', 'Assigned to you', 'When an issue or pull request is assigned to you'));
    notes.add(boolRow('notify-my-pr-review', 'Review on your pull request', 'When your pull request is approved or gets changes requested'));
    notes.add(boolRow('notify-my-pr-checks', 'Checks fail on your pull request', 'When the checks on one of your pull requests go red'));
    page.add(notes);

    // ---- do not disturb (also in the dropdown, with "pause for…")
    const dndGroup = new Adw.PreferencesGroup();
    const dndRow = new Adw.SwitchRow({title: 'Do not disturb', subtitle: 'Mute all GhTray notifications'});
    let syncing = false;
    const renderDnd = () => {
        const until = settings.get_int64('dnd-until');
        const on = until === -1 || until > Math.floor(Date.now() / 1000);
        syncing = true;
        dndRow.active = on;
        syncing = false;
        dndRow.subtitle = on && until > 0
            ? `Muted until ${GLib.DateTime.new_from_unix_local(until).format('%a %H:%M')}`
            : 'Mute all GhTray notifications';
    };
    dndRow.connect('notify::active', () => {
        if (!syncing)
            settings.set_int64('dnd-until', dndRow.active ? -1 : 0);
    });
    watch('changed::dnd-until', renderDnd);
    renderDnd();
    dndGroup.add(dndRow);
    page.add(dndGroup);

    // ---- repo folder
    const folderGroup = new Adw.PreferencesGroup({
        title: 'Repo folder',
        description: 'Optional. A local clone: its repository is added in front of the active view, ' +
            'and the CI/CD section shows the runs of your checked-out branch.',
    });
    const folderRow = new Adw.ActionRow({title: 'Folder'});
    const choose = new Gtk.Button({label: 'Choose…', valign: Gtk.Align.CENTER});
    const clear = new Gtk.Button({icon_name: 'edit-clear-symbolic', valign: Gtk.Align.CENTER, tooltip_text: 'Forget'});
    clear.add_css_class('flat');
    folderRow.add_suffix(clear);
    folderRow.add_suffix(choose);
    folderGroup.add(folderRow);
    page.add(folderGroup);

    const renderFolder = async () => {
        const path = settings.get_string('repo-folder');
        clear.visible = !!path;
        folderRow.title = path ? esc(path) : 'No folder';
        folderRow.subtitle = path ? 'Checking…' : '';
        if (!path)
            return;
        const info = await detectRepoFolder(path);
        if (settings.get_string('repo-folder') !== path)
            return;
        folderRow.subtitle = esc(info
            ? `${info.repo}${info.branch ? ` · branch ${info.branch}` : ''}`
            : 'No GitHub "origin" remote found in this folder');
    };
    choose.connect('clicked', async () => {
        const dlg = new Gtk.FileDialog({title: 'Choose a local clone of a GitHub repository'});
        const current = settings.get_string('repo-folder');
        if (current)
            dlg.initial_folder = Gio.File.new_for_path(current);
        try {
            const folder = await dlg.select_folder(window, null);
            if (folder?.get_path())
                settings.set_string('repo-folder', folder.get_path());
        } catch {
            // dismissed
        }
    });
    clear.connect('clicked', () => settings.set_string('repo-folder', ''));
    watch('changed::repo-folder', renderFolder);
    renderFolder();

    return page;
}

// ==================================================================== appearance page

/** A ComboRow bound to a string key; `choices` is [[value, label], ...]. */
function choiceRow(settings, watch, key, title, subtitle, choices) {
    const r = new Adw.ComboRow({title, subtitle, model: Gtk.StringList.new(choices.map(c => c[1]))});
    const sync = () => {
        const i = choices.findIndex(c => c[0] === settings.get_string(key));
        r.selected = Math.max(0, i);
    };
    sync();
    r.connect('notify::selected', () => {
        const value = choices[r.selected]?.[0];
        if (value && settings.get_string(key) !== value)
            settings.set_string(key, value);
    });
    watch(`changed::${key}`, sync);
    return r;
}

function appearancePage(settings, watch) {
    const page = new Adw.PreferencesPage({title: 'Appearance', icon_name: 'applications-graphics-symbolic'});
    const switchRow = (key, title, subtitle = '') => {
        const r = new Adw.SwitchRow({title, subtitle});
        settings.bind(key, r, 'active', Gio.SettingsBindFlags.DEFAULT);
        return r;
    };
    const spinRow = (key, title, subtitle, min, max, step = 1) => {
        const r = Adw.SpinRow.new_with_range(min, max, step);
        r.title = title;
        r.subtitle = subtitle;
        r.value = settings.get_int(key);
        r.connect('notify::value', () => {
            if (settings.get_int(key) !== Math.round(r.value))
                settings.set_int(key, Math.round(r.value));
        });
        watch(`changed::${key}`, () => {
            r.value = settings.get_int(key);
        });
        return r;
    };

    // ---- top bar
    const bar = new Adw.PreferencesGroup({title: 'Top bar'});
    bar.add(choiceRow(settings, watch, 'panel-style', 'Style', 'How the button in the top bar looks', [
        ['faces', 'Faces, count and CI dot'],
        ['compact', 'Icon, count and CI dot'],
        ['text', 'Text ("3 active · main")'],
        ['minimal', 'CI dot only'],
    ]));
    const faces = spinRow('panel-faces', 'Faces', 'People with active work; 0 shows only the count', 0, 8);
    const syncFaces = () => {
        faces.sensitive = settings.get_string('panel-style') === 'faces';
    };
    watch('changed::panel-style', syncFaces);
    syncFaces();
    bar.add(faces);
    bar.add(switchRow('panel-review-badge', 'Review badge', 'Show how many pull requests wait for your review'));
    page.add(bar);

    // ---- colours
    const colours = new Adw.PreferencesGroup({title: 'Colours'});
    colours.add(choiceRow(settings, watch, 'color-scheme', 'Colour scheme', 'Colours of status dots, checks and badges',
        Object.entries(PALETTES).map(([id, p]) => [id, p.label])));
    page.add(colours);

    // ---- dropdown
    const dropdown = new Adw.PreferencesGroup({title: 'Dropdown'});
    dropdown.add(choiceRow(settings, watch, 'popup-layout', 'Layout', '', [
        ['tabs', 'Tabs (Team · Mine · Project)'],
        ['list', 'One list'],
    ]));
    dropdown.add(choiceRow(settings, watch, 'popup-density', 'Density', '', [
        ['comfortable', 'Comfortable'],
        ['compact', 'Compact'],
    ]));
    dropdown.add(spinRow('popup-width', 'Width (pixels)', '', 320, 640, 10));
    page.add(dropdown);

    // ---- sections
    const sections = new Adw.PreferencesGroup({title: 'Sections', description: 'Choose what the dropdown shows.'});
    sections.add(switchRow('show-team', 'Team', 'Faces and what each person works on'));
    sections.add(switchRow('show-my-work', 'My work', 'Issues and pull requests assigned to you, and pull requests you opened'));
    sections.add(choiceRow(settings, watch, 'my-work-scope', 'My work shows', '', [
        ['view', 'Items in this view (its repositories or board owner)'],
        ['all', 'Everything on GitHub'],
    ]));
    sections.add(switchRow('show-reviews', 'Waiting for your review'));
    sections.add(switchRow('show-overview', 'Project overview', 'Open PRs and issues, review states and board columns'));
    sections.add(switchRow('show-ci', 'CI/CD', 'Default branch, workflow runs and deployment'));
    sections.add(switchRow('show-milestones', 'Milestones', 'What is due now and next, with progress and commits'));
    page.add(sections);

    return page;
}
