import GLib from 'gi://GLib';

import {GIT, SSH, run} from './proc.js';

// scp-like `user@host:owner/repo(.git)` or URL `scheme://[user@]host[:port]/owner/repo(.git)`.
const SCP = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/;
const URL = /^[a-z+]+:\/\/(?:[^@/\s]+@)?([^:/\s]+)(?::\d+)?\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;

/** @returns {{host: string, repo: string}|null} */
function splitRemote(url) {
    const m = SCP.exec(url.trim()) ?? URL.exec(url.trim());
    return m ? {host: m[1].toLowerCase(), repo: `${m[2]}/${m[3]}`} : null;
}

// Host aliases from ~/.ssh/config (e.g. `git@github-work:o/r.git`) hide github.com;
// `ssh -G` prints the resolved config without connecting.
async function sshHostName(alias) {
    const {ok, out} = await run([SSH, '-G', alias]);
    if (!ok)
        return null;
    const line = out.split('\n').find(l => l.startsWith('hostname '));
    return line ? line.slice('hostname '.length).trim().toLowerCase() : null;
}

/** @returns {Promise<string|null>} owner/name, or null if origin isn't on GitHub */
export async function parseGitHubRemote(url) {
    const parts = splitRemote(url);
    if (!parts)
        return null;
    if (parts.host === 'github.com')
        return parts.repo;
    if (/^(https?|git):\/\//i.test(url.trim()))
        return null;
    return await sshHostName(parts.host) === 'github.com' ? parts.repo : null;
}

/**
 * Reads origin's GitHub owner/name and the checked-out branch.
 *
 * @returns {Promise<{folder: string, repo: string, branch: string|null}|null>}
 */
export async function detectRepoFolder(folder) {
    if (!folder || !GLib.file_test(folder, GLib.FileTest.IS_DIR))
        return null;

    const remote = await run([GIT, 'remote', 'get-url', 'origin'], {cwd: folder});
    const repo = remote.ok ? await parseGitHubRemote(remote.out) : null;
    if (!repo)
        return null;

    const head = await run([GIT, 'rev-parse', '--abbrev-ref', 'HEAD'], {cwd: folder});
    return {folder, repo, branch: head.ok && head.out !== 'HEAD' ? head.out : null};
}
