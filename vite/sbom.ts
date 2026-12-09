import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

import rollupPluginSbom from "rollup-plugin-sbom";
import type { Plugin } from "vite";

const CYCLONEDX = "1.7";
const DWC_LICENCE = "GPL-3.0-only";
const DUET3D: Entity = { name: "Duet3D Ltd", url: ["https://www.duet3d.com"] };
const GITHUB = "https://github.com/Duet3D/DuetWebControl";
const RAW_BOM = "sbom/bom.json";

// Modules the bundler or a plugin generates: the package whose code they are, or "" for DWC's own
const VIRTUAL_MODULES: Record<string, string> = {
	"\0rolldown/runtime.js": "rolldown",
	"\0vite/preload-helper.js": "vite",
	"\0plugin-vue:export-helper": "@vitejs/plugin-vue",
	"/@vite-plugin-vue-layouts-next/generated-layouts": "vite-plugin-vue-layouts-next",
	"\0vue-router/auto-routes": "",
	"\0vue-router/auto/route-block": "",
	"\0virtual:dwc-builtin-plugins": "",
	"\0virtual:dwc-components": "",
	"\0virtual:dwc-plugin-api": "",
	"\0virtual:dwc-vuetify-core": "",
	"\0virtual:dwc-vuetify-extras": ""
};

interface Entity {
	name: string;
	url: string[];
	contact?: { email: string }[];
}

type Json = Record<string, any>;

interface Bundled {
	packages: Set<string>;	// package.json directories of the packages it has code of
	own: boolean;			// whether it has code of DWC itself
}

const chunks = new Map<string, Bundled>();
let rawBom: Json | undefined;

// #region Collecting

/** The package directory of a module, null for DWC's own code or undefined if it cannot tell */
function packageDirectory(root: string, id: string): string | null | undefined {
	const path = id.split("?")[0];
	if (path in VIRTUAL_MODULES) {
		return VIRTUAL_MODULES[path] ? join(root, "node_modules", VIRTUAL_MODULES[path]) : null;
	}
	const index = path.lastIndexOf("/node_modules/");
	if (index >= 0) {
		const parts = path.slice(index + 14).split("/");
		return path.slice(0, index + 14) + parts.slice(0, parts[0].startsWith("@") ? 2 : 1).join("/");
	}
	if (path.startsWith(root + "/") && !path.startsWith(root + "/node_modules/")) {
		return null;
	}
	return undefined;
}

/**
 * Records the packages each chunk of a build has code of. The worker builds need it too, they are
 * separate builds that rollup-plugin-sbom does not see
 */
export function sbomCollector(): Plugin {
	let root = process.cwd();
	return {
		name: "dwc-sbom-collector",
		apply: "build",
		enforce: "post",
		configResolved(config) {
			root = config.root;
		},
		generateBundle(_options, bundle) {
			const unknown = new Set<string>();
			for (const [fileName, output] of Object.entries(bundle)) {
				if (output.type === "chunk") {
					const bundled: Bundled = { packages: new Set(), own: false };
					for (const [id, module] of Object.entries(output.modules)) {
						// Modules tree-shaking removed entirely are listed with no code
						if (module.renderedLength > 0) {
							const directory = packageDirectory(root, id);
							if (directory) {
								bundled.packages.add(directory);
							} else if (directory === null) {
								bundled.own = true;
							} else {
								unknown.add(id);
							}
						}
					}
					chunks.set(fileName, bundled);
				} else if (fileName.replaceAll("\\", "/") === RAW_BOM) {
					// rollup-plugin-sbom names it with path.join, so it is sbom\bom.json on Windows
					// The final SBOM is written next to the zips, never into them
					rawBom = JSON.parse(output.source.toString());
					delete bundle[fileName];
				}
			}
			if (unknown.size > 0) {
				throw new Error(`The SBOM cannot tell which package these modules belong to, add them to VIRTUAL_MODULES in vite/sbom.ts: ${[...unknown].map((id) => JSON.stringify(id)).join(", ")}`);
			}
		}
	};
}

/**
 * The Software Bill of Materials (SBOM) of the build, in CycloneDX 1.7 JSON with the fields BSI TR-03183-2
 * (version 2.1) requires. rollup-plugin-sbom finds the npm packages whose modules ended up in the bundle
 * and how they depend on each other; writeSbom adds what TR-03183-2 needs on top: the creator of each package,
 * every delivered JavaScript file with its SHA-512 hash and the packages compiled into it, the zips they
 * are delivered in, and the code the separate worker and service worker builds add.
 */
export default function dwcSbom(): Plugin[] {
	return [
		rollupPluginSbom({ outDir: "sbom", outFilename: "bom", outFormats: ["json"], includeWellKnown: false }) as Plugin,
		sbomCollector()
	];
}

// #endregion

// #region Components

function sha512(content: Buffer): string {
	return createHash("sha512").update(content).digest("hex");
}

function properties(pairs: [string, string][]): Json[] {
	return pairs.map(([name, value]) => ({ name, value }));
}

/**
 * A component's licences as TR-03183-2 maps them to CycloneDX: its distribution licence is the concluded
 * one and its original licence, which its creator assigned, the declared one. No licence was analysed
 * beyond what the creators declare, so the two are the same.
 */
function licenses(expression: string): Json[] {
	const entry = (acknowledgement: string): Json => /^[\w.+-]+$/.test(expression) ? { license: { id: expression, acknowledgement } } : { expression, acknowledgement };
	return [entry("concluded"), entry("declared")];
}

/** An SPDX expression with the deprecated GNU ids replaced, GPL-3.0 by GPL-3.0-only and GPL-3.0+ by GPL-3.0-or-later */
function spdx(expression: string): string {
	return expression.replace(/\b((?:A|L)?GPL-\d\.\d)\+/g, "$1-or-later").replace(/\b((?:A|L)?GPL-\d\.\d)(?![\w.+-])/g, "$1-only");
}

function licenceOf(component: Json): string {
	return component.licenses[0].license?.id ?? component.licenses[0].expression;
}

/** Whether the parenthesis an SPDX expression starts with closes at its end */
function enclosed(expression: string): boolean {
	if (!expression.startsWith("(")) {
		return false;
	}
	let depth = 0;
	for (let i = 0; i < expression.length; i++) {
		if (expression[i] === "(") {
			depth++;
		} else if (expression[i] === ")" && --depth === 0) {
			return i === expression.length - 1;
		}
	}
	return false;
}

/** The top-level AND terms of an SPDX expression */
function andTerms(expression: string): string[] {
	expression = expression.trim();
	if (enclosed(expression)) {
		return andTerms(expression.slice(1, -1));
	}
	const terms: string[] = [];
	let depth = 0, start = 0;
	for (let i = 0; i < expression.length; i++) {
		if (expression[i] === "(") {
			depth++;
		} else if (expression[i] === ")") {
			depth--;
		} else if (depth === 0 && expression.startsWith(" AND ", i)) {
			terms.push(expression.slice(start, i).trim());
			start = i + 5;
		}
	}
	terms.push(expression.slice(start).trim());
	return terms;
}

function allOf(expressions: Iterable<string>): string {
	const terms = new Set([...expressions].flatMap(andTerms));
	return [...terms].sort().map((t) => (t.includes(" ") && !enclosed(t)) ? `(${t})` : t).join(" AND ");
}

function bsiProperties(filename: string, archive: boolean): [string, string][] {
	return [
		["bsi:component:filename", filename],
		["bsi:component:executable", archive ? "non-executable" : "executable"],
		["bsi:component:archive", archive ? "archive" : "no archive"],
		["bsi:component:structured", archive ? "structured" : "unstructured"]
	];
}

function repositoryUrl(repository: unknown): string | undefined {
	const url = (typeof repository === "string") ? repository : (repository as Json | undefined)?.url;
	if (typeof url !== "string") {
		return undefined;
	}
	const github = url.match(/^(?:github:)?([\w.-]+\/[\w.-]+)$/);
	return github ? `https://github.com/${github[1]}` : url.replace(/^git\+/, "").replace(/^git:\/\//, "https://").replace(/^ssh:\/\/git@/, "https://").replace(/\.git$/, "");
}

/** The creator of a package: TR-03183-2 wants an email address or else a URL */
function creator(pkg: Json): Entity {
	const author = (typeof pkg.author === "string") ? pkg.author.match(/^([^<(]*?)\s*(?:<([^>]+)>)?\s*(?:\(([^)]+)\))?$/)?.slice(1) : [pkg.author?.name, pkg.author?.email, pkg.author?.url];
	const [name, email, url] = author ?? [];
	const homepage = (typeof pkg.homepage === "string") ? pkg.homepage : undefined;
	const entity: Entity = { name: name || pkg.name, url: [url || homepage || repositoryUrl(pkg.repository) || `https://www.npmjs.com/package/${pkg.name}`] };
	if (email) {
		entity.contact = [{ email }];
	}
	return entity;
}

function packageRef(name: string, version: string): string {
	return `pkg:npm/${name.replace(/^@/, "%40")}@${version}`;
}

function packageComponent(pkg: Json): Json {
	if (typeof pkg.license !== "string") {
		throw new Error(`${pkg.name} ${pkg.version} has no SPDX licence expression in its package.json`);
	}
	const entity = creator(pkg);
	const references: Json[] = [];
	if (typeof pkg.homepage === "string") {
		references.push({ type: "website", url: pkg.homepage });
	}
	const vcs = repositoryUrl(pkg.repository);
	if (vcs) {
		references.push({ type: "vcs", url: vcs });
	}
	references.push({ type: "distribution", url: `https://registry.npmjs.org/${pkg.name}/-/${pkg.name.split("/").pop()}-${pkg.version}.tgz` });
	const slash = pkg.name.indexOf("/");
	return {
		type: "library",
		"bom-ref": packageRef(pkg.name, pkg.version),
		supplier: entity,
		manufacturer: entity,
		...(slash > 0 ? { group: pkg.name.slice(0, slash), name: pkg.name.slice(slash + 1) } : { name: pkg.name }),
		version: pkg.version,
		licenses: licenses(spdx(pkg.license)),
		purl: packageRef(pkg.name, pkg.version),
		externalReferences: references,
		properties: properties([["duet3d:sbom:kind", "package"]])
	};
}

async function readPackage(directory: string): Promise<Json> {
	return JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
}

/** Every installed package by name@version, nested copies included */
async function installedPackages(nodeModules: string, found = new Map<string, string>()): Promise<Map<string, string>> {
	if (!existsSync(nodeModules)) {
		return found;
	}
	for (const entry of await readdir(nodeModules, { withFileTypes: true })) {
		if (!entry.isDirectory() || entry.name.startsWith(".")) {
			continue;
		}
		const directories = entry.name.startsWith("@") ? (await readdir(join(nodeModules, entry.name))).map((n) => join(nodeModules, entry.name, n)) : [join(nodeModules, entry.name)];
		for (const directory of directories) {
			if (existsSync(join(directory, "package.json"))) {
				const pkg = await readPackage(directory);
				found.set(`${pkg.name}@${pkg.version}`, directory);
				await installedPackages(join(directory, "node_modules"), found);
			}
		}
	}
	return found;
}

// #endregion

// #region Writing

async function walk(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	const nested = await Promise.all(entries.map((entry) => entry.isDirectory() ? walk(join(dir, entry.name)) : Promise.resolve([join(dir, entry.name)])));
	return nested.flat();
}

/** Errors for the fields TR-03183-2 requires, which the CycloneDX schema leaves optional */
function tr03183Check(bom: Json): string[] {
	const errors: string[] = [];
	const hasContact = (e: Json | undefined): boolean => Boolean(e?.url?.length || e?.contact?.some((c: Json) => c.email));
	if (!bom.metadata.timestamp) {
		errors.push("the SBOM has no timestamp");
	}
	if (!hasContact(bom.metadata.manufacturer)) {
		errors.push("the SBOM has no creator with a URL or email address (metadata.manufacturer)");
	}
	const dependencies = new Set(bom.dependencies.map((d: Json) => d.ref));
	const stated = new Set(bom.compositions.filter((c: Json) => ["complete", "incomplete", "unknown"].includes(c.aggregate)).flatMap((c: Json) => c.dependencies));
	for (const c of [bom.metadata.component, ...bom.components]) {
		const props = Object.fromEntries((c.properties ?? []).map((p: Json) => [p.name, p.value]));
		const missing: string[] = [];
		if (!c.name || !c.version) {
			missing.push("name or version");
		}
		if (!hasContact(c.manufacturer)) {
			missing.push("creator with a URL or email address (manufacturer)");
		}
		if (!c.licenses?.length) {
			missing.push("licence");
		}
		if (props["duet3d:sbom:kind"] === "file") {
			for (const [name, allowed] of [["bsi:component:executable", ["executable", "non-executable"]], ["bsi:component:archive", ["archive", "no archive"]], ["bsi:component:structured", ["structured", "unstructured"]]] as const) {
				if (!(allowed as readonly string[]).includes(props[name])) {
					missing.push(name);
				}
			}
			if (!props["bsi:component:filename"]) {
				missing.push("bsi:component:filename");
			}
			if (!c.externalReferences?.some((r: Json) => r.type === "distribution" && r.hashes?.some((h: Json) => h.alg === "SHA-512"))) {
				missing.push("SHA-512 hash on a distribution reference");
			}
		}
		if (!dependencies.has(c["bom-ref"])) {
			missing.push("entry in dependencies");
		}
		if (!stated.has(c["bom-ref"])) {
			missing.push("composition saying whether its dependencies are complete");
		}
		if (missing.length > 0) {
			errors.push(`${c["bom-ref"]} has no ${missing.join(", ")}`);
		}
	}
	return errors;
}

/**
 * Writes <productName>-sbom.json next to the zips the build delivers. Every JavaScript file in the output
 * must belong to a chunk of the main or a worker build, or to the service worker
 */
export async function writeSbom(root: string, outDir: string, zips: string[]): Promise<void> {
	if (!rawBom) {
		throw new Error("rollup-plugin-sbom did not emit an SBOM");
	}
	const dwc = await readPackage(root);
	const installed = await installedPackages(join(root, "node_modules"));
	const components = new Map<string, Json>();
	const dependsOn = new Map<string, Set<string>>();
	const add = (component: Json, refs: Iterable<string> = []): string => {
		const ref = component["bom-ref"];
		components.set(ref, component);
		dependsOn.set(ref, new Set([...(dependsOn.get(ref) ?? []), ...refs]));
		return ref;
	};
	const manifests = new Map<string, Json>();
	const addPackage = async (directory: string): Promise<string> => {
		const pkg = await readPackage(directory);
		const ref = add(packageComponent(pkg));
		manifests.set(ref, pkg);
		return ref;
	};

	// The packages rollup-plugin-sbom found and their dependencies, with its refs translated to ours
	const refs = new Map<string, string>();
	for (const c of rawBom.components) {
		const name = c.group ? `${c.group}/${c.name}` : c.name;
		const directory = installed.get(`${name}@${c.version}`);
		if (!directory) {
			throw new Error(`${name} ${c.version} is in the bundle but not in node_modules`);
		}
		refs.set(c["bom-ref"], await addPackage(directory));
	}
	const rootRef = rawBom.metadata.component["bom-ref"];
	for (const d of rawBom.dependencies) {
		if (d.ref !== rootRef) {
			add(components.get(refs.get(d.ref)!)!, (d.dependsOn ?? []).map((r: string) => refs.get(r)!));
		}
	}
	const topLevel = (rawBom.dependencies.find((d: Json) => d.ref === rootRef)?.dependsOn ?? []).map((r: string) => refs.get(r)!);

	// Every delivered JavaScript file and the packages compiled into it
	const version = dwc.version;
	const files: string[] = [];
	for (const path of await walk(outDir)) {
		const fileName = relative(outDir, path).split("\\").join("/");
		if (!fileName.endsWith(".js")) {
			continue;
		}
		const content = await readFile(path);
		const packages = new Set<string>();
		let own = true;
		if (chunks.has(fileName)) {
			for (const directory of chunks.get(fileName)!.packages) {
				packages.add(await addPackage(directory));
			}
			own = chunks.get(fileName)!.own;
		} else if (/^workbox-[\w-]+\.js$/.test(fileName)) {
			// The workbox modules of the service worker each register themselves as workbox:<module>:<version>.
			// That version is not always bumped with the package, so the installed copy decides it
			for (const module of new Set([...content.toString().matchAll(/workbox:([a-z-]+):\d/g)].map((m) => m[1]))) {
				const copies = [...installed].filter(([key]) => key.startsWith(`workbox-${module}@`));
				if (copies.length !== 1) {
					throw new Error(`${fileName} has workbox-${module}, which node_modules has ${copies.length} copies of`);
				}
				packages.add(await addPackage(copies[0][1]));
			}
			own = false;
		} else if (fileName !== "service-worker.js") {
			throw new Error(`No build the SBOM knows of made ${fileName}`);
		}
		const hashes = [{ alg: "SHA-512", content: sha512(content) }];
		// TR-03183-2 looks for the hash of the deployable component on its distribution reference
		const distribution = [{ type: "distribution", url: `${zips.find((z) => z.includes("SBC")) ?? zips[0]}#${fileName}`, hashes }];
		if (existsSync(`${path}.gz`)) {
			const sdZip = zips.find((z) => z.includes("SD"));
			if (sdZip) {
				distribution.push({ type: "distribution", url: `${sdZip}#${fileName}.gz`, hashes: [{ alg: "SHA-512", content: sha512(await readFile(`${path}.gz`)) }] });
			}
		}
		const licences = new Set([...packages].map((ref) => licenceOf(components.get(ref)!)));
		if (own) {
			licences.add(DWC_LICENCE);
		}
		files.push(add({
			type: "application",
			"bom-ref": `file:${fileName}`,
			supplier: DUET3D,
			manufacturer: DUET3D,
			name: fileName.split("/").pop(),
			version,
			licenses: licenses(allOf(licences)),
			hashes,
			externalReferences: distribution,
			properties: properties([...bsiProperties(fileName.split("/").pop()!, false), ["duet3d:sbom:kind", "file"], ["duet3d:sbom:path", fileName]])
		}, packages));
	}

	// The dependencies of the packages only the worker builds, the service worker and the bundler's
	// own modules bring in, among the packages that are delivered
	const found = new Set(refs.values());
	for (const [ref, pkg] of manifests) {
		if (!found.has(ref)) {
			const names = Object.keys(pkg.dependencies ?? {});
			add(components.get(ref)!, [...manifests].filter(([, p]) => names.includes(p.name)).map(([r]) => r));
		}
	}

	// The zips everything is delivered in
	const zipRefs: string[] = [];
	for (const zip of zips) {
		const hashes = [{ alg: "SHA-512", content: sha512(await readFile(join(outDir, zip))) }];
		zipRefs.push(add({
			type: "application",
			"bom-ref": `file:${zip}`,
			supplier: DUET3D,
			manufacturer: DUET3D,
			name: zip,
			version,
			licenses: licenses(allOf(new Set(files.map((ref) => licenceOf(components.get(ref)!))))),
			hashes,
			// Where the zip will be published is not known when it is built, so the URL is its name
			externalReferences: [{ type: "distribution", url: zip, hashes }],
			properties: properties([...bsiProperties(zip, true), ["duet3d:sbom:kind", "file"]])
		}, files));
	}

	const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
	const product = {
		type: "application",
		"bom-ref": dwc.productName,
		supplier: DUET3D,
		manufacturer: DUET3D,
		name: dwc.productName,
		version,
		licenses: licenses(DWC_LICENCE),
		purl: `pkg:github/duet3d/duetwebcontrol@${commit}`,
		externalReferences: [
			{ type: "website", url: "https://www.duet3d.com" },
			{ type: "vcs", url: GITHUB },
			{ type: "source-distribution", url: `${GITHUB}/tree/${commit}`, comment: `commit ${commit}` }
		],
		properties: properties([["duet3d:sbom:kind", "product"], ["duet3d:sbom:commit", commit]])
	};
	dependsOn.set(product["bom-ref"], new Set([...zipRefs, ...topLevel]));

	const epoch = process.env.SOURCE_DATE_EPOCH;
	const sortedRefs = [...dependsOn.keys()].sort();
	const bom: Json = {
		$schema: `http://cyclonedx.org/schema/bom-${CYCLONEDX}.schema.json`,
		bomFormat: "CycloneDX",
		specVersion: CYCLONEDX,
		version: 1,
		metadata: {
			timestamp: (epoch ? new Date(Number(epoch) * 1000) : new Date()).toISOString().replace(/\.\d+Z$/, "Z"),
			lifecycles: [{ phase: "build" }],
			tools: { components: [...rawBom.metadata.tools.components, { type: "application", name: "DuetWebControl vite/sbom.ts", supplier: DUET3D, version }] },
			manufacturer: DUET3D,
			supplier: DUET3D,
			component: product
		},
		components: [...components.keys()].sort().map((ref) => components.get(ref)),
		dependencies: sortedRefs.map((ref) => ({ ref, dependsOn: [...dependsOn.get(ref)!].sort() })),
		// Every module of every delivered JavaScript file belongs to a component, so the dependencies are complete
		compositions: [{ aggregate: "complete", dependencies: sortedRefs }]
	};
	const digest = createHash("sha256").update(JSON.stringify(bom)).digest("hex");
	bom.serialNumber = `urn:uuid:${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${(parseInt(digest[16], 16) & 3 | 8).toString(16)}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;

	const errors = tr03183Check(bom);
	if (errors.length > 0) {
		throw new Error(`The SBOM does not meet BSI TR-03183-2:\n  ${errors.join("\n  ")}`);
	}
	await writeFile(join(outDir, `${dwc.productName}-sbom.json`), JSON.stringify(bom, null, 2) + "\n");
}

// #endregion
