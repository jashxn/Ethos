(function ethosMusic() {
	const S = window.Spicetify;
	if (
		!S?.Player?.addEventListener ||
		!S.Platform ||
		!S.CosmosAsync ||
		!S.LocalStorage ||
		!S.PopupModal ||
		!(S.Topbar?.Button || S.Menu?.Item)
	) {
		setTimeout(ethosMusic, 300);
		return;
	}

	const PORT_KEY = "ethos-music:port";
	const ENABLED_KEY = "ethos-music:enabled";
	const DEFAULT_PORT = 24813;
	const BRIDGE_URL = "https://raw.githubusercontent.com/jashxn/Ethos/main/runtime/library/music/bridge.ps1";
	const PLAYABLE = /^spotify:(track|episode|album|playlist|artist|collection):[A-Za-z0-9]+$/;
	const LIKED = "spotify:collection:tracks";
	const QUEUEABLE = /^spotify:(track|episode):[A-Za-z0-9]+$/;
	const HEX = /^#[0-9a-f]{6}$/;
	const ICON =
		'<svg role="img" height="16" width="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="4.25" cy="12" r="2.25"/><path d="M6.5 12V2.25l3.25 1.5"/><path d="M10.75 8.5h4M10.75 11h3M10.75 13.5h4"/></svg>';

	const validPort = (value) => Number.isInteger(value) && value >= 1024 && value <= 65535;
	const storedPort = Number(S.LocalStorage.get(PORT_KEY));

	let port = validPort(storedPort) ? storedPort : DEFAULT_PORT;
	let enabled = S.LocalStorage.get(ENABLED_KEY) !== "false";
	let socket = null;
	let open = false;
	let roblox = 0;
	let retry = 1000;
	let retryTimer = null;
	let wasLinked = false;
	let signature = "";
	let queueSignature = "";
	let lastPosition = 0;
	let lastSampled = Date.now();
	let lastPlaying = false;
	let button = null;
	let panel = null;
	const palettes = new Map();
	const lyrics = new Map();

	const clamp01 = (value) => Math.min(1, Math.max(0, Number(value) || 0));
	const live = () => open && roblox > 0;

	function send(message) {
		if (socket && open && socket.readyState === WebSocket.OPEN) {
			socket.send(JSON.stringify(message));
		}
	}

	function artUrl(image) {
		if (typeof image !== "string") {
			return null;
		}
		const id = image.match(/^spotify:image:([0-9a-f]+)$/i);
		if (id) {
			return "https://i.scdn.co/image/" + id[1];
		}
		const mosaic = image.match(/^spotify:mosaic:([0-9a-f:]+)$/i);
		if (mosaic) {
			return "https://mosaic.scdn.co/300/" + mosaic[1].split(":").join("");
		}
		return /^https:\/\/\S+$/.test(image) ? image : null;
	}

	function metadataArtists(meta) {
		const artists = [];
		for (let index = 0; index < 10; index++) {
			const name = meta[index === 0 ? "artist_name" : "artist_name:" + index];
			if (typeof name !== "string" || name === "") {
				break;
			}
			artists.push(name);
		}
		return artists;
	}

	function trackOf(entry) {
		if (!entry || typeof entry.uri !== "string" || entry.uri === "") {
			return null;
		}
		const meta = entry.metadata || {};
		const artists = Array.isArray(entry.artists) && entry.artists.length > 0
			? entry.artists.map((artist) => artist?.name).filter((name) => typeof name === "string")
			: metadataArtists(meta);
		const duration = Number(entry.duration?.milliseconds ?? meta.duration) || 0;
		return {
			uri: entry.uri,
			name: String(entry.name || meta.title || ""),
			artists,
			album: String(entry.album?.name || meta.album_title || ""),
			art: artUrl(meta.image_url) || artUrl(entry.album?.images?.[0]?.url) || artUrl(meta.image_large_url),
			duration: Math.max(0, Math.round(duration)),
		};
	}

	function currentItem() {
		const data = S.Player.data;
		return data?.item || data?.track || null;
	}

	function isAd(entry) {
		const data = S.Player.data;
		return Boolean(
			entry &&
				(String(entry.uri).startsWith("spotify:ad:") ||
					entry.type === "ad" ||
					entry.provider === "ad" ||
					data?.track?.provider === "ad")
		);
	}

	function snapshot() {
		const entry = currentItem();
		const track = trackOf(entry);
		if (track && track.duration === 0) {
			track.duration = Math.max(0, Math.round(Number(S.Player.getDuration()) || 0));
		}
		const repeat = Number(S.Player.getRepeat());
		return {
			type: "state",
			version: 1,
			track,
			playing: Boolean(S.Player.isPlaying()),
			position: Math.max(0, Math.round(Number(S.Player.getProgress()) || 0)),
			volume: clamp01(S.Player.getVolume()),
			shuffle: Boolean(S.Player.getShuffle()),
			repeat: repeat === 1 || repeat === 2 ? repeat : 0,
			liked: Boolean(S.Player.getHeart()),
			ad: isAd(entry),
			palette: track ? palettes.get(track.uri) : undefined,
			context: contextUri(),
		};
	}

	// Newer Spotify backs Liked Songs with a hidden playlist, older plays the user's collection;
	// Ethos knows it by one fixed uri either way.
	function likedPlaylist() {
		return S.Platform?.PlayerAPI?._likedSongsUri || null;
	}

	function contextUri() {
		const data = S.Player.data;
		const uri = String(data?.context?.uri || data?.context_uri || "");
		if (uri === likedPlaylist() || /^spotify:user:[^:]+:collection$/.test(uri)) {
			return LIKED;
		}
		return PLAYABLE.test(uri) ? uri : undefined;
	}

	async function username() {
		const name = S.Platform?.username || (await S.User?.getUsername?.());
		return typeof name === "string" && name !== "" ? name : null;
	}

	function libraryImage(images) {
		if (!Array.isArray(images) || images.length === 0) {
			return null;
		}
		const standard = images.find((image) => image?.label === "standard" || image?.label === "default");
		return artUrl((standard || images[0])?.url) || pickImage(images);
	}

	async function rootlist() {
		const body = await S.Platform.RootlistAPI.getContents();
		const items = [];
		const walk = (list) => {
			for (const item of list || []) {
				if (item?.type === "folder") {
					walk(item.items);
				} else if (typeof item?.uri === "string" && item.uri.startsWith("spotify:playlist:")) {
					const owner = item.owner?.displayName || item.owner?.name || "";
					const count = Number(item.totalLength);
					items.push({
						uri: item.uri,
						name: String(item.name || ""),
						artists: [["Playlist", owner, count > 0 ? `${count} songs` : ""].filter(Boolean).join(" · ")],
						art: libraryImage(item.images),
					});
				}
			}
		};
		walk(body?.items);
		return items;
	}

	async function webPlaylists() {
		const body = await S.CosmosAsync.get("https://api.spotify.com/v1/me/playlists?limit=50");
		return (body?.items || [])
			.filter((item) => typeof item?.uri === "string")
			.map((item) => ({
				uri: item.uri,
				name: String(item.name || ""),
				artists: [["Playlist", item.owner?.display_name, item.tracks?.total ? `${item.tracks.total} songs` : ""].filter(Boolean).join(" · ")],
				art: pickImage(item.images),
			}));
	}

	async function sendLibrary() {
		let playlists = [];
		try {
			playlists = await rootlist();
		} catch {
			try {
				playlists = await webPlaylists();
			} catch {}
		}
		const items = [
			{
				uri: LIKED,
				name: "Liked Songs",
				artists: ["Playlist · your likes"],
				art: "https://misc.scdn.co/liked-songs/liked-songs-300.png",
			},
		];
		send({ type: "library", items: items.concat(playlists).slice(0, 50) });
	}

	function sendState() {
		const state = snapshot();
		lastPosition = state.position;
		lastSampled = Date.now();
		lastPlaying = state.playing;
		signature = stateSignature(state);
		send(state);
	}

	function stateSignature(state) {
		return [
			state.track?.uri,
			state.playing,
			Math.round(state.volume * 100),
			state.shuffle,
			state.repeat,
			state.liked,
			state.ad,
			state.context,
		].join("|");
	}

	function queueItems() {
		const next = S.Queue?.nextTracks;
		if (!Array.isArray(next)) {
			return [];
		}
		const items = [];
		for (const entry of next) {
			const track = trackOf(entry?.contextTrack);
			if (!track || track.uri.startsWith("spotify:delimiter") || entry.provider === "ad") {
				continue;
			}
			items.push(track);
			if (items.length >= 20) {
				break;
			}
		}
		return items;
	}

	function sendQueue() {
		const items = queueItems();
		queueSignature = items.map((item) => item.uri).join(",");
		send({ type: "queue", items });
	}

	async function loadPalette(uri) {
		if (!uri || palettes.has(uri) || typeof S.colorExtractor !== "function") {
			return;
		}
		palettes.set(uri, undefined);
		try {
			const colors = await S.colorExtractor(uri);
			const pick = (...keys) => {
				for (const key of keys) {
					const value = String(colors?.[key] || "").toLowerCase();
					if (HEX.test(value)) {
						return value;
					}
				}
				return null;
			};
			const accent = pick("VIBRANT", "PROMINENT");
			const dark = pick("DARK_VIBRANT", "DESATURATED");
			const light = pick("LIGHT_VIBRANT", "VIBRANT_NON_ALARMING");
			if (accent && dark && light) {
				palettes.set(uri, { accent, dark, light });
				if (currentItem()?.uri === uri) {
					sendState();
				}
			}
		} catch {}
	}

	function finishLyrics(lines, synced, source) {
		let list = lines.map((line) => ({
			time: synced ? Math.max(0, Math.round(Number(line.time) || 0)) : 0,
			text: String(line.text ?? "").slice(0, 200),
		}));
		if (!synced) {
			list = list.filter((line) => line.text.trim() !== "" && line.text.trim() !== "♪");
		} else {
			list.sort((a, b) => a.time - b.time);
		}
		return { synced, source, lines: list.slice(0, 400) };
	}

	function parseLrc(text) {
		const lines = [];
		for (const raw of text.split(/\r?\n/)) {
			const times = [];
			let rest = raw;
			let tag;
			while ((tag = rest.match(/^\[(\d+):(\d+(?:\.\d+)?)\]/))) {
				times.push(Number(tag[1]) * 60000 + Math.round(Number(tag[2]) * 1000));
				rest = rest.slice(tag[0].length);
			}
			for (const time of times) {
				lines.push({ time, text: rest.trim() });
			}
		}
		return lines;
	}

	async function fetchLyrics(track) {
		if (track.uri.startsWith("spotify:track:")) {
			try {
				const id = track.uri.split(":")[2];
				const body = await S.CosmosAsync.get(
					`https://spclient.wg.spotify.com/color-lyrics/v2/track/${id}?format=json&vocalRemoval=false&market=from_token`
				);
				const lines = body?.lyrics?.lines;
				if (Array.isArray(lines) && lines.length > 0) {
					const synced = body.lyrics.syncType === "LINE_SYNCED";
					return finishLyrics(
						lines.map((line) => ({ time: line.startTimeMs, text: line.words })),
						synced,
						"spotify"
					);
				}
			} catch {}
		}
		try {
			const query = new URLSearchParams({
				artist_name: track.artists[0] || "",
				track_name: track.name,
				album_name: track.album,
				duration: String(Math.round(track.duration / 1000)),
			});
			const response = await fetch("https://lrclib.net/api/get?" + query);
			if (response.ok) {
				const body = await response.json();
				if (typeof body?.syncedLyrics === "string" && body.syncedLyrics.trim() !== "") {
					return finishLyrics(parseLrc(body.syncedLyrics), true, "lrclib");
				}
				if (typeof body?.plainLyrics === "string" && body.plainLyrics.trim() !== "") {
					return finishLyrics(
						body.plainLyrics.split(/\r?\n/).map((text) => ({ time: 0, text })),
						false,
						"lrclib"
					);
				}
			}
		} catch {}
		return { synced: false, lines: [] };
	}

	async function sendLyrics() {
		const entry = currentItem();
		const track = trackOf(entry);
		if (!track) {
			return;
		}
		if (isAd(entry) || track.name === "") {
			send({ type: "lyrics", uri: track.uri, synced: false, lines: [] });
			return;
		}
		if (!lyrics.has(track.uri)) {
			lyrics.set(track.uri, fetchLyrics(track));
		}
		const found = await lyrics.get(track.uri);
		if (currentItem()?.uri === track.uri) {
			send({ type: "lyrics", uri: track.uri, ...found });
		}
	}

	function sendEverything() {
		sendState();
		sendQueue();
		loadPalette(currentItem()?.uri);
		sendLyrics();
	}

	function pickImage(images) {
		if (!Array.isArray(images) || images.length === 0) {
			return null;
		}
		const sized = images
			.filter((image) => Number(image?.width) >= 64)
			.sort((a, b) => Number(a.width) - Number(b.width));
		return artUrl((sized[0] || images[0])?.url);
	}

	async function search(id, query) {
		if (typeof id !== "string" || id === "" || id.length > 64) {
			return;
		}
		if (typeof query !== "string" || query.trim() === "" || query.length > 100) {
			send({ type: "results", id, error: "Search needs 1 to 100 characters." });
			return;
		}
		try {
			const body = await S.CosmosAsync.get(
				`https://api.spotify.com/v1/search?q=${encodeURIComponent(query.trim())}&type=track&limit=12`
			);
			const items = (body?.tracks?.items || [])
				.filter((track) => typeof track?.uri === "string")
				.map((track) => ({
					uri: track.uri,
					name: String(track.name || ""),
					artists: (track.artists || []).map((artist) => String(artist?.name || "")),
					album: String(track.album?.name || ""),
					art: pickImage(track.album?.images),
					duration: Math.max(0, Math.round(Number(track.duration_ms) || 0)),
				}));
			send({ type: "results", id, items });
		} catch {
			send({ type: "results", id, error: "Spotify search failed. Try again in a moment." });
		}
	}

	async function command(action, value) {
		const player = S.Player;
		switch (action) {
			case "toggle":
				player.togglePlay();
				break;
			case "play":
				if (value === undefined || value === null) {
					player.play();
				} else if (value === LIKED) {
					// The player maps spotify:collection:tracks to its own Liked Songs playlist.
					const user = likedPlaylist() ? null : await username();
					await player.playUri(user ? `spotify:user:${user}:collection` : LIKED);
				} else if (typeof value === "string" && PLAYABLE.test(value)) {
					await player.playUri(value);
				} else {
					throw new Error("Play needs a Spotify track, album, playlist or artist.");
				}
				break;
			case "pause":
				player.pause();
				break;
			case "next":
				player.next();
				break;
			case "previous":
				player.back();
				break;
			case "like":
				player.toggleHeart();
				break;
			case "seek": {
				if (typeof value !== "number" || !Number.isFinite(value)) {
					throw new Error("Seek needs a time in milliseconds.");
				}
				const duration = Number(player.getDuration()) || Infinity;
				const target = Math.min(Math.round(value), duration);
				player.seek(target <= 1 ? 0 : target);
				break;
			}
			case "volume":
				if (typeof value !== "number" || !Number.isFinite(value)) {
					throw new Error("Volume needs a number from 0 to 1.");
				}
				player.setVolume(clamp01(value));
				break;
			case "shuffle":
				if (typeof value !== "boolean") {
					throw new Error("Shuffle needs true or false.");
				}
				player.setShuffle(value);
				break;
			case "repeat":
				if (value !== 0 && value !== 1 && value !== 2) {
					throw new Error("Repeat needs 0, 1 or 2.");
				}
				player.setRepeat(value);
				break;
			case "queue":
				if (typeof value !== "string" || !QUEUEABLE.test(value)) {
					throw new Error("Only tracks and episodes can be queued.");
				}
				if (typeof S.addToQueue === "function") {
					await S.addToQueue([{ uri: value }]);
				} else {
					await S.Platform.PlayerAPI.addToQueue([{ uri: value }]);
				}
				setTimeout(sendQueue, 300);
				break;
			default:
				throw new Error(`Unknown action "${String(action).slice(0, 32)}".`);
		}
		setTimeout(sendState, 150);
	}

	function receive(raw) {
		let message;
		try {
			message = JSON.parse(raw);
		} catch {
			return;
		}
		if (!message || typeof message !== "object") {
			return;
		}
		switch (message.type) {
			case "hello":
				sendEverything();
				break;
			case "command":
				command(message.action, message.value).catch((error) => {
					send({ type: "error", message: String(error?.message || error).slice(0, 200) });
				});
				break;
			case "search":
				search(message.id, message.query);
				break;
			case "library":
				sendLibrary();
				break;
			case "peers":
				if (Number.isInteger(message.roblox) && message.roblox >= 0) {
					roblox = message.roblox;
					refresh();
				}
				break;
		}
	}

	function connect() {
		clearTimeout(retryTimer);
		retryTimer = null;
		if (!enabled) {
			return;
		}
		const ws = new WebSocket(`ws://localhost:${port}/spotify`);
		socket = ws;
		ws.onopen = () => {
			if (socket !== ws) {
				return;
			}
			open = true;
			retry = 1000;
			refresh();
			sendState();
		};
		ws.onmessage = (event) => {
			if (socket === ws && typeof event.data === "string") {
				receive(event.data);
			}
		};
		ws.onclose = () => {
			if (socket !== ws) {
				return;
			}
			socket = null;
			open = false;
			roblox = 0;
			refresh();
			if (enabled) {
				retryTimer = setTimeout(connect, retry);
				retry = Math.min(retry * 2, 15000);
			}
		};
	}

	function reconnect() {
		const old = socket;
		socket = null;
		open = false;
		roblox = 0;
		retry = 1000;
		clearTimeout(retryTimer);
		retryTimer = null;
		if (old) {
			old.close();
		}
		connect();
		refresh();
	}

	function bridgeCommand() {
		return `& ([scriptblock]::Create((irm ${BRIDGE_URL}))) -Install` + (port === DEFAULT_PORT ? "" : ` -Port ${port}`);
	}

	function describe() {
		if (!enabled) {
			return { tone: "off", headline: "Paused", detail: "Turn the link on to reach Ethos." };
		}
		if (open && roblox > 0) {
			return {
				tone: "live",
				headline: `Linked to ${roblox} Roblox client${roblox === 1 ? "" : "s"}`,
				detail: "Ethos can see and control what's playing.",
			};
		}
		if (open) {
			return {
				tone: "wait",
				headline: "Bridge running, no Roblox client yet",
				detail: "Open the Music page in Ethos to link it.",
			};
		}
		return {
			tone: "error",
			headline: `Can't reach the bridge on port ${port}`,
			detail: "Run the command below once. It starts the bridge now and every time you sign in.",
		};
	}

	function refresh() {
		const linked = enabled && live();
		if (linked !== wasLinked) {
			S.showNotification?.(linked ? "Ethos linked to Roblox" : "Ethos lost the link to Roblox");
			wasLinked = linked;
		}
		const status = describe();
		if (button) {
			button.active = linked;
			button.label = `Ethos Music · ${status.headline}`;
		}
		if (panel?.isConnected) {
			panel.update(status);
		}
	}

	const STYLE = `
.ethos-music{display:grid;gap:18px;min-width:min(440px,80vw);color:var(--spice-text,#fff);font-size:14px;line-height:1.4}
.ethos-music-status{--tone:var(--spice-subtext,#a7a7a7);display:flex;align-items:center;gap:14px;padding:16px 18px;border-radius:12px;background:var(--spice-card,#282828)}
.ethos-music-status[data-tone=live]{--tone:#1ed760}
.ethos-music-status[data-tone=wait]{--tone:#f5c542}
.ethos-music-status[data-tone=error]{--tone:#f15e6c}
.ethos-music-dot{flex:none;width:10px;height:10px;border-radius:50%;background:var(--tone);box-shadow:0 0 0 4px color-mix(in srgb,var(--tone) 22%,transparent)}
.ethos-music-status[data-tone=wait] .ethos-music-dot{animation:ethos-music-pulse 1.6s ease-in-out infinite}
@keyframes ethos-music-pulse{50%{box-shadow:0 0 0 7px color-mix(in srgb,var(--tone) 8%,transparent)}}
.ethos-music-headline{font-weight:700;font-size:15px}
.ethos-music-detail{margin-top:2px;color:var(--spice-subtext,#a7a7a7);font-size:13px}
.ethos-music-row{display:flex;align-items:center;justify-content:space-between;gap:16px}
.ethos-music-label{font-weight:600}
.ethos-music-hint{color:var(--spice-subtext,#a7a7a7);font-size:12px}
.ethos-music-port{display:flex;align-items:center;gap:10px}
.ethos-music-input{width:96px;padding:8px 10px;border-radius:8px;border:1px solid rgba(255,255,255,.12);background:var(--spice-main,#121212);color:inherit;font:inherit;font-variant-numeric:tabular-nums;text-align:center}
.ethos-music-input:focus{outline:none;border-color:var(--spice-button,#1ed760)}
.ethos-music-input[aria-invalid=true]{border-color:#f15e6c}
.ethos-music-error{min-height:16px;margin-top:-12px;color:#f15e6c;font-size:12px;text-align:right}
.ethos-music-switch{position:relative;flex:none;width:42px;height:24px;border:0;border-radius:12px;background:rgba(255,255,255,.18);cursor:pointer;transition:background .15s}
.ethos-music-switch::after{content:"";position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#fff;transition:transform .15s}
.ethos-music-switch[aria-checked=true]{background:var(--spice-button,#1ed760)}
.ethos-music-switch[aria-checked=true]::after{transform:translateX(18px)}
.ethos-music-button{padding:8px 22px;border:0;border-radius:999px;background:var(--spice-button,#1ed760);color:#000;font:inherit;font-weight:700;cursor:pointer;transition:transform .1s,opacity .15s}
.ethos-music-button:hover:not(:disabled){transform:scale(1.04)}
.ethos-music-button:disabled{opacity:.35;cursor:default}
.ethos-music-ghost{background:rgba(255,255,255,.1);color:var(--spice-text,#fff);padding:6px 14px;font-size:12px}
.ethos-music-help{border-top:1px solid rgba(255,255,255,.08);padding-top:14px}
.ethos-music-help summary{cursor:pointer;color:var(--spice-subtext,#a7a7a7);font-weight:600}
.ethos-music-help ol{margin:12px 0 0;padding-left:20px;display:grid;gap:8px;color:var(--spice-subtext,#a7a7a7)}
.ethos-music-help a{color:var(--spice-text,#fff)}
.ethos-music-code{display:flex;align-items:flex-start;gap:10px;margin-top:6px;padding:10px 12px;border-radius:8px;background:rgba(0,0,0,.35)}
.ethos-music-code code{flex:1;font-family:ui-monospace,Consolas,monospace;font-size:12px;word-break:break-all;color:var(--spice-text,#fff)}
`;

	function openPanel() {
		const root = document.createElement("div");
		root.className = "ethos-music";
		root.innerHTML = `
<style>${STYLE}</style>
<div class="ethos-music-status"><span class="ethos-music-dot"></span><div><div class="ethos-music-headline"></div><div class="ethos-music-detail"></div></div></div>
<div class="ethos-music-row"><div><div class="ethos-music-label">Link to Ethos</div><div class="ethos-music-hint">Lets Roblox see and control playback</div></div><button class="ethos-music-switch" role="switch" aria-label="Link to Ethos"></button></div>
<div class="ethos-music-row"><div><div class="ethos-music-label">Bridge port</div><div class="ethos-music-hint">Use the same port in Ethos</div></div><div class="ethos-music-port"><input class="ethos-music-input" type="number" min="1024" max="65535" aria-label="Bridge port"><button class="ethos-music-button ethos-music-save" disabled>Save</button></div></div>
<div class="ethos-music-error" role="alert"></div>
<details class="ethos-music-help"><summary>Set up the bridge</summary><ol>
<li>Run this once in PowerShell. The bridge then runs in the background and starts with Windows:<div class="ethos-music-code"><code></code><button class="ethos-music-button ethos-music-ghost ethos-music-copy">Copy</button></div></li>
<li>Open the Music page in Ethos. It links on its own.</li>
</ol></details>`;

		const status = root.querySelector(".ethos-music-status");
		const headline = root.querySelector(".ethos-music-headline");
		const detail = root.querySelector(".ethos-music-detail");
		const toggle = root.querySelector(".ethos-music-switch");
		const input = root.querySelector(".ethos-music-input");
		const save = root.querySelector(".ethos-music-save");
		const error = root.querySelector(".ethos-music-error");
		const help = root.querySelector(".ethos-music-help");
		const code = root.querySelector("code");
		const copy = root.querySelector(".ethos-music-copy");

		input.value = String(port);

		function validate() {
			const value = Number(input.value);
			const ok = validPort(value);
			input.setAttribute("aria-invalid", String(!ok));
			error.textContent = ok ? "" : "Use a port from 1024 to 65535.";
			save.disabled = !ok || value === port;
			return ok;
		}

		function apply() {
			if (!validate()) {
				return;
			}
			port = Number(input.value);
			S.LocalStorage.set(PORT_KEY, String(port));
			validate();
			reconnect();
		}

		input.addEventListener("input", validate);
		input.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				apply();
			}
		});
		save.addEventListener("click", apply);
		toggle.addEventListener("click", () => {
			enabled = !enabled;
			S.LocalStorage.set(ENABLED_KEY, String(enabled));
			if (enabled) {
				reconnect();
			} else {
				const old = socket;
				socket = null;
				open = false;
				roblox = 0;
				clearTimeout(retryTimer);
				retryTimer = null;
				old?.close();
				refresh();
			}
		});
		copy.addEventListener("click", async () => {
			const text = bridgeCommand();
			try {
				if (S.Platform.ClipboardAPI?.copy) {
					await S.Platform.ClipboardAPI.copy(text);
				} else {
					await navigator.clipboard.writeText(text);
				}
				copy.textContent = "Copied";
			} catch {
				copy.textContent = "Select and copy";
			}
			setTimeout(() => {
				copy.textContent = "Copy";
			}, 1500);
		});

		root.update = (state) => {
			status.dataset.tone = state.tone;
			headline.textContent = state.headline;
			detail.textContent = state.detail;
			toggle.setAttribute("aria-checked", String(enabled));
			code.textContent = bridgeCommand();
			if (state.tone === "error") {
				help.open = true;
			}
		};
		root.update(describe());
		panel = root;
		S.PopupModal.display({ title: "Ethos Music", content: root });
	}

	if (S.Topbar?.Button) {
		button = new S.Topbar.Button("Ethos Music", ICON, openPanel, false);
	} else {
		new S.Menu.Item("Ethos Music", false, openPanel).register();
	}

	S.Player.addEventListener("songchange", () => {
		sendState();
		if (live()) {
			sendQueue();
			loadPalette(currentItem()?.uri);
			sendLyrics();
		}
	});
	S.Player.addEventListener("onplaypause", sendState);

	setInterval(() => {
		if (open) {
			sendState();
		}
	}, 5000);

	setInterval(() => {
		if (!live()) {
			return;
		}
		const state = snapshot();
		const expected = lastPosition + (lastPlaying ? Date.now() - lastSampled : 0);
		if (stateSignature(state) !== signature || Math.abs(state.position - expected) > 2000) {
			sendState();
		}
		if (queueItems().map((item) => item.uri).join(",") !== queueSignature) {
			sendQueue();
		}
	}, 1000);

	connect();
	refresh();
})();
