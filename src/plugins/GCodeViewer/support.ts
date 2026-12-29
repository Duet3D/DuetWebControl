// The viewer renders in a worker, and WebKitGTK offers WebGL on the main thread only
function checkViewerSupport(): Promise<boolean> {
	if (typeof WebAssembly !== "object" || typeof Worker !== "function") {
		return Promise.resolve(false);
	}

	const url = URL.createObjectURL(new Blob(["postMessage(new OffscreenCanvas(1, 1).getContext('webgl2') !== null)"], { type: "text/javascript" }));
	const worker = new Worker(url);
	return new Promise<boolean>((resolve) => {
		worker.onmessage = (e: MessageEvent<boolean>) => resolve(e.data);
		worker.onerror = () => resolve(false);
	}).finally(() => {
		worker.terminate();
		URL.revokeObjectURL(url);
	});
}

export const viewerSupport = checkViewerSupport();

/**
 * Whether this browser can run the viewer, null until the check has finished
 */
export const isViewerSupported = ref<boolean | null>(null);
viewerSupport.then((supported) => isViewerSupported.value = supported);
