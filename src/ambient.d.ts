/**
 * Minimal ambient declarations for Node/Bun built-ins so `tsc --noEmit --strict`
 * and LSP diagnostics verify cleanly with zero external npm dependencies.
 */

declare const process: {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly pid: number;
};

type TimerHandle = object | number;
declare function setTimeout(callback: () => void, ms?: number): TimerHandle;
declare function clearTimeout(handle: TimerHandle | undefined): void;

declare module "node:fs" {
	export interface Stats {
		isDirectory(): boolean;
		isFile(): boolean;
		isSymbolicLink(): boolean;
		readonly mode: number;
		readonly size: number;
	}
	export function existsSync(path: string): boolean;
	export function readFileSync(path: string, encoding: "utf8"): string;
	export function writeFileSync(
		path: string,
		data: string,
		options?: "utf8" | { encoding?: "utf8"; mode?: number },
	): void;
	export function appendFileSync(
		path: string,
		data: string,
		options?: "utf8" | { encoding?: "utf8"; mode?: number },
	): void;
	export function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
	export function readdirSync(path: string): string[];
	export function statSync(path: string): Stats;
	export function lstatSync(path: string): Stats;
	export function chmodSync(path: string, mode: number): void;
	export function renameSync(oldPath: string, newPath: string): void;
	export function symlinkSync(target: string, path: string): void;
	export function unlinkSync(path: string): void;
	export function mkdtempSync(prefix: string): string;
	export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
}

declare module "node:os" {
	export function homedir(): string;
	export function tmpdir(): string;
}

declare module "node:path" {
	export function join(...paths: string[]): string;
	export function dirname(path: string): string;
}

declare module "bun:test" {
	export function describe(name: string, fn: () => void): void;
	export function test(name: string, fn: () => void | Promise<void>): void;
	export interface Matchers<T> {
		readonly not: Matchers<T>;
		toBe(expected: T): void;
		toEqual(expected: unknown): void;
		toBeGreaterThan(expected: number): void;
		toBeGreaterThanOrEqual(expected: number): void;
		toBeLessThan(expected: number): void;
		toBeLessThanOrEqual(expected: number): void;
		toContain(expected: string): void;
	}
	export function expect<T>(actual: T): Matchers<T>;
}
