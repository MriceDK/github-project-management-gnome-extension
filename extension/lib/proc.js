import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

// The Nix package replaces these placeholders with absolute store paths,
// so the extension works even when gnome-shell's PATH has no gh or git.
const pick = (value, fallback) => (value.startsWith('@') ? fallback : value);
export const GH = pick('@gh@', 'gh');
export const GIT = pick('@git@', 'git');
export const SSH = pick('@ssh@', 'ssh');

/**
 * Runs a command and returns its trimmed output. Never throws: a missing binary,
 * a non-zero exit or a 10 s timeout all give `ok: false`.
 *
 * @param {string[]} argv
 * @param {{cwd?: string|null, mergeStderr?: boolean}} [options]
 * @returns {Promise<{ok: boolean, out: string}>}
 */
export async function run(argv, {cwd = null, mergeStderr = false} = {}) {
    let proc = null;
    let timeoutId = 0;
    try {
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE |
                (mergeStderr ? Gio.SubprocessFlags.STDERR_MERGE : Gio.SubprocessFlags.STDERR_SILENCE),
        });
        if (cwd)
            launcher.set_cwd(cwd);
        proc = launcher.spawnv(argv);

        const cancellable = new Gio.Cancellable();
        timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
            timeoutId = 0;
            cancellable.cancel();
            proc.force_exit();
            return GLib.SOURCE_REMOVE;
        });

        const [out] = await proc.communicate_utf8_async(null, cancellable);
        return {ok: proc.get_successful(), out: (out ?? '').trim()};
    } catch {
        return {ok: false, out: ''};
    } finally {
        if (timeoutId)
            GLib.source_remove(timeoutId);
    }
}
