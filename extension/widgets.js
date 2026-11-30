// St building blocks for the panel button and the dropdown.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {STATUS_COLOR, isUnassigned, personStatus} from './lib/model.js';

const PALETTE = ['#3c3489', '#085041', '#712b13', '#72243e', '#0c447c', '#633806'];
export const MUTED = 170; // opacity for secondary text, so it works in light and dark styles

function hashColor(login) {
    let h = 0;
    for (const ch of login.toLowerCase())
        h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return PALETTE[h % PALETTE.length];
}

export function rgba(hex, alpha) {
    const n = Number.parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/**
 * A round face: the avatar (or an initial on a coloured circle) with a status dot.
 *
 * @param {object} person
 * @param {number} size  px
 * @param {import('./lib/avatars.js').AvatarCache} avatars
 */
export function face(person, size, avatars, {dot = true} = {}) {
    const root = new St.Widget({layout_manager: new Clutter.BinLayout(), width: size, height: size});
    const unassigned = isUnassigned(person);
    const path = unassigned ? null : avatars.get(person.login, person.avatarUrl);
    const r = Math.round(size / 2);

    const circle = new St.Bin({width: size, height: size});
    if (path) {
        const uri = Gio.File.new_for_path(path).get_uri();
        circle.style = `border-radius: ${r}px; background-image: url("${uri}"); background-size: cover;`;
    } else {
        const color = unassigned ? '#444441' : hashColor(person.login);
        circle.style = `border-radius: ${r}px; background-color: ${color};`;
        circle.child = new St.Label({
            text: unassigned ? '?' : person.login.slice(0, 1).toUpperCase(),
            style: `font-size: ${Math.round(size * 0.42)}px; font-weight: bold; color: #ebebeb;`,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
    }
    root.add_child(circle);

    if (dot) {
        const d = Math.max(6, Math.round(size * 0.3));
        root.add_child(new St.Widget({
            style_class: 'ghtray-face-dot',
            width: d,
            height: d,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.END,
            style: `background-color: ${STATUS_COLOR[personStatus(person)]}; border-radius: ${Math.round(d / 2)}px;`,
        }));
    }
    return root;
}

export function dotWidget(color, size = 8) {
    return new St.Widget({
        style_class: 'ghtray-dot',
        width: size,
        height: size,
        y_align: Clutter.ActorAlign.CENTER,
        style: `background-color: ${color}; border-radius: ${Math.round(size / 2)}px;`,
    });
}

// ---------------------------------------------------------------- tooltip for cut-off text

const TOOLTIP_DELAY_MS = 450;
const TOOLTIP_MAX_WIDTH = 420;

let tooltip = null;      // the St.Label shown in the shell's UI group
let tooltipOwner = null; // the label it belongs to
let tooltipTimer = 0;

function isEllipsized(l) {
    const t = l.clutter_text;
    try {
        return t.get_layout().is_ellipsized();
    } catch {
        const [, natural] = t.get_preferred_width(-1);
        return natural > t.width + 0.5;
    }
}

function cancelTooltipTimer() {
    if (tooltipTimer) {
        GLib.source_remove(tooltipTimer);
        tooltipTimer = 0;
    }
}

/** Hides the tooltip. Call on disable, too. */
export function hideTooltip() {
    cancelTooltipTimer();
    tooltip?.destroy();
    tooltip = null;
    tooltipOwner = null;
}

function showTooltip(owner) {
    hideTooltip();
    if (!owner.mapped || !isEllipsized(owner))
        return;
    tooltipOwner = owner;
    tooltip = new St.Label({text: owner.text, style_class: 'ghtray-tooltip', reactive: false});
    tooltip.clutter_text.line_wrap = true;
    tooltip.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    Main.uiGroup.add_child(tooltip); // added last, so above the open menu

    const [, natW] = tooltip.get_preferred_width(-1);
    const w = Math.min(natW, TOOLTIP_MAX_WIDTH);
    tooltip.width = w;
    const [, h] = tooltip.get_preferred_height(w);
    const [x, y] = owner.get_transformed_position();
    const [, ownerH] = owner.get_transformed_size();
    const m = Main.layoutManager.findMonitorForActor(owner) ?? Main.layoutManager.primaryMonitor;
    const tx = Math.max(m.x + 4, Math.min(x - 6, m.x + m.width - w - 4));
    let ty = y + ownerH + 4;
    if (ty + h > m.y + m.height - 4)
        ty = y - h - 4;
    tooltip.set_position(Math.round(tx), Math.round(ty));
}

/** Shows the label's full text after a short hover, but only while it is cut off. */
function addTooltip(l) {
    l.reactive = true; // clicks still bubble up to an enclosing button
    l.connect('enter-event', () => {
        cancelTooltipTimer();
        tooltipTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TOOLTIP_DELAY_MS, () => {
            tooltipTimer = 0;
            showTooltip(l);
            return GLib.SOURCE_REMOVE;
        });
        return Clutter.EVENT_PROPAGATE;
    });
    l.connect('leave-event', () => {
        hideTooltip();
        return Clutter.EVENT_PROPAGATE;
    });
    const drop = () => {
        if (tooltipOwner === l || tooltipTimer)
            hideTooltip();
    };
    l.connect('notify::mapped', () => {
        if (!l.mapped)
            drop();
    });
    l.connect('destroy', drop);
}

export function label(text, {bold = false, muted = false, small = false, large = false, wrap = false, expand = false, color = null} = {}) {
    const classes = ['ghtray-label'];
    if (bold)
        classes.push('ghtray-bold');
    if (small)
        classes.push('ghtray-small');
    if (large)
        classes.push('ghtray-large');
    const l = new St.Label({
        text,
        style_class: classes.join(' '),
        x_expand: expand,
        y_align: Clutter.ActorAlign.CENTER,
    });
    if (color)
        l.style = `color: ${color};`;
    if (muted)
        l.opacity = MUTED;
    if (wrap) {
        l.clutter_text.line_wrap = true;
        l.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        l.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    } else {
        l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        addTooltip(l);
    }
    return l;
}

/** A coloured badge, e.g. "main passing" or "In review". */
export function pill(text, accent) {
    return new St.Label({
        text,
        style_class: 'ghtray-pill',
        y_align: Clutter.ActorAlign.CENTER,
        style: `background-color: ${rgba(accent, 0.18)}; color: ${accent};`,
    });
}

/**
 * One line: [dot] text ........ right. Clickable when `onClick` is given.
 */
export function row({text, dot = null, right = '', rightColor = null, bold = false, muted = false,
    small = false, wrap = false, child = false, onClick = null}) {
    const box = new St.BoxLayout({style_class: 'ghtray-row-box', x_expand: true});
    if (child) { // a PR shown under the issue it closes
        const arrow = label('↳', {muted: true, small: true});
        arrow.add_style_class_name('ghtray-child-arrow');
        box.add_child(arrow);
    }
    if (dot)
        box.add_child(dotWidget(dot));
    box.add_child(label(text, {bold, muted, small, wrap, expand: true}));
    if (right) {
        const r = label(right, {small: true, muted: !rightColor, color: rightColor});
        r.add_style_class_name('ghtray-right');
        r.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        box.add_child(r);
    }
    if (!onClick) {
        box.add_style_class_name('ghtray-row');
        if (child)
            box.add_style_class_name('ghtray-row-child');
        return box;
    }
    const button = new St.Button({
        child: box,
        style_class: `ghtray-row ghtray-link${child ? ' ghtray-row-child' : ''}`,
        x_expand: true,
        can_focus: true,
        track_hover: true,
    });
    button.connect('clicked', () => onClick());
    return button;
}

export function divider() {
    return new St.Widget({style_class: 'ghtray-divider', x_expand: true});
}

/** A small round count, e.g. reviews waiting in the top bar. */
export function badge(count, accent) {
    return new St.Label({
        text: String(count),
        style_class: 'ghtray-badge',
        y_align: Clutter.ActorAlign.CENTER,
        style: `background-color: ${accent};`,
    });
}

/**
 * Tab strip. `tabs` is [{id, label}]; `onSelect(id)` is called on click.
 */
export function tabBar(tabs, current, onSelect) {
    const box = new St.BoxLayout({style_class: 'ghtray-tabs', x_expand: true});
    for (const t of tabs) {
        const b = new St.Button({
            label: t.label,
            style_class: 'ghtray-tab',
            x_expand: true,
            can_focus: true,
            track_hover: true,
        });
        if (t.id === current)
            b.add_style_pseudo_class('checked');
        b.connect('clicked', () => onSelect(t.id));
        box.add_child(b);
    }
    return box;
}

/** A number with a caption under it. Clickable when `onClick` is given. */
export function statTile(value, caption, {color = null, onClick = null} = {}) {
    const inner = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
    const n = new St.Label({text: String(value), style_class: 'ghtray-stat-value', x_align: Clutter.ActorAlign.CENTER});
    if (color)
        n.style = `color: ${color};`;
    inner.add_child(n);
    const c = label(caption, {small: true, muted: true});
    c.x_align = Clutter.ActorAlign.CENTER;
    inner.add_child(c);
    if (!onClick) {
        const bin = new St.Bin({child: inner, style_class: 'ghtray-stat', x_expand: true});
        return bin;
    }
    const b = new St.Button({child: inner, style_class: 'ghtray-stat ghtray-link', x_expand: true, can_focus: true, track_hover: true});
    b.connect('clicked', () => onClick());
    return b;
}

/**
 * A horizontal bar split into coloured segments, one per [{count, color}], `width` px wide.
 */
export function segmentBar(segments, width) {
    const box = new St.BoxLayout({style_class: 'ghtray-segments', x_expand: true});
    const shown = segments.filter(s => s.count > 0);
    const total = shown.reduce((n, s) => n + s.count, 0);
    if (total === 0 || width <= 0) {
        box.add_child(new St.Widget({style_class: 'ghtray-segment', x_expand: true, style: 'background-color: rgba(127,127,127,0.25);'}));
        return box;
    }
    const GAP = 2; // matches .ghtray-segments spacing
    const avail = width - GAP * (shown.length - 1);
    let used = 0;
    shown.forEach((s, i) => {
        const last = i === shown.length - 1;
        const w = last ? Math.max(3, avail - used) : Math.max(3, Math.round(s.count / total * avail));
        used += w;
        box.add_child(new St.Widget({style_class: 'ghtray-segment', width: w, style: `background-color: ${s.color};`}));
    });
    return box;
}

export function iconButton(iconName, accessibleName, onClick) {
    const b = new St.Button({
        style_class: 'ghtray-icon-button',
        can_focus: true,
        track_hover: true,
        accessible_name: accessibleName,
        child: new St.Icon({icon_name: iconName, icon_size: 16}),
        y_align: Clutter.ActorAlign.CENTER,
    });
    b.connect('clicked', () => onClick());
    return b;
}
