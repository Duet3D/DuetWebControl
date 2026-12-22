// Firmware-install / DWC self-update pipeline. Caller hands in the raw files the user picked
// or dropped; planFiles() classifies them (firmware bundle vs plain firmware/IAP/bootloader/
// WiFi/display binaries vs web assets vs SBC .deb packages), rewrites each file's destination
// path, and reports which boards/modules need an M997 update afterwards. confirmAndRun() drives
// the M997 sequencing and waits for the firmware to leave the updating state, then optionally
// reloads DWC when its own web bundle was just replaced

import { DisconnectedError } from "@duet3d/connectors";
import { type Board, MachineStatus, MainBoard, NetworkInterfaceType } from "@duet3d/objectmodel";
import type JSZip from "jszip";
import type { JSZipObject } from "jszip";

import i18n from "@/i18n";
import { useMachineStore } from "@/stores/machine";
import { type FileTransferNotification, FileTransferType, useUiStore } from "@/stores/ui";
import { ZipExtractionError } from "@/utils/errors";
import Path from "@/utils/path";

// Static list of extensions that always belong under /www on the board. Files matching one of
// these get routed to the web-asset directory regardless of which subfolder of the upload they
// came from
const webExtensions: Array<string> = [
	".htm", ".html", ".ico", ".xml", ".css", ".map", ".js", ".ttf", ".eot", ".svg",
	".woff", ".woff2", ".jpeg", ".jpg", ".png"
];

// M997 S4 pushes this file over the PanelDue serial port. DuetScreen is a separate product that
// updates itself from its own SD card or a USB stick, so its image must never be routed here
const panelDueFirmwareFile = "PanelDueFirmware.bin";

// Bundles of system packages that DuetPluginService unpacks and installs itself. Anything between
// the base name and the extension is tolerated, so both dsf-update-full.zip and a browser's
// dsf-update (1).zip are recognised without an ordinary firmware ZIP being mistaken for one
const systemPackageBundle = /^dsf-update(.*)\.zip$/i;

// Directories the DWC bundle fills and the root-level files it ships, i.e. everything the cleanup
// after a bundle upload is allowed to touch. img, manifest.json, robots.txt and precache-manifest
// are no longer shipped and only exist where DWC 3.6 was installed before
const webAssetDirectories = ["css", "fonts", "img", "js"];
const webAssetRootFile = /^(index\.html|favicon\.ico|manifest\.json|robots\.txt|service-worker\.js|workbox-.+\.js|precache-manifest\..+\.js)(\.map)?(\.gz)?$/i;

export interface FirmwareUpdatePlan {
	/**
	 * Files prepared for upload with their final destination paths already applied
	 */
	files: Array<{ filename: string; content: Blob | File }>;

	/**
	 * Whether index.html(.gz) was part of the payload, i.e. DWC itself is being updated
	 */
	webInterfaceTouched: boolean;

	/**
	 * Whether a config file that warrants the post-upload reset prompt was replaced: config.g always
	 * counts, board.txt only on non-Duet mainboards (genuine Duet boards do not use board.txt)
	 */
	configReplaced: boolean;

	/**
	 * Which CAN addresses are getting new firmware (0 = main board)
	 */
	firmwareBoards: Array<number>;

	/**
	 * Whether the WiFi server module needs a refresh
	 */
	wifiServer: boolean;

	/**
	 * Whether PanelDue firmware was uploaded
	 */
	display: boolean;

	/**
	 * Path of the single firmware file to install from where it is stored or null to let the firmware pick each
	 * module's file by its default name. Expansion boards always use the default name, see planInstall
	 */
	installFile: string | null;
}

/**
 * Board or module a firmware binary is meant for, see {@link useFirmwareInstall}
 */
type UpdateTarget =
	{ kind: "firmware"; name: string; canAddresses: Array<number> } |
	{ kind: "wifiServer"; name: string } |
	{ kind: "display"; name: string };

interface ClassifyContext {
	directories: {
		firmware: string;
		system: string;
		web: string;
	};
	hasSbc: boolean;
	hasWifi: boolean;
	boards: ReadonlyArray<Board | null>;
	mainboard: MainBoard | null;
	mainboardIsGenuineDuet: boolean;
}

export function useFirmwareInstall() {
	const machineStore = useMachineStore();
	const uiStore = useUiStore();

	// Build a one-shot snapshot of the bits of the object model the classifier reads. Doing it
	// once keeps the per-file loop free of repeated `machineStore.model.*` lookups
	function buildContext(): ClassifyContext {
		const model = machineStore.model;
		// The main board reports a name like "Duet 3 MB6HC"; LPC/STM32 ports configured via board.txt
		// report a non-Duet name, which is how we tell a genuine board from a fork
		const mainboard = (model.boards[0] instanceof MainBoard) ? model.boards[0] : null;
		return {
			directories: {
				firmware: model.directories.firmware,
				system: model.directories.system,
				web: model.directories.web,
			},
			hasSbc: model.sbc !== null,
			hasWifi: model.network.interfaces.some((iface) => iface !== null && iface.type === NetworkInterfaceType.wifi),
			boards: model.boards as ReadonlyArray<Board | null>,
			mainboard,
			mainboardIsGenuineDuet: mainboard !== null && mainboard.name.includes("Duet"),
		};
	}

	// A suffix between the base name and the extension is tolerated: a download keeps its version
	// (Duet2CombinedFirmware-3.7.0.bin) and a browser de-duplicates it into Duet2CombinedFirmware (1).bin,
	// yet both have to resolve to the canonical name the firmware looks for. It must not start with a letter,
	// digit or underscore because those name a different module, e.g. WiFiModule_esp32c5.bin next to WiFiModule_esp32.bin.
	function matchesBoardBinary(boardValue: string, fileName: string): boolean {
		const binRegEx = new RegExp("^" + boardValue.replace(/\.bin$/, "(\\W.*)?\\.bin") + "$", "i");
		const uf2RegEx = new RegExp("^" + boardValue.replace(/\.uf2$/, "(\\W.*)?\\.uf2") + "$", "i");
		const baseName = Path.extractFileName(fileName);
		return binRegEx.test(baseName) || uf2RegEx.test(baseName);
	}

	// Match a firmware binary against every board, not just the first hit: identical boards (e.g.
	// two tool boards of the same type) share one firmwareFileName but sit at distinct CAN
	// addresses, and each one needs its own M997
	function findFirmwareName(ctx: ClassifyContext, fileName: string): { name: string; canAddresses: Array<number> } | null {
		let name: string | null = null;
		const canAddresses: Array<number> = [];
		for (const board of ctx.boards) {
			if (board && board.firmwareFileName && matchesBoardBinary(board.firmwareFileName, fileName)) {
				name = board.firmwareFileName;
				canAddresses.push(board.canAddress ?? 0);
			}
		}
		return name === null ? null : { name, canAddresses };
	}

	function findBoardBinary(ctx: ClassifyContext, key: "iapFileNameSBC" | "iapFileNameSD",
		fileName: string): string | null
	{
		const value = ctx.mainboard ? ctx.mainboard[key] : null;
		return (typeof value === "string" && value.length > 0 && matchesBoardBinary(value, fileName)) ? value : null;
	}

	// Shared by uploads and the Install action of the file list, so both always agree on what a binary updates
	function findUpdateTarget(ctx: ClassifyContext, fileName: string): UpdateTarget | null {
		const firmware = findFirmwareName(ctx, fileName);
		if (firmware) {
			return { kind: "firmware", ...firmware };
		}

		if (!ctx.hasSbc && ctx.hasWifi) {
			const wifiServer = ctx.mainboard ? ctx.mainboard.wifiFirmwareFileName : null;
			if (wifiServer !== null && wifiServer.length > 0 && matchesBoardBinary(wifiServer, fileName)) {
				return { kind: "wifiServer", name: wifiServer };
			}
		}

		if (/\.bin$/i.test(fileName) && matchesBoardBinary(panelDueFirmwareFile, fileName)) {
			return { kind: "display", name: panelDueFirmwareFile };
		}
		return null;
	}

	function applyUpdateTarget(plan: FirmwareUpdatePlan, target: UpdateTarget): void {
		switch (target.kind) {
			case "firmware":
				for (const canAddress of target.canAddresses) {
					if (!plan.firmwareBoards.includes(canAddress)) {
						plan.firmwareBoards.push(canAddress);
					}
				}
				break;
			case "wifiServer":
				plan.wifiServer = true;
				break;
			case "display":
				plan.display = true;
				break;
		}
	}

	function isWebFile(fileName: string): boolean {
		const lower = fileName.toLowerCase();
		if (webExtensions.some((ext) => lower.endsWith(ext))) {
			return true;
		}
		if (lower === "manifest.json" || lower === "manifest.json.gz" || lower === "robots.txt") {
			return true;
		}
		// .css.gz / .js.gz / ... - strip the trailing .gz and re-check
		const matches = /(\.[^.]+)\.gz$/i.exec(lower);
		return matches !== null && webExtensions.includes(matches[1]);
	}

	// Walk a single zip and return the contained files, skipping directory entries. Plugin
	// bundles (anything containing plugin.json) bail out via a thrown sentinel so the caller can
	// hand them to the plugin pipeline instead
	async function expandZip(file: File): Promise<Array<File>> {
		const { default: JSZipLib } = await import("jszip");
		let archive: JSZip;
		try {
			archive = await JSZipLib.loadAsync(file, { checkCRC32: true });
		} catch (e) {
			throw new ZipExtractionError(file.name, e);
		}

		let isPlugin = false;
		archive.forEach((relativePath: string) => {
			if (relativePath === "plugin.json") {
				isPlugin = true;
			}
		});
		if (isPlugin) {
			throw new PluginBundleDetectedError(file, archive);
		}

		const entries: Array<File> = [];
		const promises: Array<Promise<void>> = [];
		archive.forEach((relativePath: string, entry: JSZipObject) => {
			if (entry.dir) {
				return;
			}
			promises.push((async () => {
				const blob = await entry.async("blob");
				entries.push(new File([blob], relativePath));
			})());
		});
		try {
			await Promise.all(promises);
		} catch (e) {
			throw new ZipExtractionError(file.name, e);
		}
		return entries;
	}

	// Resolve a single file to its destination path and side-effects. Returns null when the file
	// was consumed by another pipeline (e.g. dispatched directly to installSystemPackage); in
	// that case the caller should not include it in the upload list
	async function classify(file: File, ctx: ClassifyContext, plan: FirmwareUpdatePlan): Promise<string | null> {
		const name = file.name;

		// SBC .deb files are handed straight to installSystemPackage - they never sit on the SD
		// card. Same for a system package bundle, which the caller already extracted; we'd reach
		// this branch via that nested expansion
		if (ctx.hasSbc && /\.deb$/i.test(name)) {
			await machineStore.installSystemPackage(name, file);
			return null;
		}

		// Volume-prefixed paths drop straight onto the volume
		if (Path.isSdPath("/" + name)) {
			return Path.combine("0:/", name);
		}

		if (isWebFile(name)) {
			plan.webInterfaceTouched = plan.webInterfaceTouched || /index\.html(\.gz)?/i.test(name);
			return Path.combine(ctx.directories.web, name);
		}

		const target = findUpdateTarget(ctx, name);
		if (target) {
			applyUpdateTarget(plan, target);
			return Path.combine(ctx.directories.firmware, target.name);
		}

		if (ctx.hasSbc) {
			const iapSbc = findBoardBinary(ctx, "iapFileNameSBC", name);
			if (iapSbc) {
				return Path.combine(ctx.directories.firmware, iapSbc);
			}
		}

		const iapSd = findBoardBinary(ctx, "iapFileNameSD", name);
		if (iapSd) {
			return Path.combine(ctx.directories.firmware, iapSd);
		}

		if (/\.bin$/i.test(name) || /\.uf2$/i.test(name)) {
			return Path.combine(ctx.directories.firmware, name);
		}

		// Fallback - everything else goes into the system directory of the active context
		// (config files, JSON descriptors, etc.)
		return Path.combine(ctx.directories.system, name);
	}

	/**
	 * Plan an install for a set of user-picked files. Zip archives are expanded transparently; a
	 * thrown {@link PluginBundleDetectedError} signals that the input was a plugin and the caller
	 * should route it through the plugin install pipeline instead.
	 */
	async function planFiles(files: Array<File>): Promise<FirmwareUpdatePlan> {
		const ctx = buildContext();
		const plan: FirmwareUpdatePlan = {
			files: [],
			webInterfaceTouched: false,
			configReplaced: false,
			firmwareBoards: [],
			wifiServer: false,
			display: false,
			installFile: null
		};

		const expanded: Array<File> = [];

		for (const file of files) {
			if (/\.zip$/i.test(file.name)) {
				if (ctx.hasSbc && systemPackageBundle.test(file.name)) {
					await machineStore.installSystemPackage(file.name, file);
					continue;
				}
				const inner = await expandZip(file);
				expanded.push(...inner);
			} else {
				expanded.push(file);
			}
		}

		for (const file of expanded) {
			const destination = await classify(file, ctx, plan);
			if (destination === null) {
				continue;
			}
			plan.files.push({ filename: destination, content: file });

			// config.g always warrants the reset prompt; board.txt only on a non-Duet mainboard, since
			// genuine Duet boards never read board.txt
			if (Path.isConfigFile(destination, ctx.directories.system) || (destination === Path.boardFile && !ctx.mainboardIsGenuineDuet)) {
				plan.configReplaced = true;
			}
		}

		return plan;
	}

	/**
	 * Plan the installation of a firmware binary that is already stored on the machine
	 * @param directory Directory holding the file
	 * @param fileName Name of the file
	 * @returns Update plan or null if no board or module takes the file
	 */
	function planInstall(directory: string, fileName: string): FirmwareUpdatePlan | null {
		const ctx = buildContext();
		const target = findUpdateTarget(ctx, fileName);
		if (target === null) {
			return null;
		}

		// Expansion boards fetch their firmware by its default name from the firmware directory, M997 B ignores P
		if (target.kind === "firmware" && (!Path.equals(directory, ctx.directories.firmware) || fileName.toLowerCase() !== target.name.toLowerCase())) {
			target.canAddresses = target.canAddresses.filter((canAddress) => canAddress === 0);
			if (target.canAddresses.length === 0) {
				return null;
			}
		}

		const plan: FirmwareUpdatePlan = {
			files: [],
			webInterfaceTouched: false,
			configReplaced: false,
			firmwareBoards: [],
			wifiServer: false,
			display: false,
			installFile: Path.combine(directory, fileName)
		};
		applyUpdateTarget(plan, target);
		return plan;
	}

	function hasPendingUpdates(plan: FirmwareUpdatePlan): boolean {
		return plan.firmwareBoards.length > 0 || plan.wifiServer || plan.display;
	}

	/**
	 * Delete the web assets of the previous DWC bundle after a new one has been uploaded. The plan
	 * lists what this bundle ships and the object model lists what every installed plugin owns -
	 * plugin bundles extract their chunks into js/ and css/ next to DWC's own ones - so whatever
	 * remains below the directories DWC fills is obsolete. Everything else in the web directory
	 * belongs to DSF, another UI or the user and is never considered. Only call this when the
	 * payload replaced the whole interface, see {@link FirmwareUpdatePlan.webInterfaceTouched}
	 */
	async function cleanupWebAssets(plan: FirmwareUpdatePlan): Promise<void> {
		const webDirectory = machineStore.model.directories.web;
		const keep = new Set<string>(plan.files.map((file) => file.filename.toLowerCase()));
		for (const plugin of machineStore.model.plugins.values()) {
			if (plugin !== null) {
				for (const dwcFile of plugin.dwcFiles) {
					keep.add(Path.combine(webDirectory, dwcFile).toLowerCase());
				}
			}
		}

		const obsoleteFiles: Array<string> = [], obsoleteDirectories: Array<string> = [];

		// Reports whether anything below `directory` is still in use so that a directory which lost
		// its last file can go as well - DWC 3.6's img/icons is the case that matters. Recursion
		// order fills obsoleteDirectories deepest-first, which is the order they must be deleted in
		async function scan(directory: string, atRoot: boolean): Promise<boolean> {
			let inUse = false;
			for (const item of await machineStore.getFileList(directory)) {
				const path = Path.combine(directory, item.name);
				if (item.isDirectory) {
					if (atRoot && !webAssetDirectories.includes(item.name.toLowerCase())) {
						inUse = true;
					} else if (await scan(path, false)) {
						inUse = true;
					} else {
						obsoleteDirectories.push(path);
					}
				} else if (keep.has(path.toLowerCase()) || (atRoot && !webAssetRootFile.test(item.name))) {
					inUse = true;
				} else {
					obsoleteFiles.push(path);
				}
			}
			return inUse;
		}

		machineStore.changingMultipleFiles = true;
		let notification: FileTransferNotification | null = null;
		try {
			await scan(webDirectory, true);

			// Hundreds of files pile up over the versions, and each one is a separate request, so
			// the removal needs to be visible and interruptible. Cancelling is safe at any point -
			// what is left behind is what the next bundle upload cleans up
			const obsolete = obsoleteFiles.concat(obsoleteDirectories);
			if (obsolete.length === 0) {
				return;
			}

			let cancelled = false;
			notification = uiStore.makeFileTransferNotification(FileTransferType.cleanup, webDirectory, { cancel() { cancelled = true; } });

			for (let i = 0; i < obsolete.length && !cancelled; i++) {
				notification.filename = Path.extractFileName(obsolete[i]);
				notification.progress = (i / obsolete.length) * 100;
				try {
					await machineStore.delete(obsolete[i]);
				} catch (e) {
					console.warn(`Failed to delete obsolete web asset ${obsolete[i]}`, e);
				}
			}
		} catch (e) {
			// A leftover file costs disk space, a failed update costs the machine - never propagate
			console.warn("Failed to clean up obsolete web assets", e);
		} finally {
			notification?.close();
			machineStore.changingMultipleFiles = false;
		}
	}

	/**
	 * Issue the M997 sequence for the planned modules, then wait for the machine to leave the
	 * "updating" state. Errors other than DisconnectedError surface as console warnings +
	 * notifications - a lost connection is normal mid-update.
	 */
	async function runUpdate(plan: FirmwareUpdatePlan): Promise<void> {
		machineStore.boardsBeingUpdated = [...plan.firmwareBoards];

		// A main-board or WiFi-server reflash drops the HTTP connection mid-update, so DWC can only
		// reload once the board serves the new bundle again. Arm a reload that the machine store fires
		// on reconnect, and set it before the first M997 - a fast reboot could otherwise reconnect
		// before the flag is in place and miss it. Only reload for the host we are rendering for
		const reloadDwc = plan.webInterfaceTouched && machineStore.connector?.hostname === location.host;
		const connectionDrops = plan.firmwareBoards.includes(0) || plan.wifiServer;
		if (reloadDwc && connectionDrops) {
			machineStore.reloadAfterReconnect = true;
		}

		async function sendUpdateCode(board: number, code: string): Promise<void> {
			machineStore.boardBeingUpdated = board;
			try {
				await machineStore.sendCode(code);
				await waitForUpdate();
			} catch (e) {
				if (!(e instanceof DisconnectedError)) {
					console.warn(e);
					uiStore.notifyError(e, i18n.global.t("generic.error"));
				}
			}
		}

		// Expansion boards first, one M997 per CAN address
		for (const canAddress of plan.firmwareBoards) {
			if (canAddress > 0) {
				await sendUpdateCode(canAddress, `M997 B${canAddress}`);
			}
		}

		// The PanelDue next and on its own, because DSF versions before 3.7.2 perform an M997 that includes the main board
		// themselves and drop the other modules. A plan with a file to install has only one module, so P is never shared
		const fileParameter = plan.installFile ? ` P"${Path.escapeFilename(plan.installFile)}"` : "";
		if (plan.display) {
			await sendUpdateCode(0, `M997 S4${fileParameter}`);
		}

		// Main board and WiFi module combined into a single M997 Sa:b. Modules 2 (WiFi SPIFFS) and 3 (WiFi
		// bootloader) are intentionally not exposed here
		const modules: Array<number> = [];
		if (plan.firmwareBoards.includes(0)) {
			modules.push(0);
		}
		if (plan.wifiServer) {
			modules.push(1);
		}
		if (modules.length > 0) {
			await sendUpdateCode(0, `M997 S${modules.join(":")}${fileParameter}`);
		}

		machineStore.boardBeingUpdated = -1;
		machineStore.boardsBeingUpdated = [];

		// Expansion-/display-only reflashes keep the HTTP connection up, so no reconnect will fire the
		// armed reload - refresh straight away to pick up the new bundle
		if (reloadDwc && !connectionDrops) {
			location.reload();
		}
	}

	// Poll every 2 s until the firmware reports a non-updating status. Sleeps first so we give
	// the board a moment to even enter the updating state - polling immediately would otherwise
	// observe the pre-M997 status and exit early. The loop also exits when the connection drops,
	// which is the expected path for a main-board reflash
	async function waitForUpdate(): Promise<void> {
		do {
			await new Promise((resolve) => setTimeout(resolve, 2000));
			if (!machineStore.isConnected) {
				return;
			}
		} while (machineStore.model.state.status === MachineStatus.updating);
	}

	return {
		planFiles,
		planInstall,
		hasPendingUpdates,
		cleanupWebAssets,
		runUpdate
	};
}

/**
 * Thrown by planFiles() when the input is a plugin zip (contains plugin.json). The caller should
 * call machineStore.installPlugin() with the captured fields instead of routing the file through
 * the firmware install pipeline.
 */
export class PluginBundleDetectedError extends Error {
	public readonly file: File;
	public readonly archive: JSZip;

	constructor(file: File, archive: JSZip) {
		super(`File ${file.name} is a plugin bundle`);
		this.name = "PluginBundleDetectedError";
		this.file = file;
		this.archive = archive;
	}
}
