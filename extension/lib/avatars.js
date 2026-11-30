import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';

import {isCancelled} from './api.js';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_bytes_async', 'replace_contents_finish');

const MAX_AGE_SECONDS = 24 * 3600;

/**
 * Downloads avatars to ~/.cache/ghtray/avatars and hands out local paths.
 * `get()` returns null until a file is there; `onLoaded` fires (debounced) when new ones land.
 */
export class AvatarCache {
    constructor(session, cancellable, onLoaded) {
        this._session = session;
        this._cancellable = cancellable;
        this._onLoaded = onLoaded;
        this._dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'ghtray', 'avatars']);
        this._pending = new Set();
        this._ready = new Map(); // login -> path
        this._notifyId = 0;
        GLib.mkdir_with_parents(this._dir, 0o755);
    }

    /** @returns {string|null} local file path */
    get(login, url) {
        if (!login)
            return null;
        const key = login.toLowerCase();
        const cached = this._ready.get(key);
        if (cached)
            return cached;

        const path = GLib.build_filenamev([this._dir, `${key.replace(/[^a-z0-9_.-]/g, '_')}.png`]);
        const age = fileAge(path);
        if (age !== null && (age < MAX_AGE_SECONDS || !url)) {
            this._ready.set(key, path);
            return path;
        }
        if (url && !this._pending.has(key)) {
            this._pending.add(key);
            this._download(key, url, path).finally(() => this._pending.delete(key));
        }
        // Use a stale copy while the new one downloads.
        return age !== null ? path : null;
    }

    async _download(key, url, path) {
        try {
            const sized = `${url}${url.includes('?') ? '&' : '?'}s=96`;
            const msg = Soup.Message.new('GET', sized);
            if (!msg)
                return;
            const bytes = await this._session.send_and_read_async(msg, GLib.PRIORITY_LOW, this._cancellable);
            if (msg.get_status() !== 200 || !bytes || bytes.get_size() === 0)
                return;
            const file = Gio.File.new_for_path(path);
            await file.replace_contents_bytes_async(bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, this._cancellable);
            this._ready.set(key, path);
            this._scheduleNotify();
        } catch (e) {
            if (!isCancelled(e))
                console.debug(`ghtray: avatar for ${key} failed: ${e.message}`);
        }
    }

    _scheduleNotify() {
        if (this._notifyId)
            return;
        this._notifyId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._notifyId = 0;
            this._onLoaded?.();
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        if (this._notifyId) {
            GLib.source_remove(this._notifyId);
            this._notifyId = 0;
        }
        this._onLoaded = null;
    }
}

/** Seconds since the file was last written, or null if it doesn't exist. */
function fileAge(path) {
    try {
        const info = Gio.File.new_for_path(path).query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null);
        const mtime = info.get_modification_date_time()?.to_unix() ?? 0;
        return GLib.get_real_time() / 1e6 - mtime;
    } catch {
        return null;
    }
}
