import { createHash } from "node:crypto";
import { type FileHandle, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { GitCommitPreview, GitCommitStatus, GitFileChange } from "@thinkrail/contracts";
import { CodedError } from "@thinkrail/shared/codedError";
import { loadWorkspaces } from "../persistence";
import {
	type GitResult,
	gitAsync,
	INDEX_WRITE_TIMEOUT_MS,
	nonInteractiveGitEnv,
	SLOW_GIT_TIMEOUT_MS,
	throwOnTimeout,
} from "./gitExec";

function readEnv(): Record<string, string | undefined> {
	return { ...nonInteractiveGitEnv(), GIT_OPTIONAL_LOCKS: "0" };
}
const writeTimeout = INDEX_WRITE_TIMEOUT_MS ?? Number.POSITIVE_INFINITY;

type State = GitCommitStatus & { head: string | null; raw: string; unmerged: boolean };
type Snapshot = State & {
	indexPath: string;
	index: Buffer | null;
	tree: string;
	baseTree: string;
	fingerprint: string;
};

function cwdFor(workspaceId: string): string {
	const workspace = loadWorkspaces().find((entry) => entry.id === workspaceId);
	if (!workspace) throw new Error(`Unknown workspace: ${workspaceId}`);
	return workspace.worktreePath;
}

function checked(result: GitResult, action: string): string {
	throwOnTimeout(result, action);
	if (!result.ok)
		throw new Error(`Could not ${action}: ${result.err || result.out || "git failed"}`);
	return result.out;
}

async function readGit(cwd: string, args: string[]): Promise<string> {
	return checked(
		await gitAsync(cwd, args, { env: readEnv(), raw: true, timeoutMs: SLOW_GIT_TIMEOUT_MS }),
		`run git ${args[0]}`,
	);
}

function changed(): never {
	throw new CodedError(
		"COMMIT_PREVIEW_CHANGED",
		"The commit preview changed. Review the changes again.",
	);
}

function fileStatus(xy: string): GitFileChange["status"] {
	if (xy.includes("U")) return "modified";
	if (xy.includes("R")) return "renamed";
	if (xy.includes("D")) return "deleted";
	if (xy.includes("A") || xy.includes("C")) return "added";
	return "modified";
}

function pathAfter(record: string, spaces: number): string {
	let offset = 0;
	for (let index = 0; index < spaces; index++) {
		const space = record.indexOf(" ", offset);
		if (space < 0) throw new Error("Invalid Git porcelain status");
		offset = space + 1;
	}
	return record.slice(offset);
}

async function stateAt(cwd: string): Promise<State> {
	const raw = await readGit(cwd, [
		"-c",
		"core.fsmonitor=false",
		"status",
		"--porcelain=v2",
		"--branch",
		"--untracked-files=all",
		"-z",
	]);
	let branch: string | undefined;
	let head: string | null | undefined;
	let unmerged = false;
	const changes = new Map<string, GitFileChange>();
	const records = raw.split("\0");
	for (let index = 0; index < records.length; index++) {
		const record = records[index] ?? "";
		if (record.startsWith("# branch.head ")) {
			const name = record.slice(14);
			branch = name === "(detached)" ? "HEAD" : name;
		} else if (record.startsWith("# branch.oid ")) {
			const oid = record.slice(13);
			if (oid !== "(initial)" && !/^[0-9a-f]{40,64}$/.test(oid))
				throw new Error("Invalid Git HEAD in porcelain status");
			head = oid === "(initial)" ? null : oid;
		} else if (record.startsWith("? ")) {
			const path = record.slice(2);
			changes.set(path, { path, status: changes.has(path) ? "modified" : "untracked" });
		} else if (/^[12u] /.test(record)) {
			const kind = record[0];
			const path = pathAfter(record, kind === "u" ? 10 : kind === "2" ? 9 : 8);
			unmerged ||= kind === "u";
			changes.set(path, { path, status: fileStatus(record.slice(2, 4)) });
			if (kind === "2") index++;
		} else if (record && !record.startsWith("# ")) {
			throw new Error("Invalid Git porcelain status");
		}
	}
	if (branch === undefined || head === undefined) throw new Error("Git did not report branch/HEAD");
	return { branch, head, raw, unmerged, changes: [...changes.values()] };
}

async function indexAt(path: string): Promise<Buffer | null> {
	try {
		return await readFile(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
}

function equalIndex(a: Buffer | null, b: Buffer | null): boolean {
	return a === null ? b === null : b !== null && a.equals(b);
}

function sameHead(a: State, b: State): boolean {
	return a.branch === b.branch && a.head === b.head;
}

async function snapshot(cwd: string): Promise<Snapshot> {
	const state = await stateAt(cwd);
	if (state.unmerged)
		throw new Error("Cannot commit with unmerged paths. Resolve the conflicts first.");
	const indexPath = resolve(
		cwd,
		(await readGit(cwd, ["rev-parse", "--git-path", "index"])).replace(/\n$/, ""),
	);
	const index = await indexAt(indexPath);
	const scratch = await mkdtemp(join(tmpdir(), "thinkrail-commit-"));
	const scratchIndex = join(scratch, "index");
	const env = { ...readEnv(), GIT_INDEX_FILE: scratchIndex };
	const scratchGit = async (args: string[], stdin?: string) =>
		checked(
			await gitAsync(cwd, args, {
				env,
				timeoutMs: writeTimeout,
				raw: true,
				...(stdin === undefined ? {} : { stdin: new Blob([stdin]) }),
			}),
			"snapshot all changes for commit",
		);
	try {
		if (index !== null) await writeFile(scratchIndex, index);
		const flags = await scratchGit(["ls-files", "-v", "-z"]);
		if (flags.split("\0").some((entry) => /^[a-zS] /.test(entry)))
			throw new Error(
				"Cannot preview a commit with skip-worktree or assume-unchanged index entries.",
			);
		const entries = await scratchGit(["ls-files", "--stage", "-z"]);
		await scratchGit(["read-tree", "--empty"]);
		const emptyTree = (await scratchGit(["write-tree"])).trim();
		if (entries) await scratchGit(["update-index", "-z", "--index-info"], entries);
		await scratchGit(["--literal-pathspecs", "-c", "core.fsmonitor=false", "add", "-A", "--", "."]);
		const tree = (await scratchGit(["write-tree"])).trim();
		const baseTree = state.head
			? (await readGit(cwd, ["rev-parse", "--verify", `${state.head}^{tree}`])).trim()
			: emptyTree;
		const after = await stateAt(cwd);
		if (after.raw !== state.raw || !equalIndex(index, await indexAt(indexPath))) changed();
		const fingerprint = createHash("sha256")
			.update(JSON.stringify([state.branch, state.head, state.raw, tree, index !== null]))
			.update(index ?? "")
			.digest("hex");
		return { ...state, indexPath, index, tree, baseTree, fingerprint };
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

export async function gitCommitStatus(workspaceId: string): Promise<GitCommitStatus> {
	const { branch, changes } = await stateAt(cwdFor(workspaceId));
	return { branch, changes };
}

export async function gitCommitPreview(workspaceId: string): Promise<GitCommitPreview> {
	const { branch, changes, fingerprint } = await snapshot(cwdFor(workspaceId));
	return { branch, changes, fingerprint };
}

export async function gitCommitMessageInput(
	workspaceId: string,
	fingerprint: string,
): Promise<{ branch: string; diff: string; subjects: string[]; files: string[] }> {
	const cwd = cwdFor(workspaceId);
	const preview = await snapshot(cwd);
	if (preview.fingerprint !== fingerprint) changed();
	const diff = await readGit(cwd, [
		"diff",
		"--no-ext-diff",
		"--no-textconv",
		"--no-color",
		"--end-of-options",
		preview.baseTree,
		preview.tree,
		"--",
	]);
	const subjects = preview.head
		? (await readGit(cwd, ["log", "-10", "--format=%s%x00", preview.head, "--"]))
				.split("\0")
				.map((subject) => subject.trim())
				.filter(Boolean)
		: [];
	return {
		branch: preview.branch,
		diff: diff.length > 24_000 ? `${diff.slice(0, 23_980)}\n… (truncated)` : diff,
		subjects,
		files: preview.changes.map((change) => change.path),
	};
}

function validateMessage(message: string): void {
	if (
		typeof message !== "string" ||
		!message.trim() ||
		Buffer.byteLength(message, "utf8") > 16_000 ||
		Array.from(message).some((character) => {
			const code = character.charCodeAt(0);
			return code === 127 || (code < 32 && code !== 9 && code !== 10 && code !== 13);
		}) ||
		Buffer.from(message, "utf8").toString("utf8") !== message
	) {
		throw new Error("Commit message must be nonblank valid text of at most 16000 UTF-8 bytes.");
	}
}

async function restoreIndex(
	cwd: string,
	before: Snapshot,
	ownedIndex: Buffer | null,
): Promise<void> {
	const lockPath = `${before.indexPath}.lock`;
	let lock: FileHandle;
	try {
		lock = await open(lockPath, "wx");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST") return;
		throw error;
	}
	let ownsLock = true;
	try {
		const state = await stateAt(cwd);
		if (!sameHead(before, state) || !equalIndex(ownedIndex, await indexAt(before.indexPath)))
			return;
		if (before.index === null) await rm(before.indexPath, { force: true });
		else {
			await lock.writeFile(before.index);
			await lock.close();
			await rename(lockPath, before.indexPath);
			ownsLock = false;
		}
	} finally {
		await lock.close();
		if (ownsLock) await rm(lockPath, { force: true });
	}
}

async function landedCommit(
	cwd: string,
	before: Snapshot,
	success: boolean,
): Promise<string | null> {
	const state = await stateAt(cwd);
	if (!state.head || state.head === before.head || state.branch !== before.branch) return null;
	const details = (await readGit(cwd, ["log", "-1", "--format=%P%x00%T", state.head, "--"]))
		.trim()
		.split("\0");
	if (details[0] !== (before.head ?? "")) return null;
	return success || details[1] === before.tree ? state.head : null;
}

export async function gitCommitAll(input: {
	workspaceId: string;
	fingerprint: string;
	message: string;
}): Promise<{ sha: string }> {
	validateMessage(input.message);
	const cwd = cwdFor(input.workspaceId);
	const before = await snapshot(cwd);
	if (before.fingerprint !== input.fingerprint) changed();
	if (before.tree === before.baseTree) throw new Error("There are no worktree changes to commit.");
	let ownedIndex = before.index;
	try {
		checked(
			await gitAsync(cwd, ["--literal-pathspecs", "add", "-A", "--", "."], {
				timeoutMs: writeTimeout,
			}),
			"stage all changes",
		);
		const stagedTree = (await readGit(cwd, ["write-tree"])).trim();
		if (stagedTree !== before.tree) changed();
		ownedIndex = await indexAt(before.indexPath);
		if (!sameHead(before, await stateAt(cwd))) changed();
		const committed = await gitAsync(cwd, ["commit", "--file=-"], {
			timeoutMs: writeTimeout,
			stdin: new Blob([input.message]),
		});
		const sha = await landedCommit(cwd, before, committed.ok);
		if (sha) return { sha };
		checked(committed, "commit all changes");
		throw new Error(
			"Git reported success but the new commit could not be identified. Inspect HEAD.",
		);
	} catch (error) {
		try {
			await restoreIndex(cwd, before, ownedIndex);
		} catch (restoreError) {
			const message = `${error instanceof Error ? error.message : error}; index restoration failed: ${restoreError instanceof Error ? restoreError.message : restoreError}`;
			if (error instanceof CodedError) throw new CodedError(error.code, message);
			throw new Error(message, { cause: error });
		}
		throw error;
	}
}
