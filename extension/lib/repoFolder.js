import GLib from 'gi://GLib';

import {GIT, run} from './proc.js';

// https://github.com/o/r(.git), git@github.com:o/r(.git), ssh://git@github.com/o/r(.git)
const REMOTE = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(\.git)?\/?$/i;

export function parseGitHubRemote(url) {
    const m = REMOTE.exec(url.trim());
    return m ? `${m[1]}/${m[2]}` : null;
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
    const repo = remote.ok ? parseGitHubRemote(remote.out) : null;
    if (!repo)
        return null;

    const head = await run([GIT, 'rev-parse', '--abbrev-ref', 'HEAD'], {cwd: folder});
    return {folder, repo, branch: head.ok && head.out !== 'HEAD' ? head.out : null};
}
