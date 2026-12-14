<template>
	<v-menu>
		<template #activator="{ props: activatorProps }">
			<v-btn v-bind="activatorProps" variant="text" icon :title="title" :loading="busy">
				<v-icon>mdi-sd</v-icon>
			</v-btn>
		</template>
		<v-list density="compact">
			<!-- DSF cannot mount volumes, it rejects M21 for anything but P0 -->
			<v-list-item v-for="(volume, index) in machineStore.model.volumes" :key="index"
						 :active="modelValue === index" :disabled="busy || isEjected(volume) || (!volume.mounted && machineStore.model.sbc !== null)"
						 :title="volume.name || Path.volumeRoot(index)"
						 :subtitle="(volume.mounted && !isEjected(volume)) ? $t('generic.mounted') : $t('generic.notMounted')"
						 :prepend-icon="(volume.mounted && !isEjected(volume)) ? 'mdi-check' : 'mdi-close'"
						 @click="selectVolume(index)">
				<template v-if="canEject(volume, index)" #append>
					<v-btn variant="text" size="small" icon="mdi-eject" :title="$t('generic.unmount')"
						   @click.stop="ejectVolume(index)" />
				</template>
			</v-list-item>
		</v-list>
	</v-menu>
</template>

<script lang="ts">
// DSF refreshes its volume list every 4 s by default, so an ejected drive stays listed as mounted for a while
const ejectedPaths = reactive(new Set<string>());
</script>

<script setup lang="ts">
import type { Volume } from "@duet3d/objectmodel";

import i18n from "@/i18n";
import { useMachineStore } from "@/stores/machine";
import { LogLevel, useUiStore } from "@/stores/ui";
import { getErrorMessage } from "@/utils/errors";
import Path from "@/utils/path";

const props = defineProps<{
	// Index of the selected volume
	modelValue: number;
	// Tooltip of the activator button
	title?: string;
}>();

const emit = defineEmits<{
	(e: "update:modelValue", value: number): void;
}>();

const machineStore = useMachineStore(), uiStore = useUiStore();

const busy = ref(false);

function isEjected(volume: Volume): boolean {
	return volume.path !== null && ejectedPaths.has(volume.path);
}

watch(() => machineStore.model.volumes.map(volume => volume.path), (paths) => {
	for (const path of ejectedPaths) {
		if (!paths.includes(path)) {
			ejectedPaths.delete(path);
		}
	}
});

// In SBC mode only drives DuetPi pmounted below /media can be ejected, and only DPMP handles M22
function canEject(volume: Volume, index: number): boolean {
	if (index === 0 || !volume.mounted || isEjected(volume)) {
		return false;
	}
	return machineStore.model.sbc === null || (machineStore.isDuetPiManagementPluginRunning && !!volume.path?.startsWith("/media/"));
}

async function selectVolume(index: number) {
	if (!machineStore.isConnected) {
		return;
	}
	if (machineStore.model.volumes[index].mounted) {
		emit("update:modelValue", index);
		return;
	}

	busy.value = true;
	try {
		const reply = await machineStore.sendCode(`M21 P${index}`, false, false);
		if (reply.includes("Error")) {
			uiStore.makeNotification(LogLevel.error, i18n.global.t("notification.mount.errorTitle"), reply);
		} else {
			uiStore.makeNotification(LogLevel.success, i18n.global.t("notification.mount.successTitle"), reply);
			emit("update:modelValue", index);
		}
	} catch (e) {
		uiStore.makeNotification(LogLevel.error, i18n.global.t("notification.mount.errorTitle"), getErrorMessage(e));
	} finally {
		busy.value = false;
	}
}

async function ejectVolume(index: number) {
	if (!machineStore.isConnected) {
		return;
	}

	const volume = machineStore.model.volumes[index], isSbc = machineStore.model.sbc !== null;
	busy.value = true;
	try {
		// DPMP reports a failed umount as success with umount's output, which is empty only on success
		const reply = await machineStore.sendCode(isSbc ? `M22 P"${Path.escapeFilename(volume.path!)}"` : `M22 P${index}`, false, false);
		if (isSbc ? (reply.trim() !== "") : reply.includes("Error")) {
			uiStore.makeNotification(LogLevel.error, i18n.global.t("notification.unmount.errorTitle"), reply);
		} else {
			uiStore.makeNotification(LogLevel.success, i18n.global.t("notification.unmount.successTitle"), reply);
			if (isSbc) {
				const path = volume.path!;
				ejectedPaths.add(path);
				setTimeout(() => ejectedPaths.delete(path), 15000);
			}
			// DSF drops the volume from the list and the indices after it shift down
			if (props.modelValue === index || (isSbc && props.modelValue > index)) {
				emit("update:modelValue", 0);
			}
		}
	} catch (e) {
		uiStore.makeNotification(LogLevel.error, i18n.global.t("notification.unmount.errorTitle"), getErrorMessage(e));
	} finally {
		busy.value = false;
	}
}
</script>
