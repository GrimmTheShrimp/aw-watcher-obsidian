/*
 * Drives the built plugin headless against a simulated aw-server to check that
 * the status bar tracks backend reachability and that the watcher recovers by
 * itself once the backend comes back.
 *
 * Run with `npm test`. No test framework or extra dependencies - the Obsidian
 * runtime is stubbed by intercepting require("obsidian").
 */
const assert = require("assert");
const Module = require("module");
const path = require("path");

// --- backend simulation -----------------------------------------------------

let up = true;             // is aw-server reachable?
let buckets = 0;           // how many times a bucket has been created
let failure = "ECONNREFUSED";  // what a failed request reports
let gate = null;           // when set, requests park on it before settling
let logs = 0;              // how many failures the plugin logged

const log = console.log;
console.log = (...a) => { logs++; log(...a); };

// --- obsidian runtime stub --------------------------------------------------

const bar = {
	text: null, attrs: {},
	setText(t) { this.text = t; },
	setAttr(k, v) { this.attrs[k] = v; },
	remove() {},
};

class FileSystemAdapter { getBasePath() { return "/vault"; } }

const obsidian = {
	apiVersion: "1.12.7",
	FileSystemAdapter,
	Setting: class { setName() { return this; } setDesc() { return this; } addToggle() { return this; } },
	PluginSettingTab: class { constructor(app, plugin) { this.app = app; this.plugin = plugin; } },
	Plugin: class {
		constructor(app) { this.app = app; }
		addStatusBarItem() { return bar; }
		registerEvent() {}
		registerInterval() {}
		addSettingTab() {}
		async loadData() { return null; }
		async saveData() {}
	},
	async request(r) {
		// Decide the outcome on entry, then optionally park on `gate`, so a request
		// can be held in flight while later ones run to completion.
		const failed = !up;
		if (gate) await gate;
		if (failed) throw new Error(failure);
		if (/\/buckets\/[^/]+$/.test(r.url)) buckets++;
		return "";
	},
};

const load = Module._load;
Module._load = (req, ...rest) => (req === "obsidian" ? obsidian : load(req, ...rest));

// --- obsidian app stub ------------------------------------------------------

let tick = null;
global.window = { setInterval: (fn) => { tick = fn; return 1; } };

// The heartbeat callback is fire-and-forget, so drain the microtask queue after
// firing it. setImmediate runs only once microtasks are exhausted.
const fire = async () => { tick(); await new Promise((r) => setImmediate(r)); };

const file = { path: "note.md", vault: { getName: () => "Main", adapter: new FileSystemAdapter() } };

// Capture the vault handlers as they are registered so the tests can fire them
// the way Obsidian does. Calling the send methods directly would bypass the
// registration itself, which is where the `this`-binding bug lived.
const handlers = {};
const app = {
	vault: { on(event, fn) { handlers[event] = fn; return { event, fn }; } },
	workspace: { onLayoutReady: (f) => f(), getActiveFile: () => file },
};
// Awaits the handler's own promise: registering an unbound method reference
// leaves `this` undefined and rejects, which must surface here rather than as a
// stray unhandled rejection.
const emit = async (event, ...args) => {
	await handlers[event](...args);
	await new Promise((r) => setImmediate(r));
};

const ActivityWatchPlugin = require(path.join("..", "main.js")).default;

// --- the checks -------------------------------------------------------------

(async () => {
	// aw-server is down when Obsidian launches. Loading must not throw, and the
	// status bar must not claim to be active.
	up = false;
	const plugin = new ActivityWatchPlugin(app);
	await plugin.onload();
	assert.strictEqual(bar.text, "ActivityWatch unreachable", `got "${bar.text}"`);
	assert.match(bar.attrs["aria-label"], /no activity is being recorded/);
	assert.ok(tick, "heartbeat interval was never registered");

	// aw-server comes up. The next heartbeat must recover on its own.
	up = true;
	await fire();
	assert.strictEqual(bar.text, "ActivityWatch active", `got "${bar.text}"`);
	assert.strictEqual(buckets, 1, "bucket should exist exactly once by now");

	// aw-server dies mid-session. Heartbeats used to reject unhandled here while
	// the status bar went on reading "active".
	up = false;
	await fire();
	assert.strictEqual(bar.text, "ActivityWatch unreachable", `got "${bar.text}"`);

	// aw-server returns. The bucket is re-created, since aw-server may have come
	// back without it, and reporting resumes.
	up = true;
	await fire();
	assert.strictEqual(bar.text, "ActivityWatch active", `got "${bar.text}"`);
	assert.strictEqual(buckets, 2, "bucket should have been re-created after the outage");

	// A changed failure cause must refresh the tooltip. The status text stays put,
	// so a guard that deduped on it alone would leave the first error showing for
	// the whole outage.
	up = false;
	failure = "ECONNREFUSED";
	await fire();
	failure = "500 Internal Server Error";
	await fire();
	assert.match(bar.attrs["aria-label"], /500 Internal Server Error/, `got "${bar.attrs["aria-label"]}"`);

	// A sustained outage must not log once per heartbeat - aw-server simply not
	// running would otherwise bury the console.
	const before = logs;
	for (let i = 0; i < 5; i++) await fire();
	assert.strictEqual(logs, before, `sustained outage logged ${logs - before} extra times`);

	// Vault events must stay contained too, and must go through the registration
	// path: 'delete' was previously registered as an unbound method reference, so
	// firing it threw a TypeError on `this` (issue #11).
	up = true;
	await fire();
	assert.strictEqual(bar.text, "ActivityWatch active");
	for (const event of ["delete", "create", "rename"]) {
		assert.ok(handlers[event], `no handler registered for '${event}'`);
	}
	await emit("delete", file);
	await emit("create", file);
	await emit("rename", file, "old.md");
	assert.strictEqual(bar.text, "ActivityWatch active", "vault events should not disturb a healthy status");

	up = false;
	await emit("delete", file);
	assert.strictEqual(bar.text, "ActivityWatch unreachable", "a vault event must surface a dead backend");

	// Re-running init() (what the devServer toggle does) must clear the cached
	// state so the new endpoint is established from scratch rather than inheriting
	// the old one's status. Enter this healthy on purpose: from a failed state the
	// bucket would be re-created anyway and the reset would prove nothing.
	up = true;
	await fire();
	assert.strictEqual(bar.text, "ActivityWatch active");
	const bucketsBeforeInit = buckets;
	await plugin.init();
	assert.strictEqual(bar.text, "ActivityWatch active", `got "${bar.text}"`);
	assert.strictEqual(buckets, bucketsBeforeInit + 1, "init() should re-establish the bucket");

	// A slow failure that started earlier must not overwrite a newer success. The
	// heartbeat does not wait for the previous one, so without a sequence guard
	// whichever request settles last wins, regardless of which was most recent.
	up = true;
	await fire();
	assert.strictEqual(bar.text, "ActivityWatch active");
	let release;
	gate = new Promise((r) => { release = r; });
	up = false;
	tick();  // heartbeat A: destined to fail, now parked in flight
	await new Promise((r) => setImmediate(r));
	gate = null;
	up = true;
	await fire();  // heartbeat B: starts later, succeeds
	assert.strictEqual(bar.text, "ActivityWatch active");
	release();
	await new Promise((r) => setImmediate(r));
	assert.strictEqual(bar.text, "ActivityWatch active", "a superseded failure must not overwrite a newer success");

	console.log("all assertions passed");
})().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });
