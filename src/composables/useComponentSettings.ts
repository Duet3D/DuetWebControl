import type { InjectionKey, WritableComputedRef } from "vue";
import { matchedRouteKey } from "vue-router";

import { LAYOUT_COMPONENT_ID_PREFIX, useSettingsStore } from "@/stores/settings";
import { useUiStore } from "@/stores/ui";

/**
 * Kind of a dynamic component setting - selects which object-model entities the settings dialog
 * enumerates and how it renders the visibility list for that field
 */
export type ComponentSettingKind =
	"axes" | "extruders" | "tools" | "beds" | "chambers" | "probes"
	| "fans" | "tachoFans" | "heaters" | "extraSensors";

/**
 * Describes one dynamic (entity-visibility) field of a component's settings. The settings dialog
 * renders these automatically; static fields are left to the component's own dialog slot
 */
export interface ComponentSettingDescriptor {
	/**
	 * Entity kind backing this field
	 */
	kind: ComponentSettingKind;

	/**
	 * Already-translated section label shown above the entity list
	 */
	label: string;
}

/**
 * Handle a component provides to its descendants (e.g. {@link PanelCard}) so they can open an
 * editor for this component's settings: the resolved identity plus the dynamic-field schema
 */
export interface ComponentSettingsHandle {
	id: string;
	schema: Record<string, ComponentSettingDescriptor>;
}

/**
 * Injection key carrying the {@link ComponentSettingsHandle} from a component down to descendants
 */
export const COMPONENT_SETTINGS_KEY: InjectionKey<ComponentSettingsHandle> = Symbol("dwc-component-settings");

/**
 * Options accepted by {@link useComponentSettings}
 */
export interface ComponentSettingsOptions<T> {
	/**
	 * Stable component identity. Overrides the derived positional path - use this when settings must follow a
	 * component instance that the layout system can move around (a dragged dashboard tile, a stable widget id).
	 * When omitted (the common case) the id is derived from `route.path` plus the component's place in the
	 * inject/provide chain, or from the component name alone when it is rendered by the layout rather than a page
	 */
	id?: string;

	/**
	 * Current schema version. Bump it whenever the shape of {@link defaults} changes incompatibly so the
	 * persisted record can either be upgraded via {@link upgrade} or fall back to the new defaults
	 */
	schemaVersion?: number;

	/**
	 * Migration handler receiving the previously-persisted value (any shape, possibly from an older version)
	 * and returning a value matching the current shape. Must be total - return the defaults on failure
	 * rather than throwing
	 */
	upgrade?: (old: unknown) => T;

	/**
	 * Dynamic-field schema. Each entry names a field of {@link defaults} that holds an entity-visibility
	 * overlay (`Array<number> | null`) and describes how the settings dialog should render it. Provided
	 * to descendants via {@link COMPONENT_SETTINGS_KEY}; never persisted
	 */
	schema?: Partial<Record<keyof T, ComponentSettingDescriptor>>;
}

/**
 * Per-parent settings scope. The parent provides this so its descendants can derive a stable positional id:
 * `segments` accumulates the path from the page root, `childCounter` is the running counter used to give
 * sibling instances of the same component name distinct indices
 */
export interface SettingsScope {
	segments: Array<string>;
	childCounter: Record<string, number>;
}

/**
 * Injection key for the settings scope. A custom-layout plugin can `provide` this to stamp a stable
 * identity onto a placed widget subtree, so the components it renders derive their settings ids from
 * the layout-assigned path instead of the route-based default
 */
export const SETTINGS_SCOPE_KEY: InjectionKey<SettingsScope> = Symbol("dwc-component-settings-scope");

function deriveComponentName(): string {
	const instance = getCurrentInstance();
	if (!instance) {
		throw new Error("useComponentSettings must be called inside setup()");
	}
	const type = instance.type as { __name?: string; name?: string };
	return type.__name ?? type.name ?? "Anonymous";
}

function derivePositionalId(): string {
	const route = useRoute();
	const componentName = deriveComponentName();

	// Built-in layout: the page/route is the layout, so identity is route + component name. Two
	// instances of the same component on the same route share settings; pin `options.id` to
	// avoid that. No scope is provided to descendants because there is no layout chain to extend.
	// Reads the *effective* state - useCustomLayout may be true while the plugin is still loading,
	// during which window the built-in shell renders and route-based ids are the right derivation
	if (!useUiStore().activeLayout) {
		// Outside the page's <router-view> the component outlives navigation and remounts on whatever page is
		// open (e.g. the status container below md), so the route must not be part of its identity. The layout
		// itself sits in the app's <router-view> as the setupLayouts record flagged meta.isLayout
		const matchedRoute = inject(matchedRouteKey, null)?.value;
		return (matchedRoute && !matchedRoute.meta.isLayout) ? `${route.path}::${componentName}` : `${LAYOUT_COMPONENT_ID_PREFIX}${componentName}`;
	}

	// Dynamic (custom) layout: positional path through the inject/provide chain so siblings
	// get distinct ids even when component names collide and the user-arranged hierarchy is what
	// disambiguates them
	const parent = inject(SETTINGS_SCOPE_KEY, undefined);
	const parentSegments = parent?.segments ?? [];
	const parentCounter = parent?.childCounter ?? {};

	// Bump the parent's counter so multiple sibling instances of the same component get distinct indices
	const siblingIndex = parentCounter[componentName] ?? 0;
	parentCounter[componentName] = siblingIndex + 1;

	const ownSegment = (siblingIndex === 0) ? componentName : `${componentName}#${siblingIndex}`;
	const ownSegments = [...parentSegments, ownSegment];

	// Provide a fresh scope to descendants so they extend the path under this component, not under its parent
	provide(SETTINGS_SCOPE_KEY, {
		segments: ownSegments,
		childCounter: {}
	});

	return `${route.path}::${ownSegments.join("::")}`;
}

/**
 * Resolve the stable id for the current component: the explicit id when given, otherwise the derived
 * positional path. The derived id is memoised on the component instance so a component that consumes
 * both {@link useComponentSettings} and {@link useComponentCache} (or calls either twice) shares one
 * identity - deriving twice would otherwise bump the sibling counter again and hand out a different,
 * shifted id while re-providing the descendant scope. Used by both composables; pass `options.id` to
 * pin a stable key instead
 */
export function resolveComponentId(explicitId?: string): string {
	if (explicitId !== undefined) {
		return explicitId;
	}
	const instance = getCurrentInstance() as { __dwcComponentId?: string } | null;
	if (!instance) {
		throw new Error("resolveComponentId must be called inside setup()");
	}
	if (typeof instance.__dwcComponentId === "string") {
		return instance.__dwcComponentId;
	}
	const id = derivePositionalId();
	instance.__dwcComponentId = id;
	return id;
}

/**
 * Reactive, persisted per-component settings. Returns a writable computed ref - assigning to `.value`
 * replaces the whole payload, mutating nested fields works through Pinia's reactivity. Identity defaults
 * to a derived positional path; pass `options.id` to pin it to a stable key
 *
 * @example
 * ```ts
 * const settings = useComponentSettings({ sortNewestFirst: true });
 * // read:   settings.value.sortNewestFirst
 * // write:  settings.value.sortNewestFirst = false
 * // replace: settings.value = { sortNewestFirst: false };
 * ```
 *
 * @param defaults Initial shape. Must be JSON-serialisable (the persistence layer roundtrips through JSON)
 * @param options See {@link ComponentSettingsOptions}
 */
export function useComponentSettings<T>(defaults: T, options?: ComponentSettingsOptions<T>): WritableComputedRef<T> {
	const settingsStore = useSettingsStore();
	const id = resolveComponentId(options?.id);
	const schemaVersion = options?.schemaVersion ?? 1;

	settingsStore.getOrInitComponentSetting(id, defaults, schemaVersion, options?.upgrade);

	provide(COMPONENT_SETTINGS_KEY, {
		id,
		schema: (options?.schema ?? {}) as Record<string, ComponentSettingDescriptor>
	});

	return computed<T>({
		get: () => settingsStore.componentSettings[id].data as T,
		set: (value: T) => {
			settingsStore.componentSettings[id].data = value;
		}
	});
}
