import { describe, expect, test } from "vitest";
import { analyze, format_code, rename, resolve_names, verify_renaming } from "./deminify.ts";
import type { Analysis, SourceType } from "./deminify.ts";

/**
 * @param code a program
 * @param source_type how the host runs it
 * @param wanted for each binding, by its name in the code, the name it should get
 * @param kept names of bindings whose wanted name they had before
 * @returns the resolved names by original name, and the renamed, formatted,
 * verified program
 */
async function renamed(code: string, source_type: SourceType, wanted: Record<string, string>, kept: string[] = []): Promise<{ names: Map<string, string>, output: string }> {
	const analysis = analyze(code, source_type, "test.js");
	const names = resolve_names(
		analysis,
		analysis.bindings.map((binding) => wanted[binding.name] ?? binding.name),
		analysis.bindings.map((binding) => kept.includes(binding.name)),
	);
	const output = await format_code(rename(analysis, names), "test.js");
	verify_renaming(analysis, output, names, "test.js");
	return { names: new Map(analysis.bindings.map((binding, id) => [binding.name, names[id]!])), output };
}

/**
 * @param code a program
 * @param source_type how the host runs it
 * @returns its analysis
 */
function analysis_of(code: string, source_type: SourceType = "commonjs"): Analysis {
	return analyze(code, source_type, "test.js");
}

describe("renaming", () => {
	test("renames declarations and references alike", async () => {
		const { output } = await renamed("function f(a){return a+1}var b=f(2);", "commonjs", { f: "increment", a: "value", b: "three" });
		expect(output).toContain("function increment(value)");
		expect(output).toContain("var three = increment(2)");
	});

	test("keeps a class's name one binding, inside the class and out", async () => {
		const { output } = await renamed("class A{m(){return A}}new A;", "module", { A: "Widget" });
		expect(output).toContain("class Widget");
		expect(output).toContain("return Widget");
		expect(output).toContain("new Widget()");
	});

	test("renames private names, with a nested class's own shadowing them", async () => {
		const code = "class A{#x=1;m(){return class{#x=2;n(){return this.#x}}}get(){return this.#x}}";
		const analysis = analysis_of(code, "module");
		expect(analysis.bindings.filter((binding) => binding.kind === "private")).toHaveLength(2);
		const { output } = await renamed(code, "module", { x: "count" });
		expect(output.match(/#count\b/g)).toHaveLength(2);
		expect(output.match(/#count_2\b/g)).toHaveLength(2);
	});

	test("renames an exported binding, keeping the name it is exported as", async () => {
		const code = "function a(){return 1}var b=a();export{a as one,b as \"two\"};";
		expect([...analysis_of(code, "module").export_names.values()]).toEqual(["one", "two"]);
		const { output } = await renamed(code, "module", { a: "get_one", b: "result" });
		expect(output).toContain("export { get_one as one, result as \"two\" }");
	});

	test("writes out the exported name of an export specifier without `as`", async () => {
		const { output } = await renamed("var a=1;var b=a;export{a,b as c};", "module", { a: "alpha", b: "beta" });
		expect(output).toContain("export { alpha as a, beta as c }");
	});

	test("writes out the key of a shorthand property", async () => {
		const { output } = await renamed("var a=1;var o={a};var{a:c}=o;", "commonjs", { a: "alpha", c: "gamma" });
		expect(output).toContain("{ a: alpha }");
	});

	test("numbers a name that a global in the scope already has", async () => {
		const { names } = await renamed("function f(a){return window.x+a}", "commonjs", { a: "window" });
		expect(names.get("a")).toBe("window_2");
	});

	test("doesn't let a new name shadow an enclosing binding", async () => {
		const { names } = await renamed("function f(a){return function(b){return b}}", "commonjs", { a: "value", b: "value" });
		expect(names.get("a")).toBe("value");
		expect(names.get("b")).toBe("value_2");
	});

	test("lets a kept name keep shadowing an enclosing binding the scope doesn't use", async () => {
		const { names } = await renamed("function f(a){return function(b){return b}}", "commonjs", { a: "value", b: "value" }, ["b"]);
		expect(names.get("b")).toBe("value");
	});

	test("doesn't give a block's let the name of a var declared in the block", async () => {
		// `{ let v; var v; }` is a syntax error.
		const { names } = await renamed("function f(){{let a=1;var b;g(a)}return b}", "commonjs", { a: "v", b: "v" }, ["a"]);
		expect(names.get("a")).not.toBe(names.get("b"));
	});

	test("keeps the name of a top-level var that is a CommonJS wrapper parameter", async () => {
		const { names } = await renamed("var __dirname=f(__dirname),a=__dirname;", "commonjs", { __dirname: "directory", a: "base" });
		expect(names.get("__dirname")).toBe("__dirname");
		expect(names.get("a")).toBe("base");
	});

	test("accepts the formatter's flattening of nested logical expressions", async () => {
		const { output } = await renamed("function f(a,b,c){return a&&(b&&c)}", "commonjs", {});
		expect(output).toContain("return a && b && c;");
	});
});

describe("verification", () => {
	test("rejects swapped names", async () => {
		const code = "function f(a,b){return a-b}";
		const analysis = analysis_of(code);
		const names = analysis.bindings.map((binding) => binding.name);
		const swapped = await format_code("function f(b,a){return a-b}", "test.js");
		expect(() => verify_renaming(analysis, swapped, names, "test.js")).toThrow(/at original offset/);
	});

	test("rejects a renaming that captures a global", async () => {
		const code = "function f(a){return x+a}";
		const analysis = analysis_of(code);
		const names = analysis.bindings.map((binding) => binding.name === "a" ? "x" : binding.name);
		expect(() => verify_renaming(analysis, rename(analysis, names), names, "test.js")).toThrow(/became a binding/);
	});

	test("rejects a changed export name", async () => {
		const analysis = analysis_of("var a=1;export{a};", "module");
		expect(() => verify_renaming(analysis, "var b = 1;\nexport { b };\n", ["b"], "test.js")).toThrow(/at original offset/);
	});

	test("rejects a changed string", async () => {
		const analysis = analysis_of("var a=\"one\";");
		expect(() => verify_renaming(analysis, "var a = \"two\";", ["a"], "test.js")).toThrow(/value differs/);
	});
});

describe("refusals", () => {
	test.each([
		["with", "with(o){x}", /`with`/],
		["direct eval", "function f(a){return eval(\"a\")}", /direct eval/],
		["a sloppy block function", "if(x){function f(){}}", /nested in a block/],
		["a shorthand __proto__", "var __proto__=1;var o={__proto__};", /shorthand __proto__/],
		["a declared arguments", "function f(){var arguments;return arguments}", /`arguments` declared/],
	])("refuses %s", (_, code, message) => {
		expect(() => analysis_of(code)).toThrow(message);
	});

	test.each([
		["an exported declaration", "export const a=1;", /ExportNamedDeclaration/],
		["a re-export", "export{a}from\"./b.js\";", /ExportNamedDeclaration/],
		["an `export default` declaration", "var a=1;export default a;", /ExportDefaultDeclaration/],
		["an `export *`", "export*from\"./b.js\";", /ExportAllDeclaration/],
		["a static import", "import{a}from\"./b.js\";a();", /ImportDeclaration/],
	])("refuses %s in a module", (_, code, message) => {
		expect(() => analysis_of(code, "module")).toThrow(message);
	});

	test.each([
		["deeply nested code", `var a=${"[".repeat(3000)}1${"]".repeat(3000)};`],
		["a long statement list", `var a;${";".repeat(130000)}`],
	])("analyzes %s, which raw transfer can't parse", (_, code) => {
		expect(analysis_of(code).bindings).toHaveLength(1);
	});

	test("allows an async generator nested in a block of sloppy code", () => {
		expect(() => analysis_of("if(x){async function*f(){}}")).not.toThrow();
	});
});
