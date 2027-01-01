import {
	apiVersion,
	App,
	FileSystemAdapter,
	Notice,
	Plugin,
	PluginSettingTab,
	requestUrl,
	Setting,
	TAbstractFile
} from 'obsidian';
import * as os from "os";

type Nullable<T> = T | null;

interface ActivityWatcherSettings {
	devServer: boolean;
	/** Only send heartbeats while an Obsidian window has focus. */
	onlyWhenFocused: boolean;
	/** One vault-relative folder per line. Files inside are never reported to ActivityWatch. */
	excludedFolders: string;
}

const DEFAULT_SETTINGS: ActivityWatcherSettings = {
	devServer: false,
	onlyWhenFocused: true,
	excludedFolders: ""
}

export default class ActivityWatchPlugin extends Plugin {
	settings: ActivityWatcherSettings;
	hostname: string = os.hostname()
	endpoint_url: string
	watcher_name = "aw-watcher-obsidian"
	bucket_id: string
	sleeptime = 5  // loop cycle time in seconds
	statusBarItemEl: HTMLElement
	private connected = false
	private warnedOffline = false

	async init() {
		this.statusBarItemEl.setText('ActivityWatch initializing...');
		const port = this.settings.devServer ? 5666 : 5600
		this.bucket_id = `${this.watcher_name}_${this.hostname}`
		this.endpoint_url = `http://127.0.0.1:${port}/api/0/`
		this.connected = false
		await this.ensureBucket()
	}

	/** Creates the bucket; never throws, so the plugin still loads when ActivityWatch is not running yet. */
	async ensureBucket(): Promise<boolean> {
		try {
			await this.createBucket(this.bucket_id, "app.editor.activity")
			this.connected = true
			this.warnedOffline = false
			this.statusBarItemEl.setText('ActivityWatch active');
		} catch (e) {
			this.connected = false
			this.statusBarItemEl.setText('ActivityWatch offline');
			if (!this.warnedOffline) {
				this.warnedOffline = true
				console.warn("aw-watcher-obsidian: cannot reach ActivityWatch, will keep retrying", e)
			}
		}
		return this.connected
	}

	async post(endpoint: string, data: object) {
		await requestUrl({
			url: this.endpoint_url + endpoint,
			method: "POST",
			contentType: "application/json",
			body: JSON.stringify(data),
			throw: true
		})
	}

	async createBucket(id: string, event_type: string) {
		const data = {
			"client": this.watcher_name,
			"hostname": this.hostname,
			"type": event_type,
		}
		// 304 (bucket already exists) is not an error for requestUrl
		await this.post(`buckets/${id}`, data)
	}

	async sendData(id: string, heartbeat_data: object, pulsetime: number) {
		if (!this.connected && !(await this.ensureBucket())) return
		const endpoint = `buckets/${id}/heartbeat?pulsetime=${pulsetime}`
		try {
			await this.post(endpoint, {"timestamp": new Date().toISOString(), "duration": 0, "data": heartbeat_data})
		} catch (e) {
			this.connected = false  // re-create the bucket on the next attempt (e.g. after an AW restart)
			this.statusBarItemEl.setText('ActivityWatch offline');
		}
	}

	isExcluded(path: string): boolean {
		return this.settings.excludedFolders
			.split("\n")
			.map(f => f.trim().replace(/^\/+|\/+$/g, ""))
			.filter(f => f.length > 0)
			.some(f => path === f || path.startsWith(f + "/"))
	}

	async sendAbstractFileEvent(file: Nullable<TAbstractFile>, extraData: Nullable<object>, pulseTime: number) {
		if (!file || this.isExcluded(file.path)) return
		await this.sendData(this.bucket_id, {
			"file": "/" + file.path,
			"project": this.app.vault.getName(),
			"language": "Markdown", // todo: map file extension to language
			"projectPath": this.app.vault.adapter instanceof FileSystemAdapter ? this.app.vault.adapter.getBasePath() : "unknown vault path",
			"editor": "Obsidian",
			"editorVersion": apiVersion,
			...(extraData ? extraData : {})
		}, pulseTime)  // Sent exactly like a heartbeat: 0 duration splits the timeline at that point, which is valid per the ActivityWatch developers.
	}

	async sendFileHeartbeatEvent(file: Nullable<TAbstractFile>) {
		await this.sendAbstractFileEvent(file, {
			"eventType": "obsidian.activeFileHeartbeatEvent"
		}, this.sleeptime + 1)
	}

	async sendFileRenameEvent(file: Nullable<TAbstractFile>, oldPath: string) {
		if (this.isExcluded(oldPath)) return
		await this.sendAbstractFileEvent(file, {
			"eventType": "obsidian.renameFileEvent",
			"oldPath": oldPath
		}, 0);
	}

	async sendFileDeleteEvent(file: Nullable<TAbstractFile>) {
		await this.sendAbstractFileEvent(file, {
			"eventType": "obsidian.deleteFileEvent",
		}, 0);
	}

	async sendFileCreateEvent(file: Nullable<TAbstractFile>) {
		await this.sendAbstractFileEvent(file, {
			"eventType": "obsidian.createFileEvent",
		}, 0);
	}

	async onload() {
		this.statusBarItemEl = this.addStatusBarItem();
		await this.loadSettings();
		await this.init()

		this.registerEvent(this.app.vault.on('rename', (file, oldPath) =>
			this.sendFileRenameEvent(file, oldPath)
		))

		// arrow function: the original passed an unbound method, so `this` was undefined on every delete
		this.registerEvent(this.app.vault.on('delete', f => this.sendFileDeleteEvent(f)))

		// 'create' fires for every existing file while the vault loads, so wait for the layout
		this.app.workspace.onLayoutReady(() => {
				this.registerEvent(this.app.vault.on('create', f => this.sendFileCreateEvent(f)))
			}
		)

		this.addSettingTab(new ObsidianWatcherSettingTab(this.app, this));

		this.addCommand({
			id: "reconnect",
			name: "Reconnect to ActivityWatch",
			callback: async () => {
				await this.init()
				new Notice(this.connected ? "ActivityWatch connected" : "ActivityWatch not reachable")
			}
		})

		if (this.sleeptime > 0) {
			this.registerInterval(window.setInterval(() => {
				// activeDocument follows pop-out windows; skip when Obsidian is in the background
				if (this.settings.onlyWhenFocused && !activeDocument.hasFocus()) return
				void this.sendFileHeartbeatEvent(this.app.workspace.getActiveFile())
			}, this.sleeptime * 1000));
		}
	}

	onunload() {
		this.statusBarItemEl.remove()
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}

class ObsidianWatcherSettingTab extends PluginSettingTab {
	plugin: ActivityWatchPlugin;

	constructor(app: App, plugin: ActivityWatchPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const {containerEl} = this;

		containerEl.empty();

		new Setting(containerEl)
			.setName('Only track while Obsidian is focused')
			.setDesc('Stops heartbeats while another app is in front. Recommended, otherwise a note open in the background keeps accruing time.')
			.addToggle(t => t.setValue(this.plugin.settings.onlyWhenFocused)
				.onChange(async (value) => {
					this.plugin.settings.onlyWhenFocused = value;
					await this.plugin.saveSettings();
				}))

		new Setting(containerEl)
			.setName('Excluded folders')
			.setDesc('One vault-relative folder per line. Notes inside are never reported (no paths, no time). Example: Daily')
			.addTextArea(t => t.setValue(this.plugin.settings.excludedFolders)
				.onChange(async (value) => {
					this.plugin.settings.excludedFolders = value;
					await this.plugin.saveSettings();
				}))

		new Setting(containerEl)
			.setName('ActivityWatch development server')
			.setDesc('Use the development server (port 5666) instead of production (5600). Default off.')
			.addToggle(t => t.setValue(this.plugin.settings.devServer)
				.onChange(async (value) => {
					this.plugin.settings.devServer = value;
					await this.plugin.saveSettings();
					await this.plugin.init()
				}))
	}
}
