// The player orchestrator: opens an MKV via the WASM remuxer, drives MSE playback, and
// wires the control-bar track/chapter/subtitle menus. Extracted from the demo apps' main.js
// so both the embed and the full web app share one implementation. All DOM access goes
// through the `refs` returned by buildControlBar (scoped, no global ids), and all user-facing
// messages are emitted as events so each app renders its own status chrome.

import '@videojs/html/video/skin';
import '@videojs/html/video/skin.css';
// The skin inlines its own SVGs, but our ejected markup uses <media-icon name="…">, which
// needs the element defined and the default icon set registered.
import '@videojs/html/icons/element/default';

import initWasm, { MatroskaPlayer } from '@matroska-js/remux';
import { MseController } from './mse.js';
import {
  SubtitleTrack,
  SubtitleRenderer,
  BitmapSubtitleTrack,
  BitmapSubtitleRenderer,
} from './subtitles.js';
import { TrackMenu } from './menu.js';
import { buildControlBar } from './controlBar.js';
import { verifyLicense } from './license.js';

// Default watermark, forced on for unlicensed players (see the constructor and _applyLicense).
// A valid license removes it and lets the caller show their own via `opts.watermark`.
const DEFAULT_WATERMARK = Object.freeze({
  text: 'matroska.js',
  href: 'https://github.com/davidprojekt/matroska.js',
});

// Plain-text subtitle codecs we extract to WebVTT and attach as a native <track>.
const TEXT_SUB_CODECS = new Set(['S_TEXT/UTF8', 'S_TEXT/WEBVTT', 'S_TEXT/ASCII']);
// ASS/SSA codecs rendered via libass (JASSUB) over a canvas overlay.
const ASS_SUB_CODECS = new Set(['S_TEXT/ASS', 'S_TEXT/SSA']);
// PGS (HDMV) bitmap subtitles rendered via libpgs over a canvas overlay. VobSub/DVBSUB
// are also bitmap formats but libpgs can't render them, so they stay unsupported.
const PGS_SUB_CODECS = new Set(['S_HDMV/PGS']);
// The two canvas-overlay kinds (ASS + PGS); they share the ≤2 simultaneous-render cap.
const CANVAS_SUB_KINDS = new Set(['ass', 'pgs']);

// Royalty-free MSE mimes the transcoder may output (AAC-LC preferred, Opus fallback). Kept in
// sync with audioTranscoder.js's OUTPUTS. Hardcoded (rather than imported) so referencing it
// doesn't pull @ffmpeg/* into the main chunk — the transcoder module is only reached via a
// dynamic import.
const TRANSCODE_OUT_MIMES = ['audio/mp4; codecs="mp4a.40.2"', 'audio/mp4; codecs="opus"'];

// How long (ms) a notice stays over the video before it hides itself (see _notice).
const NOTICE_MS = 8000;

// Readable names for Matroska audio codec ids, matched by prefix (A_AAC/MPEG4/LC → AAC), for
// user-facing messages. Anything unlisted falls back to the raw codec id.
const AUDIO_CODEC_NAMES = [
  ['A_EAC3', 'E-AC-3'],
  ['A_AC3', 'AC-3'],
  ['A_DTS', 'DTS'],
  ['A_TRUEHD', 'TrueHD'],
  ['A_MLP', 'MLP'],
  ['A_AAC', 'AAC'],
  ['A_OPUS', 'Opus'],
  ['A_VORBIS', 'Vorbis'],
  ['A_FLAC', 'FLAC'],
  ['A_ALAC', 'ALAC'],
  ['A_MPEG/L3', 'MP3'],
  ['A_MPEG/L2', 'MP2'],
  ['A_WAVPACK4', 'WavPack'],
  ['A_TTA1', 'TTA'],
  ['A_PCM', 'PCM'],
];

function audioCodecName(track) {
  const id = track?.codec_id || '';
  const hit = AUDIO_CODEC_NAMES.find(([prefix]) => id.startsWith(prefix));
  return hit ? hit[1] : id || 'unknown';
}

// Whether the browser can play a track's remuxed fMP4 directly.
const nativelySupported = (t) => !!t.mime && MediaSource.isTypeSupported(t.mime);

const subKind = (t) =>
  ASS_SUB_CODECS.has(t.codec_id)
    ? 'ass'
    : PGS_SUB_CODECS.has(t.codec_id)
      ? 'pgs'
      : TEXT_SUB_CODECS.has(t.codec_id)
        ? 'text'
        : null;

// Init the WASM module once per page, no matter how many players exist.
let wasmReady = null;
const ensureWasm = () => (wasmReady ||= initWasm());

// Two language tags match if equal or share the same primary subtag (e.g. "jpn"/"ja").
function langMatch(a, b) {
  if (!a || !b) return false;
  a = a.toLowerCase();
  b = b.toLowerCase();
  return a === b || a.slice(0, 2) === b.slice(0, 2);
}

export class MkvPlayer {
  constructor(container, opts = {}) {
    if (!container) throw new Error('createPlayer requires a container element');
    this.container = container;
    this.destroyed = false;

    // --- event emitter (callbacks in opts are sugar over on/off) ---
    this._listeners = { status: [], error: [], ready: [], tracks: [] };
    if (opts.onStatus) this.on('status', opts.onStatus);
    if (opts.onError) this.on('error', opts.onError);
    if (opts.onReady) this.on('ready', opts.onReady);
    if (opts.onTracks) this.on('tracks', opts.onTracks);

    // --- ffmpeg / transcoding config ---
    const base = opts.baseURL ?? import.meta?.env?.BASE_URL ?? '/';
    this._coreURL = opts.ffmpeg?.coreURL ?? `${base}ffmpeg/ffmpeg-core.js`;
    this._wasmURL = opts.ffmpeg?.wasmURL ?? `${base}ffmpeg/ffmpeg-core.wasm`;
    // `transcode`: 'auto' (default) honors the __TRANSCODE__ build define if the consuming
    // app sets one, else defaults on; `true`/`false` force it. The typeof guard means a
    // published-library consumer that never defines __TRANSCODE__ still works.
    const buildFlag = typeof __TRANSCODE__ !== 'undefined' ? __TRANSCODE__ : true;
    const t = opts.transcode ?? 'auto';
    this._wantTranscode = t === 'auto' ? buildFlag : !!t;

    // Default title shown in the title bar for every load, unless a per-load `title` overrides
    // it. When neither is given the library falls back to the MKV segment title, then the URL
    // filename (see _load).
    this._title = opts.title ?? null;

    // Bottom-right watermark. Shown by DEFAULT (the matroska.js mark) and forced while unlicensed —
    // `opts.watermark` is IGNORED until a valid license is present. A valid `opts.license` removes
    // the default and lets the caller show their OWN watermark (opts.watermark) or none. The
    // license check is async (see _applyLicense), so we start in the forced-default state and relax
    // it on success. The caller's own watermark is a string (→ {text}) or { text, image, href }.
    this._customWatermark =
      typeof opts.watermark === 'string' ? { text: opts.watermark } : opts.watermark ?? null;
    // Undocumented escape hatch. Under AGPL the source is public, so watermark removal can't truly
    // be prevented; this makes the *supported* no-license removal self-identifying in a config
    // rather than a silent fork. Suppresses the watermark outright, no license required.
    const forceOff = opts.iRefuseToSupportTheDeveloper === true;
    // Undocumented embedder-vouch: a first-party host (e.g. the Nextcloud app) that validated the
    // license through its own channel asserts this session is licensed. Trusted as-is — it's a
    // trust signal, not crypto (a signed `opts.license` is verified instead). Treated like a valid
    // license: the default watermark is dropped and the caller's own `watermark` is honored.
    const vouched = opts.embedderValidatedLicense === true;
    // Unlicensed → forced default; licensed (vouch now, or a verified key later) → the caller's own
    // watermark or none; force-off → nothing.
    this._watermark = forceOff ? null : vouched ? this._customWatermark : DEFAULT_WATERMARK;

    // --- build the control bar and capture element references ---
    // Build the watermark element unless force-disabled, so an async license check can restyle it.
    const refs = buildControlBar(container, opts.controls, !forceOff);
    this.refs = refs;
    this.video = refs.video;
    this._setWatermark();
    // A signed license key is verified offline; on success the caller's watermark choice takes over.
    if (!forceOff && !vouched && opts.license) this._applyLicense(opts.license);

    // Track menus live in the control bar; each exists only if that control is enabled.
    this.audioMenu = refs.audioTrigger
      ? new TrackMenu(refs.audioTrigger, refs.audioMenu, (v) => this._onAudioSelect(Number(v)))
      : null;
    // Subtitles allow up to two simultaneous tracks (dual subs), so this menu is
    // multi-select; each pick reports the full set of active track numbers.
    this.subsMenu = refs.subsTrigger
      ? new TrackMenu(refs.subsTrigger, refs.subsMenu, (v) => this._onSubSelect(v), {
          multiSelect: true,
          maxSelect: 2,
        })
      : null;
    this.chapterMenu = refs.chaptersTrigger
      ? new TrackMenu(refs.chaptersTrigger, refs.chaptersMenu, (v) => this._onChapterSelect(v))
      : null;

    // --- per-session state ---
    this.activePlayer = null;
    // Subtitles: a cue cache per canvas-rendered track (ASS or PGS; fed continuously from
    // load), plus a renderer per *displayed* track (≤2 total, any mix). Fonts (ASS only)
    // are shared across renderers.
    this.subTracks = new Map(); // track number → SubtitleTrack | BitmapSubtitleTrack (cue cache)
    this.subRenderers = new Map(); // track number → SubtitleRenderer | BitmapSubtitleRenderer (while displayed)
    this.subFonts = []; // Uint8Array[] font attachments, shared by all ASS renderers
    this.activeSubNumbers = new Set(); // canvas-rendered (ASS/PGS) track numbers currently shown
    this.trackList = [];
    this.chapterList = [];
    this.userChoseSub = false;
    this.loadedSubs = new Map(); // track number → HTMLTrackElement (text path)
    this.subtitleInfo = new Map(); // track number → { language, name }
    this.subKindByNumber = new Map(); // track number → 'ass' | 'pgs' | 'text'
    this.controller = null;
    this.transcoder = null;
    this.subtitleObjectUrls = [];

    // Bound handlers (stored so destroy() can detach them).
    this._onPrevChapter = () => this._goToPrevChapter();
    this._onNextChapter = () => this._goToNextChapter();
    this._onTimeUpdate = () => this._highlightCurrentChapter();
    // A click dismisses a notice; it must not reach the player's click-to-play gesture.
    this._onNoticeClick = (e) => {
      e.stopPropagation();
      this._hideNotice();
    };
    this._noticeTimer = null;
    if (refs.notice) refs.notice.addEventListener('click', this._onNoticeClick);
    if (refs.prevChapter) refs.prevChapter.addEventListener('click', this._onPrevChapter);
    if (refs.nextChapter) refs.nextChapter.addEventListener('click', this._onNextChapter);
    this.video.addEventListener('timeupdate', this._onTimeUpdate);
  }

  // ---- events ----
  on(event, fn) {
    (this._listeners[event] ||= []).push(fn);
    return this;
  }
  off(event, fn) {
    const list = this._listeners[event];
    if (list) this._listeners[event] = list.filter((f) => f !== fn);
    return this;
  }
  _emit(event, ...args) {
    for (const fn of this._listeners[event] || []) {
      try {
        fn(...args);
      } catch (e) {
        console.error(e);
      }
    }
  }
  // Emit a status message. level: 'loading' (blocking work, before playback starts) or
  // 'info' (incidental — apps may choose to ignore these once playing).
  _status(msg, level = 'info') {
    console.log('[player]', msg);
    this._emit('status', msg, { level });
  }

  // Show a short message over the video — something the viewer should know while watching (e.g.
  // an audio track that can't be played) — and emit it as a 'warning' status. Hides itself after
  // NOTICE_MS; a click dismisses it sooner.
  _notice(msg) {
    this._status(msg, 'warning');
    const el = this.refs.notice;
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(this._noticeTimer);
    this._noticeTimer = setTimeout(() => this._hideNotice(), NOTICE_MS);
  }

  _hideNotice() {
    clearTimeout(this._noticeTimer);
    this._noticeTimer = null;
    if (this.refs.notice) this.refs.notice.hidden = true;
  }

  // Filename component of a URL, for use as a fallback title. Returns null for blob:/data:
  // URLs (object URLs carry no meaningful name) or anything unparseable.
  _basenameFromUrl(url) {
    try {
      const u = new URL(url, window.location.href);
      if (u.protocol === 'blob:' || u.protocol === 'data:') return null;
      const base = decodeURIComponent((u.pathname.split('/').pop() || '').trim());
      return base || null;
    } catch {
      return null;
    }
  }

  // Write the title bar text and hide the bar entirely when there's nothing to show.
  _setTitle(title) {
    const el = this.refs.titleBar;
    if (!el) return;
    const text = title || '';
    el.textContent = text;
    el.hidden = !text;
  }

  // Populate the watermark from `this._watermark` ({ text, image, href }) and reveal it. An
  // `image` renders as an <img> (logo); otherwise `text` renders as plain text. When `href` is
  // given the content is wrapped in a link (made clickable via CSS pointer-events). Called once
  // from the constructor; the element only exists when a watermark was configured.
  _setWatermark() {
    const el = this.refs.watermark;
    const wm = this._watermark;
    if (!el) return;
    // Idempotent: clear any previous content so this can re-run when the license state changes.
    el.replaceChildren();
    el.classList.remove('mkv-watermark--link');
    if (!wm) {
      el.hidden = true;
      return;
    }

    let content;
    if (wm.image) {
      const img = document.createElement('img');
      img.src = wm.image;
      img.alt = wm.text || '';
      content = img;
    } else if (wm.text) {
      content = document.createTextNode(wm.text);
    } else {
      return; // nothing to show
    }

    if (wm.href) {
      const a = document.createElement('a');
      a.href = wm.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.appendChild(content);
      el.classList.add('mkv-watermark--link');
      el.appendChild(a);
    } else {
      el.appendChild(content);
    }
    el.hidden = false;
  }

  // Verify a supplied license key offline. On success, drop the forced default watermark and honor
  // the caller's own `watermark` (their brand, or none); an invalid key leaves the default forced.
  async _applyLicense(key) {
    let ok = false;
    try {
      ok = await verifyLicense(key);
    } catch {
      ok = false;
    }
    if (this.destroyed || !ok) return;
    this._watermark = this._customWatermark; // may be null → no watermark at all
    this._setWatermark();
  }

  async _preflight(url) {
    // The remuxer relies on HTTP byte ranges (206) and, cross-origin, on CORS. Probe up
    // front so a server that lacks them produces a clear message, not silent empty.
    let resp;
    try {
      resp = await fetch(url, { headers: { Range: 'bytes=0-1' } });
    } catch (e) {
      throw new Error(
        `Cannot fetch ${url} (${e.message}). If it's a different origin, the server needs CORS (Access-Control-Allow-Origin).`
      );
    }
    if (resp.status !== 206) {
      throw new Error(
        `Server returned ${resp.status} for a Range request (expected 206). ` +
          `The video must be served with byte-range support.`
      );
    }
  }

  async load(url, { skipPreflight = false, title } = {}) {
    try {
      await this._load(url, { skipPreflight, title });
    } catch (e) {
      console.error(e);
      this._emit('error', e);
      throw e;
    }
  }

  async _load(url, { skipPreflight, title }) {
    if (this.destroyed) throw new Error('player destroyed');
    this._status(`Opening ${url} …`, 'loading');
    await ensureWasm();

    if (!skipPreflight) await this._preflight(url);

    this._teardownSession();

    const player = await MatroskaPlayer.open(url);
    this.activePlayer = player;

    // Title precedence: explicit per-load title → constructor default → MKV segment title →
    // URL filename. `player.title()` returns undefined when the file carries no Info\Title.
    this._setTitle(title ?? this._title ?? player.title() ?? this._basenameFromUrl(url));
    const tracks = JSON.parse(player.tracks());
    this.trackList = tracks;
    this.chapterList = JSON.parse(player.chapters());
    const durationMs = Number(player.duration_ms());
    const cueTimes = JSON.parse(player.cue_times()).map(Number);

    const videoTracks = tracks.filter((t) => t.type === 'video');
    const audioTracks = tracks.filter((t) => t.type === 'audio');
    const subtitleTracks = tracks.filter((t) => t.type === 'subtitle');

    this._reportTracks(tracks);
    this._emit('tracks', tracks);

    // Audio whose codec the browser can't decode natively can be transcoded in-browser with
    // ffmpeg.wasm (gated on the `transcode` option and a royalty-free output — Opus or AAC-LC —
    // being MSE-appendable here; AAC-LC covers browsers without Opus-in-MP4 such as Safari).
    const canTranscode =
      this._wantTranscode && TRANSCODE_OUT_MIMES.some((m) => MediaSource.isTypeSupported(m));
    this._canTranscode = canTranscode;

    // Spin up the transcoder (lazily — it only downloads the ffmpeg core on first use) when
    // some audio track needs it. Confined to a dynamic import so a `transcode:false` build
    // never pulls @ffmpeg/* at runtime (and a TRANSCODE=off app build tree-shakes it away).
    if (canTranscode && audioTracks.some((t) => !nativelySupported(t))) {
      const { AudioTranscoder } = await import('./audioTranscoder.js');
      this.transcoder = new AudioTranscoder({ coreURL: this._coreURL, wasmURL: this._wasmURL });
    }

    const videoTrack = videoTracks.find(nativelySupported) || null;
    // Prefer a natively-playable audio track (default first) so we only transcode when there's
    // no native option; otherwise fall back to the default/first track via transcoding.
    const defaultAudio =
      audioTracks.find((t) => t.default && nativelySupported(t)) ||
      audioTracks.find(nativelySupported) ||
      (canTranscode ? audioTracks.find((t) => t.default) || audioTracks[0] || null : null) ||
      null;

    this._buildChapterMarkers(durationMs);

    // ASS (libass) and PGS (libpgs) tracks render over a canvas overlay; a cue cache is
    // built for each and fed continuously so any track can be shown instantly (dual subs
    // allowed, max two). Plain-text subs are listed but disabled (the WebVTT path is not
    // wired into the overlay), as are bitmap formats libpgs can't render (VobSub/DVBSUB).
    const subItems = [{ value: '', label: 'Off' }];
    for (const t of subtitleTracks) {
      this.subtitleInfo.set(t.number, { language: t.language, name: t.name });
      const kind = subKind(t);
      if (kind) this.subKindByNumber.set(t.number, kind);
      if (kind === 'ass') {
        const header = player.subtitle_header(BigInt(t.number));
        this.subTracks.set(t.number, new SubtitleTrack(header));
      } else if (kind === 'pgs') {
        this.subTracks.set(t.number, new BitmapSubtitleTrack());
      }
      const renderable = CANVAS_SUB_KINDS.has(kind);
      const tag = renderable
        ? (kind === 'pgs' ? ' [PGS]' : '') + (t.forced ? ' [forced]' : '')
        : ` [${t.codec_id} — unsupported]`;
      subItems.push({
        value: String(t.number),
        label: `${t.language || '??'}${t.name ? ' — ' + t.name : ''}${tag}`,
        disabled: !renderable, // ASS + PGS are wired up
        addable: renderable, // dual-sub add button
      });
    }
    if (this.subsMenu) {
      this.subsMenu.setItems(subItems);
      this.subsMenu.setAvailable(subtitleTracks.length > 0);
    }

    const controller = new MseController(
      player,
      this.video,
      tracks,
      durationMs,
      cueTimes,
      this.transcoder
    );
    this.controller = controller;

    // A track that needs transcoding is test-transcoded before playback (probeAudio): an ffmpeg
    // core without its decoder would otherwise leave the audio buffer empty, and MSE then never
    // starts the video either. On failure, try the next track that needs transcoding (there is no
    // native one, or defaultAudio would be it); if none works, play without sound.
    let startAudio = defaultAudio;
    if (defaultAudio && !nativelySupported(defaultAudio)) {
      this._status('Preparing audio transcoder… (first load downloads the decoder)', 'loading');
      startAudio = null;
      const candidates = [defaultAudio, ...audioTracks.filter((t) => t !== defaultAudio)];
      for (const t of candidates) {
        if (this.destroyed || this.controller !== controller) return;
        if (await controller.probeAudio(t)) {
          startAudio = t;
          break;
        }
      }
      if (this.destroyed || this.controller !== controller) return;
    }

    // Menus that depend on the starting audio: the audio menu itself, and chapter titles in its
    // language (rebuilt on audio change).
    this._buildAudioMenu(startAudio);
    const audioLang = (startAudio || defaultAudio)?.language ?? null;
    this._buildChapterMenu(audioLang);

    if (audioTracks.length && !startAudio) {
      const names = [...new Set(audioTracks.map(audioCodecName))].join(', ');
      this._notice(`This browser can't play the audio (${names}). Playing without sound.`);
    } else if (startAudio && defaultAudio && startAudio !== defaultAudio) {
      this._notice(
        `This browser can't play the ${audioCodecName(defaultAudio)} audio track. ` +
          `Playing ${this._audioLabel(startAudio)} instead.`
      );
    }

    await this.controller.start(videoTrack, startAudio);

    // Stream cues for every canvas-rendered track (ASS + PGS) from the start (caches fill as
    // playback progresses), so enabling a track later is instant and never drops the line
    // already on screen. PGS caches take the binary (subtitle_bitmap_events) feed path.
    this.controller.setSubtitleSinks(
      [...this.subTracks.entries()].map(([trackNumber, sink]) => ({
        trackNumber,
        sink,
        binary: this.subKindByNumber.get(trackNumber) === 'pgs',
      }))
    );

    // Fonts download out-of-band (separate connections) so they don't disturb the single
    // forward media stream; subtitles render once they arrive. Fire and forget.
    this._loadFonts(player, url).catch((e) => console.warn('font loading failed', e));

    // Soft-force any forced subtitle matching the starting audio language.
    if (audioLang) this._applyForcedSubtitle(audioLang);

    const info = {
      videoCodec: videoTrack ? videoTrack.codec_string : null,
      audioCodec: startAudio ? startAudio.codec_string : null,
      subtitleCount: subtitleTracks.length,
      durationMs,
    };
    this._emit('ready', info);
    this._status(
      `Loaded. video=${info.videoCodec || 'none'} audio=${info.audioCodec || 'none'} ` +
        `subs=${info.subtitleCount} duration=${(durationMs / 1000).toFixed(1)}s`,
      'info'
    );
  }

  // Extract one subtitle track to WebVTT and attach it as a <track>. The WASM scan reads the
  // whole file, so this runs only when the user picks the track.
  async _loadSubtitle(player, number) {
    const vtt = await player.subtitles(BigInt(number));
    if (!vtt) return null;
    const info = this.subtitleInfo.get(number) || {};
    const blob = new Blob([vtt], { type: 'text/vtt' });
    const objectUrl = URL.createObjectURL(blob);
    this.subtitleObjectUrls.push(objectUrl);
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = `${info.language || '??'}${info.name ? ' — ' + info.name : ''}`;
    track.srclang = (info.language || 'und').slice(0, 3);
    track.src = objectUrl;
    this.video.appendChild(track);
    this.loadedSubs.set(number, track);
    return track;
  }

  // Reconcile the set of active subtitle tracks against `values` (array of track-number
  // strings; [] = off). ASS (libass) and PGS (libpgs) tracks render over canvas overlays,
  // up to two at once in any mix, seeded instantly from their always-filling cue cache. A
  // text track uses the native <track> path (single).
  async _selectSubtitle(values) {
    if (!this.activePlayer) return;
    const nums = (Array.isArray(values) ? values : values ? [values] : [])
      .map(Number)
      .filter((n) => !Number.isNaN(n));
    const wantCanvas = new Set(
      nums.filter((n) => CANVAS_SUB_KINDS.has(this.subKindByNumber.get(n)))
    );
    const textNum = nums.find((n) => this.subKindByNumber.get(n) === 'text');

    // Canvas overlays (ASS/PGS): drop renderers no longer wanted, add newly wanted (cache primed).
    for (const n of [...this.activeSubNumbers]) {
      if (!wantCanvas.has(n)) this._disableCanvasRenderer(n);
    }
    for (const n of wantCanvas) {
      if (!this.activeSubNumbers.has(n)) this._enableCanvasRenderer(n);
    }

    // Text (native <track>): single at a time.
    for (const tt of this.video.textTracks) tt.mode = 'disabled';
    if (textNum != null) await this._showTextSubtitle(textNum);

    if (this.activeSubNumbers.size) {
      this._status(`Subtitles on (${this.activeSubNumbers.size}).`);
    }
  }

  // Create a canvas overlay for ASS/PGS track `number` and seed it from the cache instantly.
  // ASS → JASSUB (buildDoc string); PGS → libpgs (buildBuffer ArrayBuffer). Both caches share
  // the `onChange`/build contract, so the wiring differs only in the renderer and build call.
  _enableCanvasRenderer(number) {
    const cache = this.subTracks.get(number);
    if (!cache || this.subRenderers.has(number)) return;
    const isPgs = this.subKindByNumber.get(number) === 'pgs';
    const renderer = isPgs
      ? new BitmapSubtitleRenderer(this.video)
      : new SubtitleRenderer(this.video, this.subFonts);
    const build = isPgs ? () => cache.buildBuffer() : () => cache.buildDoc();
    this.subRenderers.set(number, renderer);
    this.activeSubNumbers.add(number);
    // Push later cue batches into this renderer (debounced) while it stays displayed.
    cache.onChange = () => renderer.update(build());
    Promise.resolve(renderer.show(build())).catch((e) => console.warn('subtitle render failed', e));
  }

  _disableCanvasRenderer(number) {
    const cache = this.subTracks.get(number);
    if (cache) cache.onChange = null;
    const renderer = this.subRenderers.get(number);
    if (renderer) renderer.destroy();
    this.subRenderers.delete(number);
    this.activeSubNumbers.delete(number);
  }

  async _showTextSubtitle(number) {
    let el = this.loadedSubs.get(number);
    if (!el) {
      this._status('Extracting subtitles (one-time scan)…', 'loading');
      try {
        el = await this._loadSubtitle(this.activePlayer, number);
      } catch (e) {
        console.error(e);
        this._status('Subtitle extraction failed: ' + e.message);
        return;
      }
      if (!el) {
        this._status('No subtitle cues found for that track.');
        return;
      }
      this._status('Subtitles ready.');
    }
    if (el.track) el.track.mode = 'showing';
  }

  // Menu callbacks.
  async _onAudioSelect(number) {
    const controller = this.controller;
    if (!controller) return;
    const t = this.trackList.find((x) => x.number === number);
    const previous = controller.audio$ ? controller.audio$.track : null;
    const switched = await controller.switchAudio(number);
    if (this.controller !== controller) return; // a new file was loaded meanwhile
    if (!switched) {
      // Keep the current track: re-check it in the menu (and grey out the one that failed).
      this._buildAudioMenu(previous);
      if (t && controller.audioUnplayable(number)) {
        this._notice(`This browser can't play the ${audioCodecName(t)} audio track.`);
      }
      return;
    }
    if (t) {
      this._applyForcedSubtitle(t.language);
      this._buildChapterMenu(t.language); // re-pick chapter titles for the new audio language
    }
  }

  // Audio track menu (v10 has no audio-track feature, so this is custom). A track the browser
  // can't play natively is tagged [transcoded] while transcoding is available, and disabled as
  // [unsupported] when it isn't or when probing showed the core can't decode it.
  _buildAudioMenu(selected) {
    if (!this.audioMenu) return;
    const audioTracks = this.trackList.filter((t) => t.type === 'audio');
    this.audioMenu.setItems(
      audioTracks.map((t) => {
        const native = nativelySupported(t);
        const playable =
          native ||
          (this._canTranscode && !(this.controller && this.controller.audioUnplayable(t.number)));
        const tag = native ? '' : playable ? ' [transcoded]' : ' [unsupported]';
        return {
          value: String(t.number),
          label: `${this._audioLabel(t)}${tag}`,
          disabled: !playable,
          selected: t === selected,
        };
      })
    );
    this.audioMenu.setAvailable(audioTracks.length > 0);
  }

  _audioLabel(t) {
    return `${t.language || '??'} — ${t.name || t.codec_id}`;
  }

  _onSubSelect(values) {
    this.userChoseSub = true; // explicit choice — forced-subtitle logic must not override it
    this._selectSubtitle(values);
  }

  // ---- Chapters ----

  // Pick a chapter's title in the audio language (BCP-47 then ISO-639), else the first.
  _pickChapterTitle(chapter, audioLang) {
    const displays = chapter.displays || [];
    if (audioLang) {
      const m = displays.find((d) => langMatch(d.languageBcp47 || d.language, audioLang));
      if (m) return m.text;
    }
    return (displays[0] && displays[0].text) || 'Chapter';
  }

  // ms → `m:ss` or `h:mm:ss`.
  _fmtChapterTime(ms) {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  }

  _buildChapterMenu(audioLang) {
    const has = this.chapterList.length > 0;
    if (this.chapterMenu) {
      this.chapterMenu.setItems(
        this.chapterList.map((c) => ({
          value: String(c.startMs),
          label: `${this._fmtChapterTime(c.startMs)}  ${this._pickChapterTitle(c, audioLang)}`,
        }))
      );
      this.chapterMenu.setAvailable(has);
    }
    if (this.refs.prevChapter) this.refs.prevChapter.hidden = !has;
    if (this.refs.nextChapter) this.refs.nextChapter.hidden = !has;
    this._highlightCurrentChapter();
  }

  // Place a tick on the time slider at each chapter boundary (positioned by % of duration).
  _buildChapterMarkers(durationMs) {
    const el = this.refs.chapterMarkers;
    if (!el) return;
    el.textContent = '';
    if (!this.chapterList.length || !(durationMs > 0)) return;
    for (const c of this.chapterList) {
      if (c.startMs <= 0 || c.startMs >= durationMs) continue; // skip the implicit start
      const tick = document.createElement('div');
      tick.className = 'vjs-chapter-marker';
      tick.style.left = `${(c.startMs / durationMs) * 100}%`;
      el.appendChild(tick);
    }
  }

  _seekTo(seconds) {
    if (Number.isFinite(seconds)) this.video.currentTime = Math.max(0, seconds);
  }

  _onChapterSelect(value) {
    this._seekTo(Number(value) / 1000);
  }

  // Index of the chapter containing `ms` (largest startMs ≤ ms), or -1 before the first.
  _currentChapterIndex(ms) {
    let idx = -1;
    for (let i = 0; i < this.chapterList.length; i++) {
      if (this.chapterList[i].startMs <= ms + 1) idx = i;
      else break;
    }
    return idx;
  }

  // Highlight the current chapter in the menu as playback progresses.
  _highlightCurrentChapter() {
    if (!this.chapterMenu || !this.chapterList.length) return;
    const idx = this._currentChapterIndex(this.video.currentTime * 1000);
    this.chapterMenu.setValue(idx >= 0 ? String(this.chapterList[idx].startMs) : null);
  }

  _goToNextChapter() {
    const ms = this.video.currentTime * 1000;
    const next = this.chapterList.find((c) => c.startMs > ms + 250);
    if (next) this._seekTo(next.startMs / 1000);
  }

  _goToPrevChapter() {
    const ms = this.video.currentTime * 1000;
    const idx = this._currentChapterIndex(ms);
    if (idx <= 0) {
      this._seekTo(0);
      return;
    }
    // >3s into the current chapter restarts it; otherwise jump to the previous one.
    const restart = ms - this.chapterList[idx].startMs > 3000;
    this._seekTo(this.chapterList[restart ? idx : idx - 1].startMs / 1000);
  }

  // Fetch font attachments out-of-band (one Range request each, parallel, on separate
  // connections) so they never contend with the single forward media stream, and hand the
  // bytes to libass. baseUrl is the same URL the demuxer plays from (HTTP or a blob: URL —
  // both support Range).
  async _loadFonts(player, baseUrl) {
    const fonts = this.subFonts; // identity check below: bail if a new file loaded meanwhile
    let list;
    try {
      list = JSON.parse(player.font_attachments());
    } catch {
      return;
    }
    if (!list.length) return;
    await Promise.all(
      list.map(async (f) => {
        try {
          const resp = await fetch(baseUrl, { headers: { Range: `bytes=${f.start}-${f.end}` } });
          const buf = new Uint8Array(await resp.arrayBuffer());
          // If the server ignored Range and returned the whole body (200), slice ourselves.
          const data = resp.status === 206 ? buf : buf.slice(Number(f.start), Number(f.end) + 1);
          if (fonts !== this.subFonts) return; // a new file loaded meanwhile — drop it
          fonts.push(data); // seeds renderers created later
          for (const r of this.subRenderers.values()) r.addFont(data); // and any showing now
        } catch (e) {
          console.warn(`font "${f.name}" fetch failed`, e);
        }
      })
    );
  }

  // Soft-force a forced subtitle for `audioLang` (foreign signs/songs) — but only if the user
  // hasn't made their own subtitle choice.
  _applyForcedSubtitle(audioLang) {
    if (this.userChoseSub) return;
    const forced = this.trackList.find(
      (t) =>
        t.type === 'subtitle' &&
        t.forced &&
        this.subKindByNumber.has(t.number) &&
        langMatch(t.language, audioLang)
    );
    if (!forced) return;
    if (this.subsMenu) this.subsMenu.setValue([String(forced.number)]);
    this._selectSubtitle([String(forced.number)]); // programmatic — keep userChoseSub false
  }

  _reportTracks(tracks) {
    const lines = tracks.map(
      (t) =>
        `  #${t.number} ${t.type} ${t.codec_id} ${t.mime ? `(${t.mime})` : '(not muxable)'} lang=${t.language}`
    );
    console.log('Tracks:\n' + lines.join('\n'));
  }

  // Tear down the current playback session (called between loads and on destroy).
  _teardownSession() {
    if (this.controller) {
      try {
        this.video.removeAttribute('src');
        this.video.load();
      } catch (_) {}
      this.controller = null;
    }
    this.subtitleObjectUrls.forEach((u) => URL.revokeObjectURL(u));
    this.subtitleObjectUrls = [];
    this.loadedSubs.clear();
    this.subtitleInfo.clear();
    this.subKindByNumber.clear();
    this.userChoseSub = false;
    for (const r of this.subRenderers.values()) r.destroy();
    this.subRenderers.clear();
    this.subTracks.clear();
    this.activeSubNumbers.clear();
    this.subFonts = []; // fresh identity so any in-flight _loadFonts for the old file bails
    if (this.transcoder) {
      this.transcoder.destroy();
      this.transcoder = null;
    }
    this.activePlayer = null;
    for (const t of [...this.video.querySelectorAll('track')]) t.remove();
    if (this.audioMenu) {
      this.audioMenu.setItems([]);
      this.audioMenu.setAvailable(false);
    }
    if (this.subsMenu) {
      this.subsMenu.setItems([]);
      this.subsMenu.setAvailable(false);
    }
    if (this.chapterMenu) {
      this.chapterMenu.setItems([]);
      this.chapterMenu.setAvailable(false);
    }
    this.chapterList = [];
    if (this.refs.chapterMarkers) this.refs.chapterMarkers.textContent = '';
    this._setTitle('');
    this._hideNotice();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this._teardownSession();
    if (this.refs.prevChapter) this.refs.prevChapter.removeEventListener('click', this._onPrevChapter);
    if (this.refs.nextChapter) this.refs.nextChapter.removeEventListener('click', this._onNextChapter);
    this.video.removeEventListener('timeupdate', this._onTimeUpdate);
    if (this.refs.notice) this.refs.notice.removeEventListener('click', this._onNoticeClick);
    this.audioMenu?.destroy();
    this.subsMenu?.destroy();
    this.chapterMenu?.destroy();
    this.container.innerHTML = '';
    this._listeners = { status: [], error: [], ready: [], tracks: [] };
  }
}
