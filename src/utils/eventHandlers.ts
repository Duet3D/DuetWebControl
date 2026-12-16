import { InvalidPasswordError, OperationCancelledError } from "@duet3d/connectors";
import i18n from "@/i18n";
import { useMachineStore } from "@/stores/machine";
import { LogLevel, useUiStore } from "@/stores/ui";

import { displayTime } from "./display";
import { getErrorMessage } from "./errors";
import Events from "./events";
import { canListDevices } from "./nativeApp";
import Path from "./path";

// Vite raises this when a lazily loaded chunk cannot be fetched - flaky Wi-Fi, or a board that
// dropped the request while it was busy. Not preventDefault()ed, so the failed import still
// rejects and whoever awaited it can react as well
window.addEventListener("vite:preloadError", (event) => {
	useUiStore().log(LogLevel.error, i18n.global.t("event.chunkLoadError"), getErrorMessage(event.payload, true));
})

// Id of the connect error notification currently on screen, if any. Connect attempts retry on
// a timer, so this keeps only one connect error toast visible at a time and clears it once a
// connection is established
let connectErrorNotificationId: string | null = null;

// Host to name in the connection toasts. Inside FindMyDuet that host is the IP address the app
// resolved, so the machine name stands in for it - or nothing while the name is still the "(host)"
// placeholder that the model carries until its first update and again after a disconnect
function displayHostname(hostname: string): string | null {
	if (!canListDevices) {
		return hostname;
	}
	const machineStore = useMachineStore();
	const name = machineStore.model.network.name;
	return (machineStore.isConnected && !name.startsWith("(")) ? name : null;
}

Events.on("connected", hostname => {
	const uiStore = useUiStore();
	if (connectErrorNotificationId !== null) {
		uiStore.dismissNotification(connectErrorNotificationId);
		connectErrorNotificationId = null;
	}
	const name = displayHostname(hostname);
	uiStore.log(LogLevel.success, (name !== null) ? i18n.global.t("event.connected", [name]) : i18n.global.t("event.connectedUnnamed"));
})

Events.on("connectError", ({ hostname, error }) => {
	const uiStore = useUiStore();
	if (connectErrorNotificationId !== null) {
		uiStore.dismissNotification(connectErrorNotificationId);
	}
	connectErrorNotificationId = uiStore.log(error instanceof InvalidPasswordError ? LogLevel.warning : LogLevel.error, i18n.global.t("event.connectError", [displayHostname(hostname) ?? hostname]), getErrorMessage(error, true));
})

Events.on("connectionError", ({ hostname, error }) => {
	const uiStore = useUiStore();
	if (error instanceof InvalidPasswordError || !import.meta.env.PROD) {
		uiStore.log(LogLevel.error, i18n.global.t("event.connectionLost", [displayHostname(hostname) ?? hostname]), getErrorMessage(error, true));
	} else {
		uiStore.notifyWarning(error, i18n.global.t("event.reconnecting", [hostname]));
	}
})

Events.on("reconnected", () => {
	const uiStore = useUiStore();
	uiStore.closeNotifications(true);

	// An update reports its outcome here rather than when the new status arrives, since a message
	// logged at that point would be swept away by closeNotifications above. Connectors differ in
	// whether the model lands before or after this event, so clear the flags either way and let
	// whichever side runs first emit the message
	const machineStore = useMachineStore();
	if (machineStore.reconnectingAfterUpdate) {
		machineStore.reconnectingAfterUpdate = false;
		machineStore.updateInProgress = false;
		uiStore.log(LogLevel.success, i18n.global.t("event.updateFinished"));
	} else {
		uiStore.log(LogLevel.success, i18n.global.t("event.reconnected"));
	}
})

Events.on("disconnected", ({ hostname, graceful }) => {
	const name = displayHostname(hostname);
	useUiStore().log(LogLevel.success, (name !== null) ? i18n.global.t("event.disconnected", [name]) : i18n.global.t("event.disconnectedUnnamed"));
})

// Surfaced when another UI session edited keys we also touched since we last synced. Names the
// affected paths so the user knows which of their changes lost to the local-wins resolution
Events.on("settingsConflict", ({ paths }) => {
	useUiStore().log(LogLevel.warning, i18n.global.t("event.settingsConflict"), paths.join(", "));
})

Events.on("disconnectError", ({ hostname, error }) => {
	useUiStore().log(LogLevel.warning, i18n.global.t("event.disconnectError", [displayHostname(hostname) ?? hostname]), getErrorMessage(error, true));
})

Events.on("message", ({ content }) => {
	useUiStore().logCode(null, content);
})

// Build an Explorer route for the directory a transferred file lives in, so clicking the
// file-transfer notification opens that directory in a browser tab
function explorerRouteForFile(filename: string): string {
	return Path.explorerRoute(Path.extractDirectory(filename));
}

Events.on("fileUploaded", ({ filename, startTime, count, showSuccess }) => {
	if (count === 1 && showSuccess) {
		const secondsPassed = Math.round(((new Date()).getTime() - startTime.getTime()) / 1000);
		useUiStore().log(LogLevel.success, i18n.global.t("notification.fileTransfer.upload.success", [Path.extractFileName(filename), displayTime(secondsPassed)]), undefined, explorerRouteForFile(filename));
	}
})

Events.on("fileUploadError", ({ filename, error, showError }) => {
	if (showError && !(error instanceof OperationCancelledError)) {
		useUiStore().log(LogLevel.error, i18n.global.t("notification.fileTransfer.upload.error", [Path.extractFileName(filename)]), getErrorMessage(error, true), explorerRouteForFile(filename));
	}
})

Events.on("fileDownloaded", ({ filename, startTime, count, showSuccess }) => {
	if (count === 1 && showSuccess) {
		const secondsPassed = Math.round(((new Date()).getTime() - startTime.getTime()) / 1000);
		useUiStore().log(LogLevel.success, i18n.global.t("notification.fileTransfer.download.success", [Path.extractFileName(filename), displayTime(secondsPassed)]), undefined, explorerRouteForFile(filename));
	}
})

Events.on("fileDownloadError", ({ filename, error, showError }) => {
	if (showError && !(error instanceof OperationCancelledError)) {
		console.warn(error);
		useUiStore().log(LogLevel.error, i18n.global.t("notification.fileTransfer.download.error", [Path.extractFileName(filename)]), getErrorMessage(error, true), explorerRouteForFile(filename));
	}
})

// Promise-driven dismissal: makeNotification hands the promise to v-snackbar-queue, which clears
// the item when it resolves. Tracking an id and calling dismissNotification doesn't work here
// because the queue consumes the entry from notifications.persistent on first render
let pluginsLoadingResolve: (() => void) | null = null;

Events.on("dwcPluginsLoading", () => {
	pluginsLoadingResolve?.();
	const pluginsLoaded = new Promise<void>((resolve) => {
		pluginsLoadingResolve = resolve;
	});
	useUiStore().makeNotification(
		LogLevel.primary,
		i18n.global.t("notification.pluginLoad.title"),
		i18n.global.t("notification.pluginLoad.message"),
		0,
		null,
		false,
		"mdi-connection",
		pluginsLoaded
	);
})

Events.on("dwcPluginLoadError", ({ id, error }) => {
	useUiStore().logMessage(LogLevel.warning, i18n.global.t("event.dwcPluginLoadError", [id, getErrorMessage(error)]));
})

// Warm the Babylon.js chunk (~3.8 MB, shared by the G-code viewer and height-map plugins) once
// plugin loading is done, so the first visit to either page doesn't pay the download up front.
// Importing the G-code viewer component pulls in the `babylon` Vite chunk as a dependency;
// module init is side-effect-free (no mount). One-shot - the module cache makes a repeat free
let babylonPrefetched = false;

Events.on("dwcPluginsLoaded", () => {
	pluginsLoadingResolve?.();
	pluginsLoadingResolve = null;

	if (!babylonPrefetched) {
		babylonPrefetched = true;
		import("@/plugins/GCodeViewer/GCodeViewer.vue").catch(() => { /* prefetch only - real failures surface on use */ });
	}
})
