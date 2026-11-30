// Port of GhTray's GitHubClient.cs: builds a Snapshot (people, their work, CI, review requests).

import {ConfigError, GitHubError, isExpected} from './api.js';
import {COLUMN_COLOR, EMPTY_CHECKS, UNASSIGNED, eqi, isUnassigned, parseDate} from './model.js';
import {primaryRepo} from './config.js';

const CHECKS_FRAGMENT = `
fragment Checks on Commit {
  committedDate
  statusCheckRollup {
    state
    contexts(first: 1) {
      totalCount
      checkRunCountsByState { state count }
      statusContextCountsByState { state count }
    }
  }
}`;

const FRAGMENTS = `${CHECKS_FRAGMENT}
fragment PrFields on PullRequest {
  title number url updatedAt isDraft headRefName reviewDecision
  repository { nameWithOwner }
  labels(first: 10) { nodes { name } }
  author { login avatarUrl }
  assignees(first: 10) { nodes { login avatarUrl } }
  commits(last: 1) { nodes { commit { ...Checks } } }
  closingIssuesReferences(first: 5) { nodes { number title url repository { nameWithOwner } } }
}
fragment IssueFields on Issue {
  title number url updatedAt
  repository { nameWithOwner }
  labels(first: 10) { nodes { name } }
  assignees(first: 10) { nodes { login avatarUrl } }
  closedByPullRequestsReferences(first: 5) {
    nodes { number url isDraft headRefName reviewDecision commits(last: 1) { nodes { commit { ...Checks } } } }
  }
}`;

const PROJECT_QUERY = `
query($login: String!, $number: Int!, $status: String!, $cursor: String) {
  owner: __ROOT__(login: $login) {
    projectV2(number: $number) {
      title
      url
      field(name: $status) { ... on ProjectV2SingleSelectField { options { name color } } }
      items(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          updatedAt
          fieldValueByName(name: $status) {
            ... on ProjectV2ItemFieldSingleSelectValue { name }
          }
          content {
            __typename
            ... on Issue       { state ...IssueFields }
            ... on PullRequest { state ...PrFields }
            ... on DraftIssue  { title updatedAt assignees(first: 10) { nodes { login avatarUrl } } }
          }
        }
      }
    }
  }
}`;

const REPO_QUERY = `
query($owner: String!, $name: String!, $issues: Boolean!, $history: Boolean!,
      $since: GitTimestamp, $deploy: Boolean!, $envs: [String!]) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    url
    pullRequests(states: OPEN, first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
      totalCount
      nodes { ...PrFields }
    }
    openIssues: issues(states: OPEN) { totalCount }
    issues(states: OPEN, first: 50, filterBy: { assignee: "*" }, orderBy: { field: UPDATED_AT, direction: DESC }) @include(if: $issues) {
      nodes { ...IssueFields }
    }
    defaultBranchRef {
      name
      target {
        ... on Commit {
          oid
          messageHeadline
          author { user { login } name }
          ...Checks
          history(first: 100, since: $since) @include(if: $history) {
            nodes { committedDate author { name user { login avatarUrl } } }
          }
        }
      }
    }
    deployments(first: 1, environments: $envs, orderBy: { field: CREATED_AT, direction: DESC }) @include(if: $deploy) {
      nodes { commitOid createdAt }
    }
    milestones(states: OPEN, first: 20, orderBy: { field: DUE_DATE, direction: ASC }) {
      nodes { ...MilestoneFields }
    }
  }
}`;

const VIEWER_QUERY = `
query($reviewQ: String!, $assignedQ: String!, $authoredQ: String!, $mergedQ: String!, $merged: Boolean!) {
  viewer { login }
  reviews: search(query: $reviewQ, type: ISSUE, first: 20) {
    nodes { ... on PullRequest { number title url repository { nameWithOwner } author { login } } }
  }
  assigned: search(query: $assignedQ, type: ISSUE, first: 30) {
    issueCount
    nodes { __typename ...MineIssue ...MinePr }
  }
  authored: search(query: $authoredQ, type: ISSUE, first: 30) {
    issueCount
    nodes { __typename ...MinePr }
  }
  merged: search(query: $mergedQ, type: ISSUE, first: 1) @include(if: $merged) { issueCount }
}
fragment MinePr on PullRequest {
  number title url updatedAt isDraft reviewDecision headRefName
  repository { nameWithOwner }
  commits(last: 1) { nodes { commit { ...Checks } } }
  closingIssuesReferences(first: 5) { nodes { url } }
}
fragment MineIssue on Issue {
  number title url updatedAt
  repository { nameWithOwner }
  closedByPullRequestsReferences(first: 5) { nodes { url } }
}${CHECKS_FRAGMENT}`;

const MILESTONE_FIELDS = `
fragment MilestoneFields on Milestone {
  number title url description dueOn
  openIssues: issues(states: OPEN) { totalCount }
  closedIssues: issues(states: CLOSED) { totalCount }
  openPrs: pullRequests(states: OPEN) { totalCount }
  closedPrs: pullRequests(states: [CLOSED, MERGED]) { totalCount }
}`;

const MILESTONE_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    milestone(number: $number) {
      ...MilestoneFields
      issues(first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
        nodes {
          number title url state updatedAt closedAt
          assignees(first: 3) { nodes { login } }
          labels(first: 10) { nodes { name } }
          closedByPullRequestsReferences(first: 3) { nodes { isDraft } }
        }
      }
      # No orderBy here: GitHub fails Milestone.pullRequests with any orderBy ("Something went wrong").
      # Default order is oldest first, so take the last 30 for the newest ones.
      pullRequests(last: 30) {
        nodes {
          number title url state isDraft updatedAt closedAt
          author { login }
          labels(first: 10) { nodes { name } }
          commits(last: 30) {
            totalCount
            nodes { commit { oid abbreviatedOid messageHeadline committedDate url author { name user { login } } } }
          }
        }
      }
    }
  }
}${MILESTONE_FIELDS}`;

const BOARD_STAMP_QUERY = `
query($login: String!, $number: Int!) { owner: __ROOT__(login: $login) { projectV2(number: $number) { updatedAt } } }`;

const nodes = conn => (Array.isArray(conn?.nodes) ? conn.nodes.filter(n => n && typeof n === 'object') : []);

/** Case-insensitive map keyed by login, keeping the first spelling seen. */
class LoginMap extends Map {
    getLogin(login) {
        return super.get(login.toLowerCase());
    }

    setLogin(login, value) {
        return super.set(login.toLowerCase(), value);
    }

    hasLogin(login) {
        return super.has(login.toLowerCase());
    }
}

/** A fresh change tracker. Replace it when the sources change. */
export const newTracker = () => ({etags: new Map(), boardStamp: null});

export class GitHubClient {
    /**
     * @param {object} cfg  resolved config (see config.js loadConfig)
     * @param {import('./api.js').Api} api
     */
    constructor(cfg, api) {
        this.cfg = cfg;
        this.api = api;
    }

    /**
     * Fetches every source. A source that fails (no access, missing scope, typo) becomes a warning,
     * as long as at least one other source worked; if they all fail, the first error is thrown.
     *
     * @param {{repo: string, branch: string|null}|null} folder
     */
    async fetch(folder) {
        const cfg = this.cfg;
        const items = [];
        const avatars = new LoginMap();
        const lastActive = new LoginMap();
        const warnings = [];
        let firstError = null;
        let succeeded = 0;
        let title = null;
        let boardUrl = null;
        let columns = null;
        let onBoard = null;
        const repoStats = [];
        let milestones = null; // null: no repositories in this view, so no milestones to look at

        const fail = (what, e) => {
            if (!isExpected(e))
                throw e;
            firstError ??= e;
            warnings.push(`${what}: ${e.message}`);
        };

        if (cfg.project) {
            const p = cfg.project;
            try {
                const projectItems = [];
                const r = await this._fetchProject(p, projectItems, avatars);
                items.push(...projectItems);
                title = r.title;
                boardUrl = r.url;
                columns = r.columns;
                onBoard = r.onBoard;
                succeeded++;
            } catch (e) {
                fail(`${p.owner} project #${p.number}`, e);
            }
        }

        let ci = null;
        if (cfg.repos?.names.length > 0) {
            const r = cfg.repos;
            const primary = primaryRepo(cfg);
            const outcomes = await Promise.all(r.names.map(async name => {
                try {
                    return {name, result: await this._fetchRepo(name, r, cfg.ci, eqi(name, primary))};
                } catch (error) {
                    return {name, error};
                }
            }));

            for (const o of outcomes) {
                if (!o.result) {
                    fail(o.name, o.error);
                    continue;
                }
                succeeded++;
                items.push(...o.result.items);
                repoStats.push(o.result.stats);
                milestones = [...milestones ?? [], ...o.result.milestones];
                for (const [k, v] of o.result.avatars) {
                    if (!avatars.has(k))
                        avatars.set(k, v);
                }
                for (const [k, v] of o.result.lastActive) {
                    const cur = lastActive.get(k);
                    if (!cur || v.when > cur.when)
                        lastActive.set(k, v);
                }
                ci = o.result.ci ?? ci;
                boardUrl ??= o.result.url;
            }
            title ??= r.names.length === 1 ? r.names[0] : `${r.names.length} repositories`;

            if (ci && cfg.ci.enabled) {
                try {
                    ci = await this._addRuns(ci, folder && eqi(folder.repo, ci.repo) ? folder.branch : null);
                } catch (e) {
                    if (!isExpected(e))
                        throw e;
                    warnings.push(`CI runs: ${e.message}`);
                }
            }
        }

        if (succeeded === 0 && firstError) {
            throw firstError instanceof GitHubError
                ? new GitHubError(warnings[0])
                : new ConfigError(warnings[0]);
        }

        // Review requests and "my work" for this view's account.
        let viewer = null;
        let reviews = [];
        let mine = null;
        let mergedWeek = null;
        try {
            ({viewer, reviews, mine, mergedWeek} = await this._fetchViewer());
        } catch (e) {
            if (!isExpected(e))
                throw e;
            warnings.push(`Your reviews and work: ${e.message}`);
        }

        // ---- build people
        const people = new LoginMap();
        const get = login => {
            let p = people.getLogin(login);
            if (!p) {
                p = {login, avatarUrl: null, items: [], lastActive: null};
                people.setLogin(login, p);
            }
            return p;
        };

        const seen = new Set();
        for (const item of items) { // board items come first, so they win de-duplication
            const who = item.assignees.length > 0 ? item.assignees : [UNASSIGNED];
            for (const login of who) {
                const key = `${login.toLowerCase()}\n${item.url ?? `${item.kind}:${item.ref}:${item.title}`}`;
                if (seen.has(key))
                    continue;
                seen.add(key);
                get(login).items.push(item);
            }
        }
        for (const {login} of lastActive.values())
            get(login); // idle contributors

        for (const person of people.values()) {
            person.items = groupLinked(person.items);
            person.avatarUrl = avatars.getLogin(person.login) ?? null;
            person.lastActive = lastActive.getLogin(person.login)?.when ?? null;
            for (const i of person.items) {
                const c = i.pr?.lastCommitAt;
                if (c && (!person.lastActive || c > person.lastActive))
                    person.lastActive = c;
            }
        }

        const rank = p => (isUnassigned(p) ? 2 : p.items.length > 0 ? 0 : 1);
        const ordered = [...people.values()].sort((a, b) =>
            rank(a) - rank(b) || a.login.localeCompare(b.login, undefined, {sensitivity: 'base'}));

        return {
            title: title ?? 'GitHub',
            boardUrl,
            people: ordered,
            ci,
            reviews,
            viewer,
            mine,
            overview: buildOverview(columns, onBoard, repoStats, mergedWeek),
            milestones: milestones?.sort((a, b) =>
                (a.dueOn ?? Infinity) - (b.dueOn ?? Infinity) || a.title.localeCompare(b.title)) ?? null,
            fetchedAt: Date.now(),
            warnings,
        };
    }

    // ---------------------------------------------------------------- project board

    async _fetchProject(p, items, avatars) {
        const query = PROJECT_QUERY.replace('__ROOT__', p.ownerType) + FRAGMENTS; // ownerType is validated
        const active = new Set(p.activeStatuses.map(s => s.toLowerCase()));
        let cursor = null;
        let title = null;
        let url = null;
        let options = null;
        const counts = new Map(); // lower-case column name → {name, count}
        const onBoard = {openPrs: 0, openIssues: 0, drafts: 0};
        const NO_STATUS = '\u0000none';

        for (let page = 0; page < 50; page++) {
            const data = await this.api.query(query, {login: p.owner, number: p.number, status: p.statusField, cursor});
            const owner = data.owner;
            if (!owner)
                throw new GitHubError(`No ${p.ownerType} named "${p.owner}".`);
            const project = owner.projectV2;
            if (!project)
                throw new GitHubError(`Project #${p.number} not found for ${p.owner} (or the token lacks read:project).`);

            title = project.title ?? title;
            url = project.url ?? url;
            if (!options && Array.isArray(project.field?.options))
                options = project.field.options.filter(o => typeof o?.name === 'string');

            for (const node of nodes(project.items)) {
                const statusName = node.fieldValueByName?.name;
                const countKey = typeof statusName === 'string' ? statusName.toLowerCase() : NO_STATUS;
                const entry = counts.get(countKey) ?? {name: typeof statusName === 'string' ? statusName : 'No status', count: 0};
                entry.count++;
                counts.set(countKey, entry);
                const kind = node.content?.__typename;
                if (kind === 'PullRequest' && node.content.state === 'OPEN')
                    onBoard.openPrs++;
                else if (kind === 'Issue' && node.content.state === 'OPEN')
                    onBoard.openIssues++;
                else if (kind === 'DraftIssue')
                    onBoard.drafts++;

                if (typeof statusName !== 'string' || !active.has(statusName.toLowerCase()))
                    continue;
                const content = node.content;
                if (!content)
                    continue;

                const status = statusFromColumn(statusName);
                let item = null;
                if (content.__typename === 'Issue')
                    item = parseIssue(content, status, avatars, []);
                else if (content.__typename === 'PullRequest')
                    item = parsePr(content, status, avatars, []);
                else if (content.__typename === 'DraftIssue' && p.includeDrafts)
                    item = parseDraft(content, status, avatars);
                if (item)
                    items.push(item);
            }

            const info = project.items?.pageInfo;
            if (!info?.hasNextPage)
                break;
            cursor = info.endCursor;
        }

        // Board columns in the board's own order, with GitHub's option colours.
        const columns = [];
        for (const o of options ?? []) {
            const key = o.name.toLowerCase();
            columns.push({
                name: o.name,
                color: COLUMN_COLOR[o.color] ?? COLUMN_COLOR.GRAY,
                count: counts.get(key)?.count ?? 0,
                active: active.has(key),
            });
            counts.delete(key);
        }
        for (const [key, e] of counts) { // options that vanished, and items without a status
            columns.push({name: e.name, color: COLUMN_COLOR.GRAY, count: e.count, active: key !== NO_STATUS && active.has(key)});
        }

        return {title: title ?? `Project #${p.number}`, url: url ?? '', columns, onBoard};
    }

    // ---------------------------------------------------------------- repositories

    async _fetchRepo(fullName, r, ciOpts, isPrimary) {
        const [owner, name] = fullName.split('/');
        const env = ciOpts.deployEnvironment;
        const wantDeploy = isPrimary && ciOpts.enabled && !!env;
        const since = r.commitDays > 0
            ? new Date(Date.now() - r.commitDays * 86400000).toISOString().replace(/\.\d{3}Z$/, 'Z')
            : null;

        const data = await this.api.query(REPO_QUERY + FRAGMENTS + MILESTONE_FIELDS, {
            owner,
            name,
            issues: r.includeAssignedIssues,
            history: r.commitDays > 0,
            since,
            deploy: wantDeploy,
            envs: wantDeploy ? [env] : null,
        });

        const repo = data.repository;
        if (!repo)
            throw new GitHubError(`Repository ${fullName} not found (or no access).`);
        const repoName = repo.nameWithOwner ?? fullName;
        const url = repo.url ?? `https://github.com/${fullName}`;
        const items = [];
        const avatars = new LoginMap();
        const lastActive = new LoginMap();
        const blocked = r.blockedLabels;

        const prNodes = nodes(repo.pullRequests);
        const stats = {
            repo: repoName,
            url,
            openPrs: Number.isInteger(repo.pullRequests?.totalCount) ? repo.pullRequests.totalCount : prNodes.length,
            openIssues: Number.isInteger(repo.openIssues?.totalCount) ? repo.openIssues.totalCount : null,
            sampled: prNodes.length, // the breakdown below covers the 50 most recently updated PRs
            drafts: 0,
            awaitingReview: 0,
            approved: 0,
            changesRequested: 0,
            failing: 0,
        };
        for (const pr of prNodes) {
            const info = parsePrInfo(pr);
            if (info.isDraft)
                stats.drafts++;
            else if (info.reviewDecision === 'APPROVED')
                stats.approved++;
            else if (info.reviewDecision === 'CHANGES_REQUESTED')
                stats.changesRequested++;
            else
                stats.awaitingReview++;
            if (info.checks.state === 'failure')
                stats.failing++;

            if (!r.includePullRequests)
                continue;
            const item = parsePr(pr, null, avatars, blocked);
            if (item)
                items.push(item);
        }
        for (const issue of nodes(repo.issues)) {
            const item = parseIssue(issue, null, avatars, blocked);
            if (item)
                items.push(item);
        }

        let ci = null;
        const branch = repo.defaultBranchRef;
        const head = branch?.target;
        if (head) {
            for (const c of nodes(head.history)) {
                const user = c.author?.user;
                const login = user?.login;
                if (!login)
                    continue;
                if (user.avatarUrl && !avatars.hasLogin(login))
                    avatars.setLogin(login, user.avatarUrl);
                const d = parseDate(c.committedDate);
                const cur = lastActive.getLogin(login);
                if (d && (!cur || d > cur.when))
                    lastActive.setLogin(login, {login, when: d});
            }

            if (isPrimary && ciOpts.enabled) {
                const defaultBranch = branch.name ?? 'main';
                let deploy = null;
                const deps = nodes(repo.deployments);
                if (deps.length > 0) {
                    const sha = deps[0].commitOid ?? '';
                    const behind = await this._commitsBehind(repoName, sha, defaultBranch);
                    deploy = {
                        environment: env,
                        sha: sha.slice(0, 7),
                        when: parseDate(deps[0].createdAt) ?? Date.now(),
                        behind,
                        url: `${url}/deployments/${encodeURIComponent(env)}`,
                    };
                }

                const author = head.author;
                ci = {
                    repo: repoName,
                    repoUrl: url,
                    actionsUrl: `${url}/actions`,
                    defaultBranch,
                    mainState: parseChecks(head).state,
                    mainSha: head.oid ?? null,
                    mainHeadline: head.messageHeadline ?? null,
                    mainAuthor: author?.user?.login ?? author?.name ?? null,
                    runs: [],
                    currentBranch: null,
                    currentBranchRun: null,
                    deploy,
                };
            }
        }

        const milestones = nodes(repo.milestones).map(m => parseMilestone(m, repoName));

        return {url, items, avatars, lastActive, ci, stats, milestones};
    }

    // ---------------------------------------------------------------- CI (REST)

    async _addRuns(ci, currentBranch) {
        const runs = await this._getRuns(`repos/${ci.repo}/actions/runs?per_page=6`);
        let branchRun = null;
        if (currentBranch && !eqi(currentBranch, ci.defaultBranch)) {
            const list = await this._getRuns(`repos/${ci.repo}/actions/runs?per_page=1&branch=${encodeURIComponent(currentBranch)}`);
            branchRun = list[0] ?? null;
        }

        // Repos without the rollup (no checks on the head commit) fall back to the latest default-branch run.
        let state = ci.mainState;
        const mainRun = runs.find(r => r.branch === ci.defaultBranch);
        if (state === 'none' && mainRun)
            state = mainRun.state;

        return {...ci, runs, currentBranch, currentBranchRun: branchRun, mainState: state};
    }

    async _getRuns(path) {
        const root = await this.api.rest(path);
        const list = [];
        for (const r of Array.isArray(root?.workflow_runs) ? root.workflow_runs : []) {
            const running = r.status !== 'completed';
            let state = 'pending';
            if (!running) {
                switch (r.conclusion) {
                case 'success': case 'neutral': case 'skipped':
                    state = 'success';
                    break;
                case 'failure': case 'timed_out': case 'startup_failure': case 'action_required':
                    state = 'failure';
                    break;
                default:
                    state = 'none'; // cancelled / stale
                }
            }
            const started = parseDate(r.run_started_at) ?? parseDate(r.created_at) ?? Date.now();
            list.push({
                name: r.name ?? 'workflow',
                branch: r.head_branch ?? '',
                state,
                running,
                when: started,
                duration: running ? null : (parseDate(r.updated_at) ?? started) - started,
                actor: r.actor?.login ?? null,
                url: r.html_url ?? '',
            });
        }
        return list;
    }

    async _commitsBehind(repo, sha, branch) {
        if (!sha)
            return null;
        const root = await this.api.rest(`repos/${repo}/compare/${sha}...${encodeURIComponent(branch)}`);
        return Number.isInteger(root?.ahead_by) ? root.ahead_by : null;
    }

    // ---------------------------------------------------------------- viewer + review requests

    /** Search qualifiers for "this view": its repositories, else the board's owner. */
    _viewScope() {
        const repos = this.cfg.repos?.names ?? [];
        if (repos.length > 0)
            return repos.map(r => `repo:${r}`).join(' ');
        const p = this.cfg.project;
        if (p)
            return `${p.ownerType === 'user' ? 'user' : 'org'}:${p.owner}`;
        return '';
    }

    async _fetchViewer() {
        const repos = this.cfg.repos?.names ?? [];
        const repoScope = repos.map(r => `repo:${r}`).join(' ');
        const mineScope = this.cfg.myWorkScope === 'all' ? '' : this._viewScope();
        const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
        const data = await this.api.query(VIEWER_QUERY, {
            reviewQ: `is:open is:pr archived:false review-requested:@me ${repoScope}`.trim(),
            assignedQ: `is:open archived:false assignee:@me sort:updated-desc ${mineScope}`.trim(),
            authoredQ: `is:open is:pr archived:false author:@me sort:updated-desc ${mineScope}`.trim(),
            mergedQ: `is:pr is:merged merged:>=${weekAgo} ${repoScope}`,
            merged: repos.length > 0,
        });

        // ---- my work: authored PRs, then assigned PRs and issues (one entry per URL)
        const mineItems = new Map();
        const addMine = (n, role) => {
            if (!n?.url || mineItems.has(n.url))
                return;
            const isPr = n.__typename === 'PullRequest';
            if (!isPr && n.__typename !== 'Issue')
                return;
            const info = isPr ? parsePrInfo(n) : null;
            mineItems.set(n.url, {
                kind: isPr ? 'pr' : 'issue',
                role,
                repo: n.repository?.nameWithOwner ?? '',
                number: n.number ?? 0,
                title: n.title ?? '',
                url: n.url,
                updatedAt: parseDate(n.updatedAt) ?? 0,
                isDraft: info?.isDraft ?? false,
                reviewDecision: info?.reviewDecision ?? null,
                checks: info?.checks ?? EMPTY_CHECKS,
                branch: info?.branch ?? null,
                // URLs of the issues this PR closes, or of the open PRs that close this issue
                linked: nodes(isPr ? n.closingIssuesReferences : n.closedByPullRequestsReferences)
                    .map(l => l.url).filter(u => typeof u === 'string'),
            });
        };
        for (const n of nodes(data.authored))
            addMine(n, 'author');
        for (const n of nodes(data.assigned))
            addMine(n, 'assignee');
        const kindRank = i => (i.kind === 'pr' ? 0 : 1);
        const mine = {
            items: [...mineItems.values()].sort((a, b) => kindRank(a) - kindRank(b) || b.updatedAt - a.updatedAt),
            assignedCount: Number.isInteger(data.assigned?.issueCount) ? data.assigned.issueCount : 0,
            authoredCount: Number.isInteger(data.authored?.issueCount) ? data.authored.issueCount : 0,
            scoped: mineScope !== '',
        };
        const mergedWeek = Number.isInteger(data.merged?.issueCount) ? data.merged.issueCount : null;

        const reviews = [];
        for (const n of nodes(data.search)) {
            if (n.url && !reviews.some(r => r.url === n.url)) {
                reviews.push({
                    repo: n.repository?.nameWithOwner ?? '',
                    number: n.number ?? 0,
                    title: n.title ?? '',
                    url: n.url,
                    author: n.author?.login ?? null,
                });
            }
        }
        return {viewer: data.viewer?.login ?? null, reviews, mine, mergedWeek};
    }

    // ---------------------------------------------------------------- milestone detail (on demand)

    /**
     * One milestone with its issues, PRs and the commits on those PRs.
     * Open items get a status: blocked (label), in-review (open non-draft PR), in-progress (assigned or draft PR), todo.
     */
    async fetchMilestone(repoName, number) {
        const [owner, name] = repoName.split('/');
        const data = await this.api.query(MILESTONE_QUERY, {owner, name, number});
        const n = data.repository?.milestone;
        if (!n)
            throw new GitHubError(`Milestone #${number} not found in ${repoName}.`);
        const blocked = this.cfg.repos?.blockedLabels ?? [];
        const m = parseMilestone(n, repoName);

        const items = [];
        for (const i of nodes(n.issues)) {
            const open = i.state === 'OPEN';
            const prs = nodes(i.closedByPullRequestsReferences);
            items.push({
                kind: 'issue',
                number: i.number ?? 0,
                title: i.title ?? '',
                url: i.url ?? null,
                open,
                status: !open ? 'done'
                    : hasLabel(i, blocked) ? 'blocked'
                        : prs.some(p => !p.isDraft) ? 'in-review'
                            : prs.length > 0 || nodes(i.assignees).length > 0 ? 'in-progress'
                                : 'todo',
                who: nodes(i.assignees).map(a => a.login).filter(Boolean),
                updatedAt: parseDate(i.updatedAt) ?? 0,
                closedAt: parseDate(i.closedAt),
            });
        }

        const commits = new Map(); // oid → commit
        let commitCount = 0;
        for (const pr of nodes(n.pullRequests)) {
            const open = pr.state === 'OPEN';
            items.push({
                kind: 'pr',
                number: pr.number ?? 0,
                title: pr.title ?? '',
                url: pr.url ?? null,
                open,
                status: !open ? 'done' : hasLabel(pr, blocked) ? 'blocked' : pr.isDraft ? 'in-progress' : 'in-review',
                who: pr.author?.login ? [pr.author.login] : [],
                updatedAt: parseDate(pr.updatedAt) ?? 0,
                closedAt: parseDate(pr.closedAt),
            });
            commitCount += Number.isInteger(pr.commits?.totalCount) ? pr.commits.totalCount : 0;
            for (const {commit: c} of nodes(pr.commits)) {
                if (!c?.oid || commits.has(c.oid))
                    continue;
                commits.set(c.oid, {
                    sha: c.abbreviatedOid ?? c.oid.slice(0, 7),
                    headline: c.messageHeadline ?? '',
                    url: c.url ?? pr.url ?? null,
                    when: parseDate(c.committedDate) ?? 0,
                    author: c.author?.user?.login ?? c.author?.name ?? null,
                    pr: pr.number ?? 0,
                    prState: pr.state === 'MERGED' ? 'merged' : open ? 'open' : 'closed',
                });
            }
        }

        // Open work counts come from the fetched items, scaled down to fit the exact totals.
        const breakdown = {'done': m.done, 'in-review': 0, 'in-progress': 0, 'blocked': 0, 'todo': 0};
        for (const i of items) {
            if (i.open)
                breakdown[i.status]++;
        }
        const openFetched = items.filter(i => i.open).length;
        breakdown.todo += Math.max(0, m.total - m.done - openFetched); // open items beyond the fetched pages

        return {
            ...m,
            items,
            breakdown,
            commits: [...commits.values()].sort((a, b) => b.when - a.when),
            commitCount,
            fetchedAt: Date.now(),
        };
    }

    // ================================================================ change detection

    /**
     * Cheap "did anything change?" check, run every 15 s between full refreshes:
     * - per repo, conditional GETs (ETag) on recently updated issues/PRs, workflow runs and default-branch
     *   commits. An unchanged answer is "304 Not Modified", which GitHub doesn't count against the rate limit;
     * - for the board, its updatedAt stamp (1 GraphQL point), which moves whenever any item changes.
     * The first call only records the current state and returns false.
     */
    async hasChanges(tracker) {
        const checks = [];
        for (const repo of this.cfg.repos?.names ?? []) {
            checks.push(this._etagChanged(tracker, `repos/${repo}/issues?state=all&sort=updated&direction=desc&per_page=1`));
            checks.push(this._etagChanged(tracker, `repos/${repo}/actions/runs?per_page=1`));
            checks.push(this._etagChanged(tracker, `repos/${repo}/commits?per_page=1`));
        }
        if (this.cfg.project)
            checks.push(this._boardChanged(tracker, this.cfg.project));
        const results = await Promise.all(checks);
        return results.some(Boolean);
    }

    async _etagChanged(tracker, path) {
        const known = tracker.etags.get(path) ?? null;
        try {
            const {status, etag} = await this.api.conditionalGet(path, known);
            if (status === 304 || status < 200 || status >= 300 || !etag)
                return false;
            tracker.etags.set(path, etag);
            return known !== null && etag !== known;
        } catch (e) {
            if (isExpected(e))
                return false; // offline: the regular refresh reports it
            throw e;
        }
    }

    async _boardChanged(tracker, p) {
        try {
            const data = await this.api.query(BOARD_STAMP_QUERY.replace('__ROOT__', p.ownerType), {login: p.owner, number: p.number});
            const stamp = data.owner?.projectV2?.updatedAt;
            if (!stamp)
                return false;
            const changed = tracker.boardStamp !== null && stamp !== tracker.boardStamp;
            tracker.boardStamp = stamp;
            return changed;
        } catch (e) {
            if (isExpected(e))
                return false;
            throw e;
        }
    }
}

// ================================================================ node parsing

function statusFromColumn(name) {
    const n = name.toLowerCase();
    if (n.includes('review'))
        return 'in-review';
    if (n.includes('block'))
        return 'blocked';
    return 'in-progress';
}

function parseIssue(n, boardStatus, avatars, blockedLabels) {
    const assignees = parseAssignees(n, avatars);
    const prs = nodes(n.closedByPullRequestsReferences).map(parsePrInfo);
    const pr = prs[0] ?? null;
    const status = boardStatus ??
        (hasLabel(n, blockedLabels) ? 'blocked'
            : prs.some(p => !p.isDraft) ? 'in-review'
                : 'in-progress');
    return {
        kind: 'issue',
        status,
        ref: `${n.repository?.nameWithOwner ?? ''}#${n.number ?? 0}`,
        title: n.title ?? '',
        url: n.url ?? null,
        updatedAt: parseDate(n.updatedAt) ?? 0,
        pr,
        prs,
        issues: [],
        assignees,
    };
}

function parsePr(n, boardStatus, avatars, blockedLabels) {
    let assignees = parseAssignees(n, avatars);
    const author = n.author;
    if (assignees.length === 0 && author?.login) {
        assignees = [author.login];
        if (author.avatarUrl && !avatars.hasLogin(author.login))
            avatars.setLogin(author.login, author.avatarUrl);
    }
    const info = parsePrInfo(n);
    const status = boardStatus ??
        (hasLabel(n, blockedLabels) ? 'blocked'
            : info.isDraft ? 'in-progress'
                : 'in-review');
    return {
        kind: 'pr',
        status,
        ref: `${n.repository?.nameWithOwner ?? ''}#${n.number ?? 0}`,
        title: n.title ?? '',
        url: n.url ?? null,
        updatedAt: parseDate(n.updatedAt) ?? 0,
        pr: info,
        prs: [],
        issues: nodes(n.closingIssuesReferences).filter(i => typeof i.url === 'string').map(i => ({
            ref: `${i.repository?.nameWithOwner ?? ''}#${i.number ?? 0}`,
            title: i.title ?? '',
            url: i.url,
        })),
        assignees,
    };
}

function parseDraft(n, status, avatars) {
    return {
        kind: 'draft',
        status,
        ref: 'draft',
        title: n.title ?? '',
        url: null,
        updatedAt: parseDate(n.updatedAt) ?? 0,
        pr: null,
        prs: [],
        issues: [],
        assignees: parseAssignees(n, avatars),
    };
}

function parsePrInfo(n) {
    const commit = nodes(n.commits)[0]?.commit ?? null;
    return {
        number: n.number ?? 0,
        url: n.url ?? '',
        branch: n.headRefName ?? '',
        isDraft: n.isDraft === true,
        checks: commit ? parseChecks(commit) : EMPTY_CHECKS,
        lastCommitAt: commit ? parseDate(commit.committedDate) : null,
        reviewDecision: typeof n.reviewDecision === 'string' ? n.reviewDecision : null,
    };
}

function parseMilestone(n, repo) {
    const count = c => (Number.isInteger(c?.totalCount) ? c.totalCount : 0);
    const openIssues = count(n.openIssues);
    const closedIssues = count(n.closedIssues);
    const openPrs = count(n.openPrs);
    const closedPrs = count(n.closedPrs);
    const done = closedIssues + closedPrs; // GitHub's own progress counts closed issues and PRs
    const total = done + openIssues + openPrs;
    return {
        repo,
        number: n.number ?? 0,
        title: n.title ?? '',
        url: n.url ?? null,
        description: typeof n.description === 'string' ? n.description.trim() : '',
        dueOn: parseDate(n.dueOn),
        openIssues,
        closedIssues,
        openPrs,
        closedPrs,
        done,
        total,
        percent: total > 0 ? Math.floor(done * 100 / total) : 0,
    };
}

const STATUS_RANK = {'in-progress': 0, 'in-review': 1, 'blocked': 2};

/**
 * Folds one person's PRs into the issues they close, so an issue and its PR show up as one piece of work.
 * Items are shared between people, so merged issues are copies.
 */
function groupLinked(items) {
    const issues = items.filter(i => i.kind === 'issue');
    if (issues.length === 0)
        return items;
    const absorbed = new Set();
    const merged = new Map(); // issue → its copy with the PRs folded in
    for (const pr of items) {
        if (pr.kind !== 'pr' || !pr.url)
            continue;
        const issue = issues.find(i => i.prs.some(p => p.url === pr.url) || pr.issues.some(l => l.url === i.url));
        if (!issue)
            continue;
        absorbed.add(pr);
        const m = merged.get(issue) ?? {...issue, prs: [...issue.prs]};
        merged.set(issue, m);
        const at = m.prs.findIndex(p => p.url === pr.url);
        if (at >= 0)
            m.prs[at] = pr.pr; // the PR's own data also has its review decision
        else
            m.prs.push(pr.pr);
        m.pr = m.prs[0];
        m.updatedAt = Math.max(m.updatedAt, pr.updatedAt);
        if ((STATUS_RANK[pr.status] ?? 0) > (STATUS_RANK[m.status] ?? 0))
            m.status = pr.status;
    }
    if (absorbed.size === 0)
        return items;
    return items.filter(i => !absorbed.has(i)).map(i => merged.get(i) ?? i);
}

/** Project-wide numbers: board columns and open PRs/issues summed over the view's repositories. */
function buildOverview(columns, onBoard, repoStats, mergedWeek) {
    if (!columns && repoStats.length === 0)
        return null;
    const totals = {openPrs: 0, openIssues: 0, sampled: 0, drafts: 0, awaitingReview: 0, approved: 0, changesRequested: 0, failing: 0};
    let issuesKnown = false;
    for (const s of repoStats) {
        for (const k of Object.keys(totals)) {
            if (k === 'openIssues') {
                if (s.openIssues !== null) {
                    totals.openIssues += s.openIssues;
                    issuesKnown = true;
                }
            } else {
                totals[k] += s[k];
            }
        }
    }
    if (!issuesKnown)
        totals.openIssues = null;
    return {
        columns: columns ?? [],
        boardItems: (columns ?? []).reduce((n, c) => n + c.count, 0),
        onBoard,
        repos: repoStats,
        totals: repoStats.length > 0 ? totals : null,
        mergedWeek,
    };
}

export function parseChecks(commit) {
    const rollup = commit?.statusCheckRollup;
    if (!rollup)
        return EMPTY_CHECKS;
    const state = rollup.state === 'SUCCESS' ? 'success'
        : rollup.state === 'FAILURE' || rollup.state === 'ERROR' ? 'failure'
            : 'pending';
    let total = 0;
    let passed = 0;
    let failed = 0;
    const ctx = rollup.contexts;
    if (ctx) {
        total = Number.isInteger(ctx.totalCount) ? ctx.totalCount : 0;
        for (const key of ['checkRunCountsByState', 'statusContextCountsByState']) {
            for (const s of Array.isArray(ctx[key]) ? ctx[key] : []) {
                const count = Number.isInteger(s?.count) ? s.count : 0;
                switch (s?.state) {
                case 'SUCCESS': case 'NEUTRAL': case 'SKIPPED':
                    passed += count;
                    break;
                case 'FAILURE': case 'ERROR': case 'CANCELLED': case 'TIMED_OUT':
                case 'ACTION_REQUIRED': case 'STARTUP_FAILURE':
                    failed += count;
                    break;
                }
            }
        }
    }
    return {state, total, passed, failed, pending: Math.max(0, total - passed - failed)};
}

function parseAssignees(n, avatars) {
    const list = [];
    for (const u of nodes(n.assignees)) {
        if (typeof u.login === 'string' && u.login.length > 0) {
            list.push(u.login);
            if (u.avatarUrl && !avatars.hasLogin(u.login))
                avatars.setLogin(u.login, u.avatarUrl);
        }
    }
    return list;
}

function hasLabel(n, labels) {
    if (labels.length === 0)
        return false;
    const wanted = new Set(labels.map(l => l.toLowerCase()));
    return nodes(n.labels).some(l => wanted.has((l.name ?? '').toLowerCase()));
}
