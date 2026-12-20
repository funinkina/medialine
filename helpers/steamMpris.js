import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import Soup from 'gi://Soup?version=3.0';

const BUS_NAME = 'org.mpris.MediaPlayer2.steam';
const OBJECT_PATH = '/org/mpris/MediaPlayer2';
const CDP_JSON_URL = 'http://127.0.0.1:8080/json';
const LOOP_STATUSES = ['None', 'Playlist', 'Track'];
const QUICK_POLL_DELAY_MS = 200;
const TOGGLE_HOLD_US = 1000000;

const ROOT_XML = `<node>
    <interface name="org.mpris.MediaPlayer2">
        <method name="Raise"/>
        <method name="Quit"/>
        <property name="CanQuit" type="b" access="read"/>
        <property name="CanRaise" type="b" access="read"/>
        <property name="HasTrackList" type="b" access="read"/>
        <property name="Identity" type="s" access="read"/>
        <property name="DesktopEntry" type="s" access="read"/>
        <property name="SupportedUriSchemes" type="as" access="read"/>
        <property name="SupportedMimeTypes" type="as" access="read"/>
    </interface>
</node>`;

const PLAYER_XML = `<node>
    <interface name="org.mpris.MediaPlayer2.Player">
        <method name="Next"/>
        <method name="Previous"/>
        <method name="Pause"/>
        <method name="PlayPause"/>
        <method name="Stop"/>
        <method name="Play"/>
        <method name="Seek">
            <arg type="x" name="Offset" direction="in"/>
        </method>
        <method name="SetPosition">
            <arg type="o" name="TrackId" direction="in"/>
            <arg type="x" name="Position" direction="in"/>
        </method>
        <method name="OpenUri">
            <arg type="s" name="Uri" direction="in"/>
        </method>
        <property name="PlaybackStatus" type="s" access="read"/>
        <property name="LoopStatus" type="s" access="readwrite"/>
        <property name="Rate" type="d" access="readwrite"/>
        <property name="Shuffle" type="b" access="readwrite"/>
        <property name="Metadata" type="a{sv}" access="read"/>
        <property name="Volume" type="d" access="readwrite"/>
        <property name="Position" type="x" access="read"/>
        <property name="MinimumRate" type="d" access="read"/>
        <property name="MaximumRate" type="d" access="read"/>
        <property name="CanGoNext" type="b" access="read"/>
        <property name="CanGoPrevious" type="b" access="read"/>
        <property name="CanPlay" type="b" access="read"/>
        <property name="CanPause" type="b" access="read"/>
        <property name="CanSeek" type="b" access="read"/>
        <property name="CanControl" type="b" access="read"/>
        <signal name="Seeked">
            <arg type="x" name="Position"/>
        </signal>
    </interface>
</node>`;

const POLL_SNIPPET = `(async () => {
    const g = globalThis.__medialineSteam ??= { albums: {} };
    if (!g.unreg) {
        const a = SteamClient.Music.RegisterForMusicPlaybackChanges(s => {
            const now = Date.now();
            // Steam only reports position on seek, so keep a local clock between events.
            if (g.state?.ePlaybackStatus === 1 && g.posAt)
                g.pos = (g.pos ?? 0) + now - g.posAt;
            if (g.state && (s.nActiveTrack !== g.state.nActiveTrack || s.uSoundtrackAppId !== g.state.uSoundtrackAppId))
                g.pos = 0;
            g.posAt = now;
            g.state = s;
        });
        const b = SteamClient.Music.RegisterForMusicPlaybackPosition(p => { g.pos = p; g.posAt = Date.now(); });
        g.unreg = () => { a.unregister(); b.unregister(); delete globalThis.__medialineSteam; };
    }
    const s = g.state;
    if (!s?.uSoundtrackAppId || (s.ePlaybackStatus !== 1 && s.ePlaybackStatus !== 2))
        return JSON.stringify({ active: false });
    const appid = s.uSoundtrackAppId;
    if (!g.albums[appid]) {
        const d = await Promise.race([
            SteamClient.Apps.GetSoundtrackDetails(appid).catch(() => null),
            new Promise(r => setTimeout(r, 2000)),
        ]);
        if (d) {
            const discs = [...new Set(d.tracks.map(t => t.discNumber))];
            g.albums[appid] = {
                artists: (d.metadata?.artist ?? '').split(/\\r?\\n/).map(a => a.trim()).filter(Boolean),
                tracks: discs.flatMap(n => d.tracks.filter(t => t.discNumber === n)).map(t => t.trackDisplayName),
            };
        }
    }
    const album = g.albums[appid];
    const o = appStore.GetAppOverviewByAppID(appid);
    const playing = s.ePlaybackStatus === 1;
    return JSON.stringify({
        active: true,
        appid,
        track: s.nActiveTrack,
        playing,
        title: album?.tracks[s.nActiveTrack] ?? '',
        artists: album?.artists ?? [],
        album: o?.display_name ?? '',
        artUrl: (o && (appStore.GetAlbumCoverURLsForApp(o)[0] || appStore.GetIconURLForApp(o))) || '',
        lengthMs: s.nLengthInMsec,
        positionMs: (g.pos ?? 0) + (playing && g.posAt ? Date.now() - g.posAt : 0),
        shuffle: s.bShuffle,
        repeat: s.eRepeatStatus,
        volume: s.nVolume,
    });
})()`;

function getDebugFlagPaths() {
    const home = GLib.get_home_dir();
    return [
        GLib.build_filenamev([home, '.steam', 'steam', '.cef-enable-remote-debugging']),
        GLib.build_filenamev([home, 'snap', 'steam', 'common', '.local', 'share', 'Steam', '.cef-enable-remote-debugging']),
        GLib.build_filenamev([home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam', '.cef-enable-remote-debugging']),
    ];
}

function sameArray(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

export class SteamMpris {
    constructor() {
        this._destroyed = false;
        this._session = new Soup.Session({ timeout: 5 });
        this._cancellable = new Gio.Cancellable();
        this._flagPaths = getDebugFlagPaths();

        this._ws = null;
        this._wsSignalIds = [];
        this._connecting = false;
        this._tickCount = 0;
        this._nextId = 1;
        this._pendingPollId = null;

        this._state = null;
        this._metadata = null;
        this._posUpdatedUs = 0;
        this._toggledUs = 0;
        this._rootExport = null;
        this._playerExport = null;
        this._busNameId = 0;
        this._quickPollId = 0;

        this._decoder = new TextDecoder();
        this._dbusHandler = this._createHandler();

        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            this._onTick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _createHandler() {
        const self = this;
        return {
            // org.mpris.MediaPlayer2
            Raise() {
                const sys = Shell.AppSystem.get_default();
                const app = sys.lookup_app('steam.desktop') ?? sys.lookup_app('com.valvesoftware.Steam.desktop');
                const windows = app?.get_windows() ?? [];
                const win = windows.find(w => w.get_title() === 'Steam') ?? windows[0];
                if (!win) {
                    app?.activate();
                    return;
                }
                // app.activate() uses timestamp 0 over D-Bus and only sets demands-attention.
                const workspace = win.get_workspace();
                const time = global.get_current_time();
                if (workspace) workspace.activate_with_focus(win, time);
                else win.activate(time);
            },
            Quit() {},
            get CanQuit() { return false; },
            get CanRaise() { return true; },
            get HasTrackList() { return false; },
            get Identity() { return 'Steam'; },
            get DesktopEntry() { return 'steam'; },
            get SupportedUriSchemes() { return []; },
            get SupportedMimeTypes() { return []; },

            // org.mpris.MediaPlayer2.Player
            get PlaybackStatus() { return self._state?.playing ? 'Playing' : 'Paused'; },
            get LoopStatus() { return LOOP_STATUSES[self._state?.repeat ?? 0] ?? 'None'; },
            set LoopStatus(value) {
                const idx = LOOP_STATUSES.indexOf(value);
                if (idx >= 0)
                    self._sendCommand(`SteamClient.Music.SetPlayingRepeatStatus(${idx})`);
            },
            get Rate() { return 1.0; },
            set Rate(_) {},
            get Shuffle() { return Boolean(self._state?.shuffle); },
            set Shuffle(value) {
                self._sendCommand(`SteamClient.Music.SetPlayingShuffled(${value ? 'true' : 'false'})`);
            },
            get Metadata() { return self._metadata ?? {}; },
            get Volume() { return (self._state?.volume ?? 0) / 100; },
            set Volume(value) {
                if (!Number.isFinite(value)) return;
                const vol = Math.max(0, Math.min(100, Math.round(value * 100)));
                self._sendCommand(`SteamClient.Music.SetVolume(${vol})`);
            },
            get Position() { return self._getPositionUs(); },
            get MinimumRate() { return 1.0; },
            get MaximumRate() { return 1.0; },
            get CanGoNext() { return true; },
            get CanGoPrevious() { return true; },
            get CanPlay() { return true; },
            get CanPause() { return true; },
            get CanSeek() { return true; },
            get CanControl() { return true; },

            PlayPause() {
                self._togglePlayback();
            },
            Play() {
                if (self._state && !self._state.playing)
                    self._togglePlayback();
            },
            Pause() {
                if (self._state?.playing)
                    self._togglePlayback();
            },
            Stop() {
                if (self._state?.playing)
                    self._togglePlayback();
            },
            Next() {
                self._sendCommand('SteamClient.Music.PlayNext()');
            },
            Previous() {
                self._sendCommand('SteamClient.Music.PlayPrevious()');
            },
            SetPosition(trackId, posUs) {
                if (!self._state || trackId !== self._state.trackId || !Number.isFinite(posUs))
                    return;
                const lenMs = self._state.lengthMs;
                const rawMs = Math.round(posUs / 1000);
                const ms = Math.max(0, lenMs > 0 ? Math.min(lenMs, rawMs) : rawMs);
                self._seekTo(ms);
            },
            Seek(offsetUs) {
                if (!self._state || !Number.isFinite(offsetUs)) return;
                const lenUs = self._state.lengthMs * 1000;
                const rawUs = self._getPositionUs() + offsetUs;
                const clampedUs = Math.max(0, lenUs > 0 ? Math.min(lenUs, rawUs) : rawUs);
                self._seekTo(Math.round(clampedUs / 1000));
            },
            OpenUri(_) {},
        };
    }

    _onTick() {
        if (this._destroyed) return;

        if (!this._ws) {
            const shouldTry = this._tickCount % 5 === 0;
            this._tickCount++;
            if (shouldTry && !this._connecting)
                this._tryConnect();
            return;
        }

        if (this._pendingPollId === null)
            this._poll();
    }

    _tryConnect() {
        if (!this._flagPaths.some(p => GLib.file_test(p, GLib.FileTest.EXISTS)))
            return;

        const msg = Soup.Message.new('GET', CDP_JSON_URL);
        if (!msg) return;

        this._connecting = true;
        this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this._cancellable, (session, res) => {
            let bytes;
            try {
                bytes = session.send_and_read_finish(res);
            } catch (_) {
                this._connecting = false;
                return;
            }
            if (this._destroyed || msg.get_status() !== Soup.Status.OK || !bytes) {
                this._connecting = false;
                return;
            }

            let target;
            try {
                const targets = JSON.parse(this._decoder.decode(bytes.get_data()));
                target = Array.isArray(targets) && targets.find(t =>
                    t.title === 'SharedJSContext' ||
                    t.url?.startsWith('https://steamloopback.host/index.html'));
            } catch (_) {
                this._connecting = false;
                return;
            }

            if (!target?.webSocketDebuggerUrl) {
                this._connecting = false;
                return;
            }
            this._connectWebSocket(target.webSocketDebuggerUrl);
        });
    }

    _connectWebSocket(wsUrl) {
        const msg = Soup.Message.new('GET', wsUrl);
        if (!msg) {
            this._connecting = false;
            return;
        }

        this._session.websocket_connect_async(msg, null, null, GLib.PRIORITY_DEFAULT, this._cancellable, (session, res) => {
            this._connecting = false;
            let ws;
            try {
                ws = session.websocket_connect_finish(res);
            } catch (_) {
                return;
            }
            if (this._destroyed) {
                if (ws.get_state() === Soup.WebsocketState.OPEN)
                    ws.close(Soup.WebsocketCloseCode.NORMAL, null);
                return;
            }

            this._ws = ws;
            this._wsSignalIds = [
                ws.connect('message', (_conn, type, bytes) => this._onMessage(type, bytes)),
                ws.connect('closed', () => this._onDisconnect()),
                ws.connect('error', () => this._onDisconnect()),
            ];
            this._poll();
        });
    }

    _onDisconnect() {
        this._clearWs();
        this._unpublish();
    }

    _clearWs() {
        if (this._quickPollId) {
            GLib.Source.remove(this._quickPollId);
            this._quickPollId = 0;
        }
        this._pendingPollId = null;
        if (this._ws) {
            for (const id of this._wsSignalIds)
                this._ws.disconnect(id);
            this._wsSignalIds = [];
            if (this._ws.get_state() === Soup.WebsocketState.OPEN)
                this._ws.close(Soup.WebsocketCloseCode.NORMAL, null);
            this._ws = null;
        }
    }

    _poll() {
        if (!this._ws || this._ws.get_state() !== Soup.WebsocketState.OPEN) return;

        const id = this._nextId++;
        this._pendingPollId = id;
        this._ws.send_text(JSON.stringify({
            id,
            method: 'Runtime.evaluate',
            params: {
                expression: POLL_SNIPPET,
                returnByValue: true,
                awaitPromise: true,
            },
        }));
    }

    _togglePlayback() {
        if (!this._sendCommand('SteamClient.Music.TogglePlayPause()'))
            return;
        if (!this._state)
            return;

        this._state.positionMs = this._getPositionUs() / 1000;
        this._posUpdatedUs = GLib.get_monotonic_time();
        this._state.playing = !this._state.playing;
        this._toggledUs = GLib.get_monotonic_time();
        this._playerExport?.emit_property_changed(
            'PlaybackStatus',
            new GLib.Variant('s', this._state.playing ? 'Playing' : 'Paused'));
    }

    _seekTo(ms) {
        // Steam skips the position event when the target matches the last position it reported,
        // so move the snippet's clock along with the seek.
        this._sendCommand(`SteamClient.Music.SetPlaybackPosition(${ms}); Object.assign(globalThis.__medialineSteam ?? {}, { pos: ${ms}, posAt: Date.now() });`);
    }

    _sendCommand(expression) {
        if (this._destroyed || !this._ws || this._ws.get_state() !== Soup.WebsocketState.OPEN)
            return false;

        this._ws.send_text(JSON.stringify({
            id: this._nextId++,
            method: 'Runtime.evaluate',
            params: { expression },
        }));

        if (this._quickPollId)
            GLib.Source.remove(this._quickPollId);
        this._quickPollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, QUICK_POLL_DELAY_MS, () => {
            this._quickPollId = 0;
            if (!this._destroyed && this._ws && this._pendingPollId === null)
                this._poll();
            return GLib.SOURCE_REMOVE;
        });
        return true;
    }

    _onMessage(type, bytes) {
        if (this._destroyed || type !== Soup.WebsocketDataType.TEXT) return;

        let msg;
        try {
            msg = JSON.parse(this._decoder.decode(bytes.get_data()));
        } catch (_) {
            return;
        }
        if (msg.id !== this._pendingPollId) return;
        this._pendingPollId = null;

        if (msg.error || msg.result?.exceptionDetails) return;

        const raw = msg.result?.result?.value;
        if (typeof raw !== 'string') return;

        let data;
        try {
            data = JSON.parse(raw);
        } catch (_) {
            return;
        }

        if (!data?.active) {
            this._unpublish();
            return;
        }
        this._applyState(data);
    }

    _applyState(data) {
        const appid = Math.max(0, Math.floor(Number(data.appid) || 0));
        const track = Math.max(0, Math.floor(Number(data.track) || 0));
        const lengthMs = Math.max(0, Math.round(Number(data.lengthMs) || 0));
        const positionMs = Math.max(0, Number(data.positionMs) || 0);
        const repeat = Math.max(0, Math.min(2, Math.floor(Number(data.repeat) || 0)));
        const volume = Math.max(0, Math.min(100, Number(data.volume) || 0));
        const next = {
            playing: Boolean(data.playing),
            repeat,
            shuffle: Boolean(data.shuffle),
            volume,
            lengthMs,
            positionMs,
            trackId: `/com/steampowered/music/${appid}/${track}`,
            title: String(data.title ?? ''),
            album: String(data.album ?? ''),
            artists: Array.isArray(data.artists) ? data.artists.map(String) : [],
            artUrl: String(data.artUrl ?? ''),
        };

        this._posUpdatedUs = GLib.get_monotonic_time();
        const prev = this._state;
        // Steam reports a toggle a moment later, and older poll replies still carry the old state.
        if (prev && GLib.get_monotonic_time() - this._toggledUs < TOGGLE_HOLD_US)
            next.playing = prev.playing;
        const metaChanged = !prev ||
            prev.trackId !== next.trackId ||
            prev.lengthMs !== next.lengthMs ||
            prev.title !== next.title ||
            prev.album !== next.album ||
            prev.artUrl !== next.artUrl ||
            !sameArray(prev.artists, next.artists);

        if (metaChanged) {
            const meta = {
                'mpris:trackid': new GLib.Variant('o', next.trackId),
                'mpris:length': new GLib.Variant('x', next.lengthMs * 1000),
                'xesam:title': new GLib.Variant('s', next.title),
                'xesam:album': new GLib.Variant('s', next.album),
                'xesam:artist': new GLib.Variant('as', next.artists),
            };
            if (next.artUrl)
                meta['mpris:artUrl'] = new GLib.Variant('s', next.artUrl);
            this._metadata = meta;
        }

        this._state = next;

        if (!prev) {
            this._publish();
            return;
        }

        if (prev.playing !== next.playing)
            this._playerExport.emit_property_changed('PlaybackStatus', new GLib.Variant('s', next.playing ? 'Playing' : 'Paused'));
        if (prev.repeat !== next.repeat)
            this._playerExport.emit_property_changed('LoopStatus', new GLib.Variant('s', LOOP_STATUSES[next.repeat]));
        if (prev.shuffle !== next.shuffle)
            this._playerExport.emit_property_changed('Shuffle', new GLib.Variant('b', next.shuffle));
        if (prev.volume !== next.volume)
            this._playerExport.emit_property_changed('Volume', new GLib.Variant('d', next.volume / 100));
        if (metaChanged)
            this._playerExport.emit_property_changed('Metadata', new GLib.Variant('a{sv}', this._metadata));
    }

    _getPositionUs() {
        if (!this._state) return 0;
        const baseUs = Math.round(this._state.positionMs * 1000);
        const elapsedUs = this._state.playing
            ? Math.max(0, GLib.get_monotonic_time() - this._posUpdatedUs)
            : 0;
        const raw = baseUs + elapsedUs;
        const lenUs = this._state.lengthMs * 1000;
        return lenUs > 0 ? Math.min(raw, lenUs) : raw;
    }

    _publish() {
        if (this._rootExport || this._destroyed) return;
        this._rootExport = Gio.DBusExportedObject.wrapJSObject(ROOT_XML, this._dbusHandler);
        this._playerExport = Gio.DBusExportedObject.wrapJSObject(PLAYER_XML, this._dbusHandler);
        this._rootExport.export(Gio.DBus.session, OBJECT_PATH);
        this._playerExport.export(Gio.DBus.session, OBJECT_PATH);
        this._busNameId = Gio.bus_own_name_on_connection(
            Gio.DBus.session, BUS_NAME, Gio.BusNameOwnerFlags.NONE, null, null);
    }

    _unpublish() {
        if (this._busNameId) {
            Gio.bus_unown_name(this._busNameId);
            this._busNameId = 0;
        }
        if (this._playerExport) {
            this._playerExport.unexport();
            this._playerExport = null;
        }
        if (this._rootExport) {
            this._rootExport.unexport();
            this._rootExport = null;
        }
        this._state = null;
        this._metadata = null;
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;

        if (this._tickId) {
            GLib.Source.remove(this._tickId);
            this._tickId = 0;
        }
        if (this._quickPollId) {
            GLib.Source.remove(this._quickPollId);
            this._quickPollId = 0;
        }

        this._cancellable.cancel();

        if (this._ws && this._ws.get_state() === Soup.WebsocketState.OPEN) {
            this._ws.send_text(JSON.stringify({
                id: this._nextId++,
                method: 'Runtime.evaluate',
                params: { expression: 'globalThis.__medialineSteam?.unreg?.()' },
            }));
        }
        this._clearWs();
        this._unpublish();
    }
}
