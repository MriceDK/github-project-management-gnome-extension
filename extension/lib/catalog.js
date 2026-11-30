// Lookups for the preferences window: which gh logins, boards, board columns and repos exist.

import {GitHubError} from './api.js';
import {GH, run} from './proc.js';

/** @returns {Promise<{logins: {login: string, active: boolean}[], ghFound: boolean}>} */
export async function listLogins() {
    const {out} = await run([GH, 'auth', 'status', '--hostname', 'github.com'], {mergeStderr: true});
    const lines = out.split('\n');
    const logins = [];
    for (let i = 0; i < lines.length; i++) {
        const m = /Logged in to \S+ account (\S+)/.exec(lines[i]);
        if (!m)
            continue;
        const active = i + 1 < lines.length && lines[i + 1].includes('Active account: true');
        logins.push({login: m[1], active});
    }
    return {logins, ghFound: out.length > 0};
}

const PROJECTS_QUERY = `
query {
  viewer {
    login
    projectsV2(first: 50) { nodes { number title closed } }
    organizations(first: 50) {
      nodes { login projectsV2(first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { number title closed } } }
    }
  }
}`;

/**
 * Boards the account can see, plus a note when some couldn't be read (missing scope, SSO).
 *
 * @returns {Promise<{projects: {ownerType: string, owner: string, number: number, title: string, closed: boolean}[], note: string|null}>}
 */
export async function listProjects(api) {
    const {data, errors} = await api.queryLenient(PROJECTS_QUERY);
    const projects = [];
    const viewer = data?.viewer;
    if (viewer) {
        const me = viewer.login ?? '';
        for (const p of viewer.projectsV2?.nodes ?? []) {
            if (p)
                projects.push({ownerType: 'user', owner: me, number: p.number, title: p.title ?? '', closed: !!p.closed});
        }
        for (const o of viewer.organizations?.nodes ?? []) {
            for (const p of o?.projectsV2?.nodes ?? []) {
                if (p)
                    projects.push({ownerType: 'organization', owner: o.login ?? '', number: p.number, title: p.title ?? '', closed: !!p.closed});
            }
        }
    }

    let note = null;
    if (errors.some(e => e.includes('read:project')))
        note = 'This account is missing the read:project scope. Run: gh auth refresh -s read:project';
    else if (errors.length > 0)
        note = `Some boards couldn't be read: ${errors[0]}`;

    projects.sort((a, b) => Number(a.closed) - Number(b.closed) ||
        a.owner.localeCompare(b.owner, undefined, {sensitivity: 'base'}) ||
        a.title.localeCompare(b.title));
    return {projects, note};
}

const COLUMNS_QUERY = `
query($login: String!, $number: Int!, $field: String!) {
  owner: __ROOT__(login: $login) {
    projectV2(number: $number) {
      field(name: $field) { ... on ProjectV2SingleSelectField { options { name } } }
    }
  }
}`;

/** @returns {Promise<string[]>} the options of the board's status field */
export async function listColumns(api, project, statusField) {
    const root = project.ownerType === 'user' ? 'user' : 'organization';
    const {data, errors} = await api.queryLenient(COLUMNS_QUERY.replace('__ROOT__', root),
        {login: project.owner, number: project.number, field: statusField});
    const options = (data?.owner?.projectV2?.field?.options ?? [])
        .map(o => o?.name ?? '')
        .filter(n => n.length > 0);
    if (options.length === 0 && errors.length > 0)
        throw new GitHubError(errors[0]);
    return options;
}

/**
 * Repos the account owns, collaborates on, or reaches through an org or org team; most recently pushed
 * first (max 300). Uses REST: GraphQL's viewer.repositories leaves out repos granted through a team.
 */
export async function listRepos(api) {
    const list = [];
    for (let page = 1; page <= 3; page++) {
        const repos = await api.rest(
            `user/repos?per_page=100&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`);
        if (!Array.isArray(repos)) {
            if (page === 1)
                throw new GitHubError('Could not list your repositories.');
            break;
        }
        for (const r of repos) {
            if (r && !r.archived && r.full_name)
                list.push(r.full_name);
        }
        if (repos.length < 100)
            break;
    }
    return list;
}
