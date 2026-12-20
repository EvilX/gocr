import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

const SelectionOverlay = GObject.registerClass({
    Signals: {
        'area-selected': {
            param_types: [
                GObject.TYPE_INT, GObject.TYPE_INT,
                GObject.TYPE_INT, GObject.TYPE_INT,
            ],
        },
        'cancelled': {},
    },
}, class SelectionOverlay extends St.Widget {
    _init() {
        super._init({
            reactive: true,
            can_focus: true,
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
            style_class: 'gocr-overlay',
        });

        this._selBox = new St.Widget({
            style_class: 'gocr-selection',
            visible: false,
        });
        this.add_child(this._selBox);

        this._hint = new St.Label({
            style_class: 'gocr-hint',
            text: _('Select area — Escape to cancel'),
        });
        this._hint.set_position(
            Math.round((global.stage.width - 340) / 2), 18
        );
        this.add_child(this._hint);

        this.set_cursor_type(Clutter.CursorType.CROSSHAIR);

        this._startX = 0;
        this._startY = 0;
        this._dragging = false;

        this.connect('button-press-event',   this._onPress.bind(this));
        this.connect('motion-event',         this._onMotion.bind(this));
        this.connect('button-release-event', this._onRelease.bind(this));
        this.connect('key-press-event',      this._onKey.bind(this));
    }

    _onPress(_actor, event) {
        if (event.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;

        [this._startX, this._startY] = event.get_coords();
        this._dragging = true;
        this._selBox.set_position(this._startX, this._startY);
        this._selBox.set_size(0, 0);
        this._selBox.show();
        return Clutter.EVENT_STOP;
    }

    _onMotion(_actor, event) {
        if (!this._dragging)
            return Clutter.EVENT_PROPAGATE;

        const [x, y] = event.get_coords();
        this._selBox.set_position(
            Math.min(x, this._startX),
            Math.min(y, this._startY)
        );
        this._selBox.set_size(
            Math.abs(x - this._startX),
            Math.abs(y - this._startY)
        );
        return Clutter.EVENT_STOP;
    }

    _onRelease(_actor, event) {
        if (!this._dragging)
            return Clutter.EVENT_PROPAGATE;

        this._dragging = false;
        const [x, y] = event.get_coords();
        const x1 = Math.round(Math.min(x, this._startX));
        const y1 = Math.round(Math.min(y, this._startY));
        const w  = Math.round(Math.abs(x - this._startX));
        const h  = Math.round(Math.abs(y - this._startY));

        if (w > 4 && h > 4)
            this.emit('area-selected', x1, y1, w, h);
        else
            this.emit('cancelled');

        return Clutter.EVENT_STOP;
    }

    _onKey(_actor, event) {
        if (event.get_key_symbol() === Clutter.KEY_Escape)
            this.emit('cancelled');
        return Clutter.EVENT_STOP;
    }
});

export default class GOCRExtension extends Extension {

    enable() {
        this.initTranslations();
        this._settings = this.getSettings();

        const gicon = Gio.icon_new_for_string(`${this.path}/icons/gocr-symbolic.svg`);
        this._indicator = new PanelMenu.Button(0.5, 'GOCR');
        this._indicator.add_child(new St.Icon({gicon, style_class: 'system-status-icon'}));
        this._indicator.menu.addAction(_('Select'), () => {
            this._indicator.menu.close();
            this._startCapture('ocr');
        }, gicon);
        this._indicator.menu.addAction(_('Settings'), () => this.openPreferences(), 'emblem-system-symbolic');

        // Open the menu with the right button only
        this._indicator._clickGesture.set_enabled(false);
        this._indicator.connect('button-press-event', (_actor, event) => {
            if (event.get_button() === Clutter.BUTTON_SECONDARY)
                this._indicator.menu.toggle();
            else
                this._startCapture('ocr');
            return Clutter.EVENT_STOP;
        });
        Main.panel.addToStatusArea('gocr', this._indicator);
        this._indicator.visible = this._settings.get_boolean('show-indicator');
        this._showIndicatorId = this._settings.connect('changed::show-indicator', () => {
            if (this._indicator)
                this._indicator.visible = this._settings.get_boolean('show-indicator');
        });

        Main.wm.addKeybinding(
            'capture-shortcut',
            this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this._startCapture('ocr')
        );
        Main.wm.addKeybinding(
            'screenshot-shortcut',
            this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this._startCapture('screenshot')
        );

        this._overlay = null;
        this._captureInProgress = false;
    }

    disable() {
        this._captureInProgress = false;
        this._removeOverlay();

        if (this._sleepId) {
            GLib.source_remove(this._sleepId);
            this._sleepId = null;
        }

        if (this._showIndicatorId) {
            this._settings.disconnect(this._showIndicatorId);
            this._showIndicatorId = null;
        }

        Main.wm.removeKeybinding('capture-shortcut');
        Main.wm.removeKeybinding('screenshot-shortcut');

        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }

        this._settings = null;
    }

    _startCapture(action = 'ocr') {
        if (this._overlay || this._captureInProgress)
            return;

        this._overlay = new SelectionOverlay();
        this._overlay.connect('area-selected', (_o, x, y, w, h) => {
            const task = action === 'screenshot'
                ? this._copyScreenshot(x, y, w, h)
                : this._captureArea(x, y, w, h);
            task.catch(e => Main.notify(_('GOCR — Error'), String(e)));
        });
        this._overlay.connect('cancelled', () => this._removeOverlay());

        Main.layoutManager.addTopChrome(this._overlay);

        this._grab = Main.pushModal(this._overlay);
        this._overlay.grab_key_focus();

        // Escape must work even if the overlay loses key focus
        this._stageKeyId = global.stage.connect('key-press-event', (_s, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this._removeOverlay();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _removeOverlay() {
        if (!this._overlay)
            return;

        global.stage.disconnect(this._stageKeyId);
        this._stageKeyId = null;

        Main.popModal(this._grab);
        this._grab = null;

        Main.layoutManager.removeChrome(this._overlay);
        this._overlay.destroy();
        this._overlay = null;
    }

    async _captureArea(x, y, w, h) {
        this._removeOverlay();
        this._captureInProgress = true;

        // Let the overlay fully disappear before taking the screenshot
        await this._sleep(150);

        const tmpFile = `/tmp/gocr_${GLib.get_monotonic_time()}.png`;

        try {
            await this._screenshotArea(x, y, w, h, tmpFile);
            const text = await this._runTesseract(tmpFile);
            const trimmed = text.trim();

            if (trimmed) {
                St.Clipboard.get_default().set_text(
                    St.ClipboardType.CLIPBOARD, trimmed
                );
                Main.notify('GOCR', trimmed.length > 200 ? trimmed.slice(0, 200) + '…' : trimmed);
            } else {
                Main.notify('GOCR', _('Text not detected'));
            }
        } finally {
            this._captureInProgress = false;
            try {
                Gio.File.new_for_path(tmpFile).delete(null);
            } catch (_e) { /* already gone */ }
        }
    }

    async _copyScreenshot(x, y, w, h) {
        this._removeOverlay();
        this._captureInProgress = true;

        await this._sleep(150);
        const tmpFile = `/tmp/gocr_${GLib.get_monotonic_time()}.png`;

        try {
            await this._screenshotArea(x, y, w, h, tmpFile);

            const [bytes] = await new Promise((resolve, reject) => {
                Gio.File.new_for_path(tmpFile).load_bytes_async(
                    null, (file, result) => {
                        try { resolve(file.load_bytes_finish(result)); }
                        catch (e) { reject(e); }
                    }
                );
            });

            St.Clipboard.get_default().set_content(
                St.ClipboardType.CLIPBOARD, 'image/png', bytes
            );

            const thumbPath = `${GLib.get_user_cache_dir()}/gocr_screenshot.png`;
            try {
                Gio.File.new_for_path(tmpFile).copy(
                    Gio.File.new_for_path(thumbPath),
                    Gio.FileCopyFlags.OVERWRITE, null, null
                );
                this._notifyWithThumb(_('Screenshot copied to clipboard'), thumbPath);
            } catch (_e) {
                Main.notify('GOCR', _('Screenshot copied to clipboard'));
            }
        } finally {
            this._captureInProgress = false;
            try { Gio.File.new_for_path(tmpFile).delete(null); } catch (_e) {}
        }
    }

    _notifyWithThumb(body, imagePath) {
        const source = new MessageTray.Source({
            title: 'GOCR',
            iconName: 'edit-copy-symbolic',
        });
        Main.messageTray.add(source);
        const notification = new MessageTray.Notification({
            source,
            title: 'GOCR',
            body,
            gicon: Gio.FileIcon.new(Gio.File.new_for_path(imagePath)),
        });
        source.addNotification(notification);
    }

    _screenshotArea(x, y, w, h, filename) {
        return new Promise((resolve, reject) => {
            const shot = new Shell.Screenshot();
            const stream = Gio.File.new_for_path(filename)
                .replace(null, false, Gio.FileCreateFlags.NONE, null);

            shot.screenshot_area(x, y, w, h, stream, (_obj, result) => {
                try {
                    stream.close(null);
                    const [ok] = shot.screenshot_area_finish(result);
                    if (ok)
                        resolve();
                    else
                        reject(new Error(_('Screenshot failed')));
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    _runTesseract(filename) {
        return new Promise((resolve, reject) => {
            const lang = this._settings?.get_string('ocr-language') ?? 'rus+eng';
            let proc;
            try {
                proc = Gio.Subprocess.new(
                    ['tesseract', filename, 'stdout', '-l', lang],
                    Gio.SubprocessFlags.STDOUT_PIPE |
                    Gio.SubprocessFlags.STDERR_PIPE
                );
            } catch (_e) {
                reject(new Error(_('tesseract not found. Install: sudo dnf install tesseract')));
                return;
            }

            proc.communicate_utf8_async(null, null, (_proc, result) => {
                try {
                    const [, stdout, stderr] = proc.communicate_utf8_finish(result);
                    if (proc.get_exit_status() !== 0)
                        reject(new Error(stderr?.trim() || _('tesseract exited with error')));
                    else
                        resolve(stdout ?? '');
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    _sleep(ms) {
        return new Promise(resolve => {
            this._sleepId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                this._sleepId = null;
                resolve();
                return GLib.SOURCE_REMOVE;
            });
        });
    }
}
