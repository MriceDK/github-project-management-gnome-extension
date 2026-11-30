import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';

import {GH, run} from './proc.js';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');

const API = 'https://api.github.com/';

export class GitHubError extends Error {
    constructor(message) {
        super(message);
        this.name = 'GitHubError';
    }
}

export class ConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ConfigError';
    }
}

/** True for errors that should become a warning, not a crash. */
export const isExpected = e => e instanceof GitHubError || e instanceof ConfigError;

export const isCancelled = e =>
    e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);

/** Token for a gh login. */
async function accountToken(login) {
    const {ok, out} = await run([GH, 'auth', 'token', '--user', login]);
    if (ok && out.length > 0)
        return out;
    throw new ConfigError(`GitHub CLI has no login for "${login}". Run: gh auth login -s read:project,read:org`);
}

/** GITHUB_TOKEN, then GH_TOKEN, then the GitHub CLI's active account. */
async function defaultToken() {
    for (const name of ['GITHUB_TOKEN', 'GH_TOKEN']) {
        const v = GLib.getenv(name);
        if (v && v.trim())
            return v.trim();
    }
    const {ok, out} = await run([GH, 'auth', 'token']);
    if (ok && out.length > 0)
        return out;
    throw new ConfigError('No GitHub token. Run: gh auth login -s read:project,read:org');
}

/**
 * Small GitHub transport: GraphQL + REST over libsoup, authenticated as one account.
 */
export class Api {
    /**
     * @param {{account?: string|null, session?: Soup.Session, cancellable?: Gio.Cancellable|null}} [options]
     */
    constructor({account = null, session = null, cancellable = null} = {}) {
        this.account = account || null;
        this.cancellable = cancellable;
        this.session = session ?? newSession();
        this._token = null;
    }

    token() {
        this._token ??= this.account ? accountToken(this.account) : defaultToken();
        return this._token;
    }

    /**
     * @returns {Promise<{status: number, text: string, headers: Soup.MessageHeaders}>}
     */
    async send(method, path, {body = null, headers = {}} = {}) {
        const token = await this.token();
        const msg = Soup.Message.new(method, path.startsWith('https://') ? path : API + path);
        if (!msg)
            throw new GitHubError(`Bad request URL: ${path}`);

        const h = msg.get_request_headers();
        h.append('Authorization', `bearer ${token}`);
        h.append('Accept', 'application/vnd.github+json');
        h.append('X-GitHub-Api-Version', '2022-11-28');
        for (const [k, v] of Object.entries(headers))
            h.append(k, v);
        if (body !== null) {
            const bytes = new TextEncoder().encode(JSON.stringify(body));
            msg.set_request_body_from_bytes('application/json', new GLib.Bytes(bytes));
        }

        let bytes;
        try {
            bytes = await this.session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this.cancellable);
        } catch (e) {
            if (isCancelled(e))
                throw e;
            throw new GitHubError(`Network error: ${e.message}`);
        }

        const data = bytes?.get_data();
        const text = data && data.length > 0 ? new TextDecoder().decode(data) : '';
        return {status: msg.get_status(), text, headers: msg.get_response_headers()};
    }

    async _sendChecked(method, path, options) {
        const r = await this.send(method, path, options);
        throwForAuth(r.status);
        if (r.status < 200 || r.status >= 300)
            throw new GitHubError(`GitHub returned ${r.status}.`);
        return r;
    }

    /** GraphQL query that fails on any error. Returns `data`. */
    async query(query, variables = {}) {
        const {data, errors, raw} = await this._graphql(query, variables);
        if (errors.length > 0) {
            if (errors.some(e => e.type === 'INSUFFICIENT_SCOPES')) {
                const needsProject = errors.some(e => e.message?.includes('read:project'));
                throw new GitHubError(needsProject
                    ? 'Token is missing the read:project scope. Run: gh auth refresh -s read:project'
                    : 'Token is missing a required scope (repo / read:org / read:project).');
            }
            const msg = [...new Set(errors.map(e => e.message).filter(Boolean))].join('; ');
            throw new GitHubError(msg || 'GitHub returned an error.');
        }
        if (!data)
            throw new GitHubError(`GitHub returned no data: ${raw.slice(0, 120)}`);
        return data;
    }

    /** GraphQL query that tolerates partial errors (used by the settings lookups). */
    async queryLenient(query, variables = {}) {
        const {data, errors} = await this._graphql(query, variables);
        return {data, errors: [...new Set(errors.map(e => e.message).filter(Boolean))]};
    }

    async _graphql(query, variables) {
        const {text} = await this._sendChecked('POST', 'graphql', {body: {query, variables}});
        let root;
        try {
            root = JSON.parse(text);
        } catch {
            throw new GitHubError('GitHub returned something that is not JSON.');
        }
        const errors = Array.isArray(root?.errors) ? root.errors : [];
        const data = root?.data && typeof root.data === 'object' ? root.data : null;
        return {data, errors, raw: text};
    }

    /** GET a REST endpoint. Null on 404/409/422 and other 4xx (Actions disabled, unknown sha). */
    async rest(path) {
        const r = await this.send('GET', path);
        throwForAuth(r.status);
        if (r.status >= 400 && r.status < 500)
            return null;
        if (r.status < 200 || r.status >= 300)
            throw new GitHubError(`GitHub returned ${r.status}.`);
        try {
            return JSON.parse(r.text);
        } catch {
            return null;
        }
    }

    /**
     * Conditional GET. A 304 answer does not count against the rate limit.
     *
     * @returns {Promise<{status: number, etag: string|null}>}
     */
    async conditionalGet(path, etag) {
        const r = await this.send('GET', path, {headers: etag ? {'If-None-Match': etag} : {}});
        return {status: r.status, etag: r.headers.get_one('ETag')};
    }
}

function throwForAuth(status) {
    if (status === 401)
        throw new GitHubError('Bad credentials: the GitHub token was rejected (401).');
    if (status === 403)
        throw new GitHubError('GitHub refused the request (403): rate limit or missing scope.');
}

export function newSession() {
    return new Soup.Session({timeout: 30, user_agent: 'ghtray-gnome/0.1'});
}
