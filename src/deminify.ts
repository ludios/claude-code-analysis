// Finds every binding (declared name) in a minified JavaScript bundle, renames
// bindings, and checks that a renamed program is the same program: free of
// syntax errors, with the same syntax tree apart from binding names, and with
// every identifier resolving to the declaration it resolved to before. The
// renamed program then does what the original did, except where code looks
// at names or source text themselves: a function's or class's `name`, and
// Function.prototype.toString(); in a minified bundle, those were the
// minifier's names already.

import { analyze as analyze_scopes } from "eslint-scope";
import type { Scope as EslintScope, Variable } from "eslint-scope";
import { parseSync, rawTransferSupported, visitorKeys } from "oxc-parser";
import type { ParserOptions, Program } from "oxc-parser";
import { format } from "oxfmt";
import { A } from "ayy";

/** How the host runs a file: Node.js require()s extension.js, the webview
 * loads index.js with <script type="module">, and index.js loads monaco.js
 * with import(). */
export type SourceType = "commonjs" | "module";

/** How a binding is declared; "private" is a class's private name (`#x`). */
export type BindingKind = "function" | "class" | "var" | "let" | "const" | "param" | "catch" | "private";

export interface Binding {
	kind: BindingKind;
	/** Index of the declaring scope in Analysis.scopes. */
	scope: number;
	/** The name in the source, without a private name's "#". */
	name: string;
	/** Start offset of the first identifier token that declares the binding. */
	declared_at: number;
	/** Start offset of each identifier token that names the binding,
	 * declarations included, ascending. */
	starts: number[];
}

/** A scope of variables, or a class body as the scope of its private names.
 * The two kinds of name can't clash, so that each kind of scope holds only
 * its own kind of binding and of reference. */
export interface Scope {
	/** Index of the enclosing scope of the same kind; -1 for the global
	 * scope and for the outermost class bodies. */
	parent: number;
	/** Source range of the node that makes the scope, e.g. a function. */
	start: number;
	end: number;
	/** Bindings that the scope declares, ascending. */
	bindings: number[];
	/** Bindings declared outside the scope that code inside it (nested
	 * scopes included) refers to. */
	outer_refs: number[];
	/** Names that code inside the scope (nested scopes included) uses without
	 * any declaration, i.e. globals. */
	free_names: string[];
}

/** A top-level statement, or one declarator of a top-level variable
 * declaration; the unit in which code is matched across versions. */
export interface Unit {
	start: number;
	end: number;
	/** Text the unit's own source range leaves out: for a declarator, its
	 * declaration's kind (e.g. "var"); otherwise "". */
	prefix: string;
}

export interface Analysis {
	code: string;
	source_type: SourceType;
	scopes: Scope[];
	/** Scope by scope, outer scopes first; variables' scopes, then class bodies. */
	bindings: Binding[];
	/** Start offset of every identifier token that names a binding, ascending. */
	occurrence_starts: Int32Array;
	/** For each entry of occurrence_starts, the binding it names. */
	occurrence_bindings: Int32Array;
	/** Start offsets of shorthand properties (`{a}`, `{a = 1}`), whose key
	 * must be written out (`{a: b}`) when the binding is renamed. */
	shorthand_starts: Set<number>;
	/** Start offsets of the identifiers in specifiers without `as` in
	 * `export {a}`, whose exported name must be written out (`export {b as a}`)
	 * when the binding is renamed. */
	shorthand_export_starts: Set<number>;
	/** Index in scopes of the scope holding the file's top-level declarations. */
	top_scope: number;
	units: Unit[];
	/** For bindings that the bundler's export helper exports, e.g. with
	 * `X(ns, {parseInline: () => b})`, or that a module exports, e.g. with
	 * `export {b as parseInline}`, the first name each is exported as: the
	 * original name, or close to it, though not always a usable name. */
	export_names: Map<number, string>;
	/** Bindings that keep their name whatever name is wanted for them: in
	 * CommonJS, a top-level declaration of a parameter of the function that
	 * Node.js wraps the module in, e.g. `var __dirname`, which is that
	 * parameter, holding its value until assigned. */
	fixed: Set<number>;
}

/** What renaming a file, and verifying the renaming, take of its analysis,
 * which is much quicker to send to another thread than the whole analysis. */
export type Renamable = Pick<Analysis, "code" | "source_type" | "occurrence_starts" | "occurrence_bindings" | "shorthand_starts" | "shorthand_export_starts"> & {
	bindings: readonly Pick<Binding, "name">[];
};

/**
 * @param analysis a file's analysis
 * @returns what renaming the file takes of it
 */
export function renamable(analysis: Analysis): Renamable {
	const { code, source_type, occurrence_starts, occurrence_bindings, shorthand_starts, shorthand_export_starts } = analysis;
	return { code, source_type, occurrence_starts, occurrence_bindings, shorthand_starts, shorthand_export_starts, bindings: analysis.bindings.map(({ name }) => ({ name })) };
}

/** Words that can't name a binding in strict code, plus names whose rebinding
 * would be confusing or an error: "constructor" for a private name, and
 * "async" for the target of a for-of loop (`for (async of xs)`). */
const UNUSABLE_NAMES = new Set((
	"await break case catch class const continue debugger default delete do else enum export extends false " +
	"finally for function if import in instanceof new null return super switch this throw true try typeof var " +
	"void while with yield let static implements interface package private protected public " +
	"arguments eval undefined NaN Infinity globalThis constructor async"
).split(" "));
/** Parameters of the function that Node.js wraps a CommonJS module in. A
 * top-level `var require` is that parameter, not a binding of its own. */
const COMMONJS_WRAPPER_PARAMETERS = new Set(["exports", "require", "module", "__filename", "__dirname"]);
/** Static imports, and exports; inspect_program allows the exports that
 * only list the module's own bindings, as in `export {a as b, c}`. */
const MODULE_DECLARATIONS = new Set(["ImportDeclaration", "ExportNamedDeclaration", "ExportDefaultDeclaration", "ExportAllDeclaration"]);

/** Formatting of deminified code. It changes no string, so that the code
 * does what the original did. oxfmt takes widths up to 320. */
const FORMAT_OPTIONS = {
	useTabs:                    true,
	printWidth:                 100,
	embeddedLanguageFormatting: "off",
	quoteProps:                 "preserve",
} as const;

/** Keys that hold positions or source spellings, not meaning. */
const LAYOUT_KEYS = new Set(["start", "end", "range", "loc", "raw", "shorthand", "extra", "hashbang"]);

/** A JavaScript syntax tree node, as oxc-parser produces it. */
interface Node {
	type: string;
	start: number;
	end: number;
	[key: string]: unknown;
}

/**
 * Throws on syntax errors, those that only scope analysis finds included,
 * such as a name declared twice in one block.
 * @param code source text
 * @param source_type how the host runs the file
 * @param label for error messages, e.g. the file's path
 * @returns the syntax tree, without parenthesized-expression nodes
 */
export function parse(code: string, source_type: SourceType, label: string): Program {
	const options: ParserOptions = { lang: "js", sourceType: source_type, preserveParens: false, range: true, showSemanticErrors: true };
	let result: ReturnType<typeof parseSync>;
	try {
		// Raw transfer gives the same tree as the default, 4 to 5 times faster,
		// as the default has Rust write the tree as JSON for JSON.parse().
		// ParserOptions leaves the option out, as it is experimental.
		const raw: ParserOptions & { experimentalRawTransfer: boolean } = { ...options, experimentalRawTransfer: rawTransferSupported() };
		result = parseSync(label, code, raw);
	} catch (error) {
		// Raw transfer overflows the stack on deeply nested code or long
		// statement lists, and fails where it can't reserve its 6 GiB buffer.
		if (!(error instanceof RangeError)) {
			throw error;
		}
		result = parseSync(label, code, options);
	}
	A.eq(result.errors.length, 0, () => `${label}: parse errors: ${result.errors.slice(0, 3).map((e) => e.message).join("; ")}`);
	return result.program;
}

/**
 * @param code JavaScript or CSS source
 * @param path its path, whose extension tells the formatter the language
 * @returns the formatted source
 */
export async function format_code(code: string, path: string): Promise<string> {
	const result = await format(path, code, FORMAT_OPTIONS);
	A.eq(result.errors.length, 0, () => `${path}: formatting failed: ${result.errors.map((error) => error.message).join("; ")}`);
	return result.code;
}

/**
 * @param node a syntax tree node
 * @returns its child nodes, in source order
 */
function children(node: Node): Node[] {
	const keys = visitorKeys[node.type];
	A(keys !== undefined, () => `no visitor keys for ${node.type}`);
	const out: Node[] = [];
	for (const key of keys) {
		const value = node[key];
		if (Array.isArray(value)) {
			for (const child of value) {
				if (child !== null) {
					out.push(child as Node);
				}
			}
		} else if (value !== null && value !== undefined) {
			out.push(value as Node);
		}
	}
	return out;
}

/** What inspect_program finds. */
interface Findings {
	/** Start offsets of shorthand properties. */
	shorthand_starts: Set<number>;
	/** [start offset of an identifier that names a binding, the name the
	 * binding is exported as] */
	exports: [number, string][];
	/** Start offsets of the identifiers in specifiers without `as` in `export {a}`. */
	shorthand_export_starts: Set<number>;
}

/**
 * @param node an argument of a call
 * @returns for an object of only getters like `{name: () => b}`, the
 * identifier each getter returns, with the getter's name; otherwise []
 */
function export_getters(node: Node): [number, string][] {
	if (node.type !== "ObjectExpression") {
		return [];
	}
	const out: [number, string][] = [];
	for (const property of node["properties"] as Node[]) {
		const key   = property["key"] as Node | undefined;
		const value = property["value"] as Node | undefined;
		if (property.type !== "Property" || property["computed"] === true || key === undefined || value?.type !== "ArrowFunctionExpression") {
			return [];
		}
		const body = value["body"] as Node;
		if ((value["params"] as Node[]).length > 0 || body.type !== "Identifier") {
			return [];
		}
		const name = key.type === "Identifier" ? key["name"] : key["value"];
		if (typeof name !== "string") {
			return [];
		}
		out.push([body.start, name]);
	}
	return out;
}

/**
 * Throws on constructs that would make renaming unsound or that eslint-scope
 * doesn't model: `with`, direct `eval`, (in sloppy code, where Annex B hoists
 * them) plain function declarations nested in blocks, a shorthand
 * `{__proto__}`, which would set the prototype once written out, and static
 * imports and exports, which share names with other modules, except for
 * exports that only list the module's own bindings, as in
 * `export {a as b, c}`, which renaming can keep exporting under the same
 * names: as `export {x as b, y as c}`.
 * @param program the syntax tree
 * @param source_type how the host runs the file
 * @param label for error messages
 * @returns the shorthand properties, shorthand export specifiers, and exports found
 */
function inspect_program(program: Program, source_type: SourceType, label: string): Findings {
	const shorthand_starts = new Set<number>();
	const exports: [number, string][] = [];
	const shorthand_export_starts = new Set<number>();
	// Entries are [node, where it is]
	const stack: [Node, "in_body" | "body" | "other"][] = [[program as unknown as Node, "other"]];
	while (stack.length > 0) {
		const [node, place] = stack.pop()!;
		A.neq(node.type, "WithStatement", () => `${label}: \`with\` at ${node.start}`);
		if (node.type === "ExportNamedDeclaration" && node["declaration"] === null && node["source"] === null) {
			for (const specifier of node["specifiers"] as Node[]) {
				const local    = specifier["local"] as Node;
				const exported = specifier["exported"] as Node;
				A.eq(local.type, "Identifier", () => `${label}: export of a ${local.type} at ${local.start}`);
				const name = exported.type === "Identifier" ? exported["name"] : exported["value"];
				A.eq(typeof name, "string", () => `${label}: export under a ${exported.type} at ${exported.start}`);
				exports.push([local.start, name as string]);
				// Unlike `export {a as a}`, `export {a}` has one token for both names.
				if (exported.start === local.start) {
					shorthand_export_starts.add(local.start);
				}
			}
		} else {
			A(!MODULE_DECLARATIONS.has(node.type), () => `${label}: ${node.type} at ${node.start}`);
		}
		if (node.type === "CallExpression") {
			const callee = node["callee"] as Node;
			A(!(callee.type === "Identifier" && callee["name"] === "eval"), () => `${label}: direct eval at ${node.start}`);
			// The bundler's export helper: X(namespace, {name: () => binding, ...})
			const args = node["arguments"] as Node[];
			if (args.length === 2 && args[0]!.type === "Identifier") {
				exports.push(...export_getters(args[1]!));
			}
		}
		if (node.type === "Property" && node["shorthand"] === true) {
			A.neq((node["key"] as Node)["name"], "__proto__", () => `${label}: shorthand __proto__ at ${node.start}`);
			shorthand_starts.add(node.start);
		}
		// Annex B hoists only plain functions, not async or generator ones.
		if (node.type === "FunctionDeclaration" && source_type === "commonjs" && node["async"] !== true && node["generator"] !== true) {
			A.eq(place, "in_body", () => `${label}: function declaration nested in a block at ${node.start}`);
		}
		// Statements directly in the program, or in a function's body block
		const statements = node.type === "Program" || place === "body";
		const body = node.type.includes("Function") && (node["body"] as Node).type === "BlockStatement" ? node["body"] : undefined;
		for (const child of children(node).toReversed()) {
			stack.push([child, statements ? "in_body" : child === body ? "body" : "other"]);
		}
	}
	return { shorthand_starts, exports, shorthand_export_starts };
}

/**
 * @param variable an eslint-scope variable with at least one definition
 * @param label for error messages
 * @returns how it is declared
 */
function binding_kind(variable: Variable, label: string): BindingKind {
	const def = variable.defs[0]!;
	switch (def.type) {
		case "FunctionName":
			return "function";
		case "ClassName":
			return "class";
		case "Parameter":
			return "param";
		case "CatchClause":
			return "catch";
		case "Variable": {
			const kind = (def.parent as { kind: string }).kind;
			A(kind === "var" || kind === "let" || kind === "const", () => `${label}: ${variable.name} declared with ${kind}`);
			return kind;
		}
		default:
			throw new Error(`${label}: ${variable.name} has a definition of type ${def.type}`);
	}
}

/**
 * @param program the syntax tree
 * @returns the file's units: its top-level statements, with each top-level
 * variable declaration split into its declarators
 */
function top_level_units(program: Program): Unit[] {
	const units: Unit[] = [];
	for (const statement of program.body) {
		if (statement.type === "VariableDeclaration") {
			for (const declarator of statement.declarations) {
				units.push({ start: declarator.start, end: declarator.end, prefix: statement.kind });
			}
		} else {
			units.push({ start: statement.start, end: statement.end, prefix: "" });
		}
	}
	return units;
}

/**
 * Makes each scope between a `var` declaration and the scope it hoists to
 * count the var as an outer binding that the scope refers to, so that no
 * binding of that scope takes the var's name: `{ let v; var v; }` is an error.
 * @param scopes the variables' scopes, each with its outer_refs, which this extends
 * @param bindings their bindings
 */
function reserve_hoisted_names(scopes: Scope[], bindings: readonly Binding[]): void {
	const child_scopes: number[][] = scopes.map(() => []);
	scopes.forEach((scope, i) => {
		if (scope.parent !== -1) {
			// In order of position, as eslint-scope makes scopes in source order.
			child_scopes[scope.parent]!.push(i);
		}
	});
	/** The child of `scope` whose range holds `position`, or -1 */
	const child_at = (scope: number, position: number): number => {
		const list = child_scopes[scope]!;
		let low = 0;
		let high = list.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if (scopes[list[mid]!]!.start <= position) {
				low = mid + 1;
			} else {
				high = mid;
			}
		}
		const candidate = list[low - 1];
		return candidate !== undefined && position < scopes[candidate]!.end ? candidate : -1;
	};
	bindings.forEach((binding, id) => {
		if (binding.kind !== "var") {
			return;
		}
		for (const start of binding.starts) {
			for (let scope = child_at(binding.scope, start); scope !== -1; scope = child_at(scope, start)) {
				const refs = scopes[scope]!.outer_refs;
				if (!refs.includes(id)) {
					refs.push(id);
				}
			}
		}
	});
}

/**
 * Adds each class body as a scope, holding the class's private names as
 * bindings. A private name refers to the innermost enclosing class that
 * declares it.
 * @param program the syntax tree
 * @param scopes the variables' scopes, to which this appends
 * @param bindings the variables' bindings, to which this appends
 * @param label for error messages
 */
function add_private_names(program: Program, scopes: Scope[], bindings: Binding[], label: string): void {
	const first = scopes.length;
	/** For each class body, by scope index, its private names' bindings by name. */
	const declared = new Map<number, Map<string, number>>();
	/** Private name uses: [name, offset after the "#", innermost class body]. */
	const uses: [string, number, number][] = [];
	// Entries are [node, index of the innermost class body's scope holding it, or -1]
	const stack: [Node, number][] = [[program as unknown as Node, -1]];
	while (stack.length > 0) {
		const [node, outer] = stack.pop()!;
		let inner = outer;
		if (node.type === "ClassBody") {
			inner = scopes.length;
			scopes.push({ parent: outer, start: node.start, end: node.end, bindings: [], outer_refs: [], free_names: [] });
			const names = new Map<string, number>();
			declared.set(inner, names);
			for (const element of node["body"] as Node[]) {
				const key = element["key"] as Node | undefined;
				if (key?.type !== "PrivateIdentifier") {
					continue;
				}
				const name = key["name"] as string;
				let id = names.get(name);
				if (id === undefined) {
					// e.g. a getter and setter pair share one name
					id = bindings.length;
					bindings.push({ kind: "private", scope: inner, name, declared_at: key.start + 1, starts: [] });
					scopes[inner]!.bindings.push(id);
					names.set(name, id);
				}
				bindings[id]!.starts.push(key.start + 1);
			}
		} else if (node.type === "MemberExpression" || (node.type === "BinaryExpression" && node["operator"] === "in")) {
			const name_node = node[node.type === "MemberExpression" ? "property" : "left"] as Node;
			if (name_node.type === "PrivateIdentifier") {
				uses.push([name_node["name"] as string, name_node.start + 1, outer]);
			}
		}
		for (const child of children(node).toReversed()) {
			stack.push([child, inner]);
		}
	}
	for (const [name, start, from] of uses) {
		let scope = from;
		while (scope !== -1 && !declared.get(scope)!.has(name)) {
			// Code in a nested class body refers to an outer class's name.
			const binding_scope = scopes[scope]!;
			scope = binding_scope.parent;
		}
		A.neq(scope, -1, () => `${label}: #${name} at ${start} is in no class that declares it`);
		const id = declared.get(scope)!.get(name)!;
		bindings[id]!.starts.push(start);
		for (let inner = from; inner !== scope; inner = scopes[inner]!.parent) {
			if (!scopes[inner]!.outer_refs.includes(id)) {
				scopes[inner]!.outer_refs.push(id);
			}
		}
	}
	for (let i = first; i < scopes.length; i++) {
		scopes[i]!.outer_refs.sort((a, b) => a - b);
	}
}

/**
 * @param code source text of a whole bundle
 * @param source_type how the host runs the file
 * @param label for error messages, e.g. the file's path
 * @param program its syntax tree, if parse() made it already; analyzing
 * doesn't change it
 * @returns its scopes and bindings, and what renaming them must take care of
 */
export function analyze(code: string, source_type: SourceType, label: string, program: Program = parse(code, source_type, label)): Analysis {
	A.eq(program.end, code.length, () => `${label}: the syntax tree is of other code`);
	const { shorthand_starts, exports, shorthand_export_starts } = inspect_program(program, source_type, label);
	const manager = analyze_scopes(program as never, {
		ecmaVersion:      2025,
		sourceType:       source_type,
		childVisitorKeys: visitorKeys,
	});

	const scope_index = new Map<EslintScope, number>(manager.scopes.map((scope, i) => [scope, i]));
	const bindings: Binding[] = [];
	const binding_of_variable   = new Map<Variable, number>();
	const binding_of_identifier = new Map<unknown, number>();
	const scopes: Scope[] = manager.scopes.map((scope, i) => {
		const own: number[] = [];
		for (const variable of scope.variables) {
			if (variable.defs.length === 0) {
				// e.g. a function's implicit `arguments`
				continue;
			}
			A.neq(scope.type, "global", () => `${label}: ${variable.name} is declared in the global scope`);
			// A class declaration's name is two variables (one outside the
			// class, one inside) declared by the same identifier, so that it
			// is one binding.
			let id = variable.defs.map((def) => binding_of_identifier.get(def.name)).find((found) => found !== undefined);
			if (id === undefined) {
				id = bindings.length;
				const declared_at = Math.min(...variable.defs.map((def) => (def.name as unknown as Node).start));
				bindings.push({ kind: binding_kind(variable, label), scope: i, name: variable.name, declared_at, starts: [] });
				own.push(id);
			}
			const binding = bindings[id]!;
			A.eq(binding.name, variable.name, () => `${label}: one identifier declares ${binding.name} and ${variable.name}`);
			// A declared `arguments` would be the implicit one, which has no definition.
			A.neq(variable.name, "arguments", () => `${label}: \`arguments\` declared at ${binding.declared_at}`);
			binding_of_variable.set(variable, id);
			for (const def of variable.defs) {
				binding_of_identifier.set(def.name, id);
				binding.starts.push((def.name as unknown as Node).start);
			}
			for (const reference of variable.references) {
				binding.starts.push((reference.identifier as unknown as Node).start);
			}
		}
		const parent = scope.upper === null ? -1 : scope_index.get(scope.upper)!;
		const block = scope.block as unknown as Node;
		return { parent, start: block.start, end: block.end, bindings: own, outer_refs: [], free_names: [] };
	});
	const top_scope = scopes.findIndex((scope) => scope.parent === 0);
	A.eq(scopes.filter((scope) => scope.parent === 0).length, 1, () => `${label}: expected one scope inside the global scope`);
	const fixed = new Set(source_type === "commonjs" ? scopes[top_scope]!.bindings.filter((id) => COMMONJS_WRAPPER_PARAMETERS.has(bindings[id]!.name)) : []);
	manager.scopes.forEach((scope, i) => {
		const outer = new Set<number>();
		const free  = new Set<string>();
		for (const reference of scope.through) {
			// A function's implicit `arguments` has no definition, and no
			// binding, so that it is never renamed, like a global.
			if (reference.resolved === null || reference.resolved.defs.length === 0) {
				free.add(reference.identifier.name);
			} else {
				outer.add(binding_of_variable.get(reference.resolved)!);
			}
		}
		scopes[i]!.outer_refs = [...outer].toSorted((a, b) => a - b);
		scopes[i]!.free_names = [...free].toSorted();
	});
	reserve_hoisted_names(scopes, bindings);

	add_private_names(program, scopes, bindings, label);

	const occurrences: [number, number][] = [];
	bindings.forEach((binding, id) => {
		binding.starts = [...new Set(binding.starts)].toSorted((a, b) => a - b);
		for (const start of binding.starts) {
			A.eq(code.slice(start, start + binding.name.length), binding.name, () => `${label}: ${binding.name} is not at ${start}`);
			occurrences.push([start, id]);
		}
	});
	occurrences.sort((a, b) => a[0] - b[0]);
	for (let i = 1; i < occurrences.length; i++) {
		A.lt(occurrences[i - 1]![0], occurrences[i]![0], () => `${label}: two bindings are named at ${occurrences[i]![0]}`);
	}

	const analysis: Analysis = {
		code,
		source_type,
		scopes,
		bindings,
		occurrence_starts:   Int32Array.from(occurrences, ([start]) => start),
		occurrence_bindings: Int32Array.from(occurrences, ([, id]) => id),
		shorthand_starts,
		shorthand_export_starts,
		top_scope,
		units:        top_level_units(program),
		export_names: new Map(),
		fixed,
	};
	for (const [start, name] of exports) {
		const id = binding_at(analysis, start);
		if (id !== -1 && !analysis.export_names.has(id)) {
			analysis.export_names.set(id, name);
		}
	}
	return analysis;
}

/**
 * @param analysis a file's analysis
 * @param start an offset in its source
 * @returns the binding that an identifier token starting there names, or -1
 */
export function binding_at(analysis: Pick<Analysis, "occurrence_starts" | "occurrence_bindings">, start: number): number {
	const starts = analysis.occurrence_starts;
	let low = 0;
	let high = starts.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (starts[mid]! < start) {
			low = mid + 1;
		} else {
			high = mid;
		}
	}
	return starts[low] === start ? analysis.occurrence_bindings[low]! : -1;
}

/**
 * @param name a candidate binding name
 * @returns whether it is spelled like an identifier (in ASCII)
 */
export function is_identifier(name: string): boolean {
	return /^[A-Za-z_$][\w$]*$/.test(name);
}

/**
 * @param name a candidate binding name
 * @returns whether it may name a binding
 */
export function is_usable_name(name: string): boolean {
	return is_identifier(name) && !UNUSABLE_NAMES.has(name);
}

/**
 * Picks a name for every binding, as close to the wanted one as renaming
 * allows: a binding whose wanted name would clash with a name visible where
 * the binding is visible gets a numbered variant instead, e.g. "parse_2".
 * A binding whose name is not kept also avoids the names of the bindings of
 * every enclosing scope, so that it doesn't shadow them.
 * Scopes are visited outer first, and within a scope, fixed bindings (see
 * Analysis.fixed) go first, with their own names; then bindings whose name
 * is kept, so that they keep the name if they can; and then the rest in
 * order, so that the earlier one gets the wanted name.
 * @param analysis a file's analysis
 * @param wanted for each binding, a usable name
 * @param kept for each binding, whether `wanted` is a name it had before
 * @returns for each binding, its name
 */
export function resolve_names(analysis: Analysis, wanted: readonly string[], kept: readonly boolean[]): string[] {
	A.eq(wanted.length, analysis.bindings.length);
	A.eq(kept.length, analysis.bindings.length);
	const names: (string | undefined)[] = Array.from({ length: wanted.length });
	/** For each scope visited, the names of its bindings. */
	const scope_names: Set<string>[] = [];
	const shadows = (scope: number, name: string): boolean => {
		for (let outer = analysis.scopes[scope]!.parent; outer !== -1; outer = analysis.scopes[outer]!.parent) {
			if (scope_names[outer]!.has(name)) {
				return true;
			}
		}
		return false;
	};
	analysis.scopes.forEach((scope, s) => {
		// A binding may not take a name that code in its scope already
		// means as something else: a global, or a binding from outside.
		const taken = new Set(scope.free_names);
		for (const id of scope.outer_refs) {
			A(names[id] !== undefined, () => `binding ${id} referenced before its scope was visited`);
			taken.add(names[id]);
		}
		const own = new Set<string>();
		for (const id of scope.bindings.filter((binding) => analysis.fixed.has(binding))) {
			names[id] = analysis.bindings[id]!.name;
			own.add(names[id]);
		}
		const rest = scope.bindings.filter((binding) => !analysis.fixed.has(binding));
		for (const id of [...rest.filter((binding) => kept[binding]), ...rest.filter((binding) => !kept[binding])]) {
			const base = wanted[id]!;
			A(is_usable_name(base), () => `unusable name ${JSON.stringify(base)}`);
			let name = base;
			for (let n = 2; taken.has(name) || own.has(name) || (!kept[id] && shadows(s, name)); n++) {
				name = `${base}_${n}`;
			}
			names[id] = name;
			own.add(name);
		}
		scope_names[s] = own;
	});
	return names as string[];
}

/**
 * @param analysis a file's analysis
 * @param names for each binding, its new name, as from resolve_names
 * @returns the source with each binding renamed and nothing else changed
 */
export function rename(analysis: Renamable, names: readonly string[]): string {
	A.eq(names.length, analysis.bindings.length);
	const { code, occurrence_starts, occurrence_bindings, bindings, shorthand_starts, shorthand_export_starts } = analysis;
	const parts: string[] = [];
	let at = 0;
	for (let i = 0; i < occurrence_starts.length; i++) {
		const start = occurrence_starts[i]!;
		const id    = occurrence_bindings[i]!;
		const old   = bindings[id]!.name;
		const name  = names[id]!;
		parts.push(code.slice(at, start), shorthand_starts.has(start) ? `${old}: ${name}` : shorthand_export_starts.has(start) ? `${name} as ${old}` : name);
		at = start + old.length;
	}
	parts.push(code.slice(at));
	return parts.join("");
}

/**
 * @param parent a node
 * @param key the key under which the parent holds an Identifier
 * @returns whether that Identifier is a property name, label, or name that
 * a module exports something as, compared by its name, rather than a
 * reference to a binding or global
 */
function is_name_position(parent: Node | null, key: string): boolean {
	if (parent === null) {
		return false;
	}
	switch (parent.type) {
		case "Property":
		case "MethodDefinition":
		case "PropertyDefinition":
		case "AccessorProperty":
			return key === "key" && parent["computed"] !== true;
		case "MemberExpression":
			return key === "property" && parent["computed"] !== true;
		case "LabeledStatement":
		case "BreakStatement":
		case "ContinueStatement":
			return key === "label";
		case "ExportSpecifier":
			return key === "exported";
		case "MetaProperty":
			return true;
		default:
			return false;
	}
}

/**
 * @param node a node
 * @returns the node's keys that hold neither children nor layout
 */
function scalar_keys(node: Node): string[] {
	const child_keys = new Set(visitorKeys[node.type]);
	return Object.keys(node).filter((key) => !child_keys.has(key) && !LAYOUT_KEYS.has(key) && key !== "type" && key !== "name");
}

/**
 * @param a a scalar property value of an original node
 * @param b the same property of the corresponding renamed node
 * @returns whether they mean the same
 */
function same_scalar(a: unknown, b: unknown): boolean {
	if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
		// e.g. a regex literal's {pattern, flags}, a template element's {raw, cooked}
		return JSON.stringify(a) === JSON.stringify(b);
	}
	return Object.is(a, b);
}

/**
 * @param node a LogicalExpression
 * @returns its operands, left to right, with operands that are themselves
 * LogicalExpressions of the same operator replaced by their operands
 */
function logical_operands(node: Node): Node[] {
	const operator = node["operator"];
	const operands: Node[] = [];
	const stack: Node[] = [node];
	while (stack.length > 0) {
		const top = stack.pop()!;
		if (top.type === "LogicalExpression" && top["operator"] === operator) {
			stack.push(top["right"] as Node, top["left"] as Node);
		} else {
			operands.push(top);
		}
	}
	return operands;
}

/**
 * Throws unless `renamed` is `original` with only its bindings renamed (and
 * any layout changed): the same syntax tree apart from binding names and
 * literal spellings, and each identifier naming the corresponding binding,
 * or, for a global, the same global.
 * @param original the original file's analysis
 * @param renamed_code the renamed (and maybe reformatted) source
 * @param names for each binding of the original, the name it should have
 * @param label for error messages
 */
export function verify_renaming(original: Renamable, renamed_code: string, names: readonly string[], label: string): void {
	const b_program = parse(renamed_code, original.source_type, `${label} (renamed)`);
	const renamed   = analyze(renamed_code, original.source_type, `${label} (renamed)`, b_program);
	A.eq(renamed.bindings.length, original.bindings.length, () => `${label}: binding count changed`);
	const a_program = parse(original.code, original.source_type, label);
	// For each binding of the original, the binding of the renamed file that it became.
	const became = new Int32Array(original.bindings.length).fill(-1);
	const stack: [Node, Node, Node | null, string][] = [[a_program as unknown as Node, b_program as unknown as Node, null, ""]];
	while (stack.length > 0) {
		const [a, b, parent, key] = stack.pop()!;
		const where = () => `${label}: at original offset ${a.start} (${a.type})`;
		A.eq(b.type, a.type, where);
		for (const scalar of scalar_keys(a)) {
			A(same_scalar(a[scalar], b[scalar]), () => `${where()}: ${scalar} differs: ${JSON.stringify(a[scalar])} vs ${JSON.stringify(b[scalar])}`);
		}
		if (a.type === "Identifier" || a.type === "PrivateIdentifier") {
			// A private name's binding is named after its "#".
			const skip    = a.type === "PrivateIdentifier" ? 1 : 0;
			const by_name = a.type === "Identifier" && is_name_position(parent, key);
			const a_id = by_name ? -1 : binding_at(original, a.start + skip);
			const b_id = by_name ? -1 : binding_at(renamed, b.start + skip);
			if (a_id === -1) {
				A.eq(b_id, -1, () => `${where()}: ${String(b["name"])} became a binding`);
				A.eq(b["name"], a["name"], where);
			} else {
				A.neq(b_id, -1, () => `${where()}: ${String(a["name"])} stopped naming a binding`);
				if (became[a_id] === -1) {
					became[a_id] = b_id;
				}
				A.eq(became[a_id], b_id, () => `${where()}: ${String(a["name"])} names a different binding`);
				A.eq(b["name"], names[a_id], where);
			}
		}
		if (a.type === "LogicalExpression") {
			// The formatter turns `a && (b && c)` into the equivalent `a && b && c`.
			const a_operands = logical_operands(a);
			const b_operands = logical_operands(b);
			A.eq(b_operands.length, a_operands.length, () => `${where()}: operand count differs`);
			for (let i = a_operands.length - 1; i >= 0; i--) {
				stack.push([a_operands[i]!, b_operands[i]!, a, "operand"]);
			}
			continue;
		}
		for (const child_key of visitorKeys[a.type]!) {
			const a_value = a[child_key];
			const b_value = b[child_key];
			if (Array.isArray(a_value)) {
				A(Array.isArray(b_value), where);
				A.eq((b_value as unknown[]).length, a_value.length, () => `${where()}: ${child_key} length differs`);
				for (let i = a_value.length - 1; i >= 0; i--) {
					const a_child = a_value[i] as Node | null;
					const b_child = (b_value as (Node | null)[])[i]!;
					A.eq(a_child === null, b_child === null, where);
					if (a_child !== null) {
						stack.push([a_child, b_child, a, child_key]);
					}
				}
			} else {
				A.eq(a_value == null, b_value == null, () => `${where()}: ${child_key} presence differs`);
				if (a_value != null) {
					stack.push([a_value as Node, b_value as Node, a, child_key]);
				}
			}
		}
	}
	// The bindings must correspond one to one, not two to one.
	A.eq(new Set(became).size, original.bindings.length, () => `${label}: bindings merged or unreferenced`);
}
