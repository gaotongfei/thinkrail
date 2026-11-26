import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { gitCommitAll, gitCommitMessageInput, gitCommitPreview, gitCommitStatus } from "./index";

const posix = test.skipIf(process.platform === "win32");
const savedDataDir = process.env.THINKRAIL_DATA_DIR;
const savedPath = process.env.PATH;
let dataDir: string;
let repo: string;

function git(...args: string[]): string {
	const result = Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
	if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
	return new TextDecoder().decode(result.stdout).replace(/\n$/, "");
}

function put(path: string, content: string): void {
	writeFileSync(join(repo, path), content);
}

function index(): Buffer {
	return readFileSync(join(repo, ".git", "index"));
}

function seed(): void {
	put("README.md", "before\n");
	git("add", "-A");
	git("commit", "-m", "Initial fixture");
}

function hook(name: string, body: string): void {
	const hooks = join(dataDir, "hooks");
	mkdirSync(hooks, { recursive: true });
	git("config", "core.hooksPath", hooks);
	const path = join(hooks, name);
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o755);
}

function wrapGit(body: string): void {
	const executable = Bun.which("git");
	if (!executable) throw new Error("git not found");
	const bin = join(dataDir, "bin");
	mkdirSync(bin);
	const path = join(bin, "git");
	writeFileSync(
		path,
		`#!/bin/sh\nreal=${JSON.stringify(executable)}\n${body}\nexec "$real" "$@"\n`,
	);
	chmodSync(path, 0o755);
	process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;
}

beforeEach(() => {
	dataDir = mkdtempSync(join(tmpdir(), "thinkrail-manual-commit-test-"));
	process.env.THINKRAIL_DATA_DIR = dataDir;
	repo = join(dataDir, "repo");
	mkdirSync(repo);
	git("init", "-b", "main");
	git("config", "user.email", "fixture@thinkrail.test");
	git("config", "user.name", "Commit Fixture");
	git("config", "commit.gpgsign", "false");
	writeFileSync(
		join(dataDir, "workspaces.json"),
		JSON.stringify([
			{
				id: "w1",
				projectId: "p1",
				branch: "stored-stale-branch",
				worktreePath: repo,
				baseBranch: "main",
				createdAt: 1,
			},
		]),
	);
});

afterEach(() => {
	if (savedDataDir === undefined) delete process.env.THINKRAIL_DATA_DIR;
	else process.env.THINKRAIL_DATA_DIR = savedDataDir;
	if (savedPath === undefined) delete process.env.PATH;
	else process.env.PATH = savedPath;
	rmSync(dataDir, { recursive: true, force: true });
});

test("status is clean on an unborn or clean HEAD and reports the live branch", async () => {
	expect(await gitCommitStatus("w1")).toEqual({ branch: "main", changes: [] });
	seed();
	expect(await gitCommitStatus("w1")).toEqual({ branch: "main", changes: [] });
	git("switch", "-c", "actual");
	expect((await gitCommitStatus("w1")).branch).toBe("actual");
	git("checkout", "--detach");
	expect((await gitCommitStatus("w1")).branch).toBe("HEAD");
});

test("porcelain retains staged-only and staged/worktree reversals that a HEAD diff misses", async () => {
	seed();
	put("README.md", "staged\n");
	git("add", "README.md");
	expect((await gitCommitStatus("w1")).changes).toEqual([
		{ path: "README.md", status: "modified" },
	]);
	put("README.md", "before\n");
	expect(git("diff", "HEAD", "--")).toBe("");
	expect((await gitCommitStatus("w1")).changes).toEqual([
		{ path: "README.md", status: "modified" },
	]);
	const saved = index();
	const preview = await gitCommitPreview("w1");
	await expect(
		gitCommitAll({
			workspaceId: "w1",
			fingerprint: preview.fingerprint,
			message: "No empty commit",
		}),
	).rejects.toThrow("no worktree changes");
	expect(index()).toEqual(saved);
});

test("preview includes dirty, staged-only, deleted, renamed, and nonignored untracked paths", async () => {
	seed();
	put("delete.txt", "delete\n");
	put("rename.txt", "rename content\n");
	put("staged.txt", "old\n");
	put(".gitignore", "ignored.txt\n");
	git("add", "-A");
	git("commit", "-m", "Seed paths");
	put("README.md", "edited\n");
	put("staged.txt", "stage only\n");
	git("add", "staged.txt");
	rmSync(join(repo, "delete.txt"));
	git("mv", "rename.txt", "renamed.txt");
	put("new.txt", "new content\n");
	put("ignored.txt", "not committed\n");
	const preview = await gitCommitPreview("w1");
	expect(preview.changes).toEqual(
		expect.arrayContaining([
			{ path: "README.md", status: "modified" },
			{ path: "staged.txt", status: "modified" },
			{ path: "delete.txt", status: "deleted" },
			{ path: "renamed.txt", status: "renamed" },
			{ path: "new.txt", status: "untracked" },
		]),
	);
	expect(preview.changes).toHaveLength(5);
	const result = await gitCommitAll({
		workspaceId: "w1",
		fingerprint: preview.fingerprint,
		message: "Commit all paths",
	});
	expect(result.sha).toBe(git("rev-parse", "HEAD"));
	expect(git("show", "HEAD:new.txt")).toBe("new content");
	expect(git("status", "--porcelain")).toBe("");
});

posix(
	"literal magic, newline, and whitespace names survive status, rename, preview and commit",
	async () => {
		seed();
		put(" old\nname ", "rename content\n");
		git("add", "-A");
		git("commit", "-m", "Unusual tracked name");
		renameSync(join(repo, " old\nname "), join(repo, " new\nname "));
		git("add", "-A");
		put(":(top)*", "literal magic\n");
		put("other.txt", "not expanded\n");
		const preview = await gitCommitPreview("w1");
		expect(preview.changes).toEqual(
			expect.arrayContaining([
				{ path: " new\nname ", status: "renamed" },
				{ path: ":(top)*", status: "untracked" },
			]),
		);
		const message = await gitCommitMessageInput("w1", preview.fingerprint);
		expect(message.files).toContain(" new\nname ");
		expect(message.diff).toContain("+literal magic");
		await gitCommitAll({
			workspaceId: "w1",
			fingerprint: preview.fingerprint,
			message: "Literal names",
		});
		expect(git("show", "HEAD::(top)*")).toBe("literal magic");
		expect(git("status", "--porcelain")).toBe("");
	},
);

test("preview and message reads preserve real index bytes, intent-to-add, HEAD and reflog", async () => {
	seed();
	put("README.md", "partially staged\n");
	git("add", "README.md");
	put("README.md", "worktree content\n");
	put("intent.txt", "intent content\n");
	git("add", "-N", "intent.txt");
	const saved = index();
	const head = git("rev-parse", "HEAD");
	const reflog = readFileSync(join(repo, ".git", "logs", "HEAD"));
	const preview = await gitCommitPreview("w1");
	const message = await gitCommitMessageInput("w1", preview.fingerprint);
	expect(message.diff).toContain("+worktree content");
	expect(message.diff).toContain("+intent content");
	expect(message.diff).not.toContain("+partially staged");
	expect(message.subjects).toEqual(["Initial fixture"]);
	expect(index()).toEqual(saved);
	expect(git("rev-parse", "HEAD")).toBe(head);
	expect(readFileSync(join(repo, ".git", "logs", "HEAD"))).toEqual(reflog);
	expect(preview.fingerprint).toMatch(/^[a-f0-9]{64}$/);
	expect(Object.keys(preview).sort()).toEqual(["branch", "changes", "fingerprint"]);
});

test("first/root commit previews new-file content without creating a real index", async () => {
	put("first.txt", "first content\n");
	const indexPath = join(repo, ".git", "index");
	expect(existsSync(indexPath)).toBe(false);
	const preview = await gitCommitPreview("w1");
	expect(existsSync(indexPath)).toBe(false);
	const message = await gitCommitMessageInput("w1", preview.fingerprint);
	expect(message.diff).toContain("+first content");
	expect(message.subjects).toEqual([]);
	const { sha } = await gitCommitAll({
		workspaceId: "w1",
		fingerprint: preview.fingerprint,
		message: "First commit",
	});
	expect(git("rev-list", "--parents", "-1", "HEAD")).toBe(sha);
	expect(git("show", "HEAD:first.txt")).toBe("first content");
});

test("a detached HEAD commit remains detached", async () => {
	seed();
	git("checkout", "--detach");
	put("README.md", "detached content\n");
	const preview = await gitCommitPreview("w1");
	expect(preview.branch).toBe("HEAD");
	await gitCommitAll({
		workspaceId: "w1",
		fingerprint: preview.fingerprint,
		message: "Detached commit",
	});
	expect((await gitCommitStatus("w1")).branch).toBe("HEAD");
});

test("changed content with the same size and restored mtime invalidates preview before staging", async () => {
	seed();
	put("README.md", "first!\n");
	const preview = await gitCommitPreview("w1");
	const saved = index();
	const path = join(repo, "README.md");
	const stats = statSync(path);
	put("README.md", "second\n");
	utimesSync(path, stats.atime, stats.mtime);
	await expect(
		gitCommitAll({ workspaceId: "w1", fingerprint: preview.fingerprint, message: "Stale" }),
	).rejects.toMatchObject({ code: "COMMIT_PREVIEW_CHANGED" });
	await expect(gitCommitMessageInput("w1", preview.fingerprint)).rejects.toMatchObject({
		code: "COMMIT_PREVIEW_CHANGED",
	});
	expect(index()).toEqual(saved);
	expect(git("log", "-1", "--format=%s")).toBe("Initial fixture");
});

test("index-only staging changes invalidate a preview", async () => {
	seed();
	put("README.md", "edited\n");
	const preview = await gitCommitPreview("w1");
	git("add", "README.md");
	const saved = index();
	await expect(
		gitCommitAll({ workspaceId: "w1", fingerprint: preview.fingerprint, message: "Stale index" }),
	).rejects.toMatchObject({ code: "COMMIT_PREVIEW_CHANGED" });
	expect(index()).toEqual(saved);
});

test("branch or HEAD changes invalidate a preview", async () => {
	seed();
	put("README.md", "edited\n");
	const preview = await gitCommitPreview("w1");
	git("switch", "-c", "different");
	await expect(
		gitCommitAll({ workspaceId: "w1", fingerprint: preview.fingerprint, message: "Stale branch" }),
	).rejects.toMatchObject({ code: "COMMIT_PREVIEW_CHANGED" });
	const next = await gitCommitPreview("w1");
	git("commit", "--allow-empty", "-m", "External head change");
	await expect(
		gitCommitAll({ workspaceId: "w1", fingerprint: next.fingerprint, message: "Stale HEAD" }),
	).rejects.toMatchObject({ code: "COMMIT_PREVIEW_CHANGED" });
});

posix(
	"normal pre-commit and commit-msg hooks run asynchronously with multiline messages and configured identity",
	async () => {
		seed();
		put("README.md", "edited\n");
		const marker = join(dataDir, "pre-commit-ran");
		const captured = join(dataDir, "message");
		hook("pre-commit", `sleep 0.1\nprintf ran > ${JSON.stringify(marker)}`);
		hook("commit-msg", `cat "$1" > ${JSON.stringify(captured)}`);
		const preview = await gitCommitPreview("w1");
		let ticked = false;
		const pending = gitCommitAll({
			workspaceId: "w1",
			fingerprint: preview.fingerprint,
			message: "Subject\n\nBody paragraph\nSecond line",
		});
		const timer = setTimeout(() => {
			ticked = true;
		}, 20);
		await pending;
		clearTimeout(timer);
		expect(ticked).toBe(true);
		expect(readFileSync(marker, "utf8")).toBe("ran");
		expect(readFileSync(captured, "utf8")).toBe("Subject\n\nBody paragraph\nSecond line\n");
		expect(git("log", "-1", "--format=%B").trim()).toBe("Subject\n\nBody paragraph\nSecond line");
		expect(git("log", "-1", "--format=%an <%ae>")).toBe("Commit Fixture <fixture@thinkrail.test>");
	},
);

for (const name of ["pre-commit", "commit-msg"]) {
	posix(
		`rejected ${name} surfaces diagnostics and restores partial staging byte-for-byte`,
		async () => {
			seed();
			put("README.md", "staged version\n");
			git("add", "README.md");
			put("README.md", "worktree version\n");
			put("intent.txt", "intent\n");
			git("add", "-N", "intent.txt");
			hook(name, "echo 'fixture hook rejected' >&2\nexit 1");
			const saved = index();
			const head = git("rev-parse", "HEAD");
			const preview = await gitCommitPreview("w1");
			await expect(
				gitCommitAll({ workspaceId: "w1", fingerprint: preview.fingerprint, message: "Rejected" }),
			).rejects.toThrow("fixture hook rejected");
			expect(index()).toEqual(saved);
			expect(git("rev-parse", "HEAD")).toBe(head);
			expect(git("show", ":README.md")).toBe("staged version");
		},
	);
}

posix("a rejecting hook's distinct index write is not overwritten", async () => {
	seed();
	put("README.md", "edited\n");
	hook(
		"pre-commit",
		"printf 'hook content\\n' > hook.txt\ngit add hook.txt\necho 'hook staged then rejected' >&2\nexit 1",
	);
	const preview = await gitCommitPreview("w1");
	await expect(
		gitCommitAll({ workspaceId: "w1", fingerprint: preview.fingerprint, message: "Rejected" }),
	).rejects.toThrow("hook staged then rejected");
	expect(git("show", ":hook.txt")).toBe("hook content");
});

test("unmerged paths stay dirty and refuse preview/commit without touching index", async () => {
	seed();
	git("checkout", "-b", "other");
	put("README.md", "other branch\n");
	git("add", "-A");
	git("commit", "-m", "Other");
	git("checkout", "main");
	put("README.md", "main branch\n");
	git("add", "-A");
	git("commit", "-m", "Main");
	const merged = Bun.spawnSync(["git", "-C", repo, "merge", "other"], {
		stdout: "ignore",
		stderr: "ignore",
	});
	expect(merged.success).toBe(false);
	const saved = index();
	expect((await gitCommitStatus("w1")).changes).toContainEqual({
		path: "README.md",
		status: "modified",
	});
	await expect(gitCommitPreview("w1")).rejects.toThrow("unmerged paths");
	await expect(
		gitCommitAll({ workspaceId: "w1", fingerprint: "stale", message: "Conflict" }),
	).rejects.toThrow("unmerged paths");
	expect(index()).toEqual(saved);
});

test("empty, oversized, NUL/control, and malformed Unicode messages reject before writing", async () => {
	seed();
	put("README.md", "edited\n");
	const preview = await gitCommitPreview("w1");
	const saved = index();
	for (const message of [
		"",
		" \n\t",
		"x".repeat(16_001),
		"界".repeat(5_334),
		"bad\0message",
		"bad\u0001message",
		"bad\u007fmessage",
		"\ud800",
	]) {
		await expect(
			gitCommitAll({ workspaceId: "w1", fingerprint: preview.fingerprint, message }),
		).rejects.toThrow("Commit message");
		expect(index()).toEqual(saved);
	}
});

test("message input limits diff and recent style subjects, includes new text but not ignored content", async () => {
	seed();
	for (let count = 0; count < 12; count++) git("commit", "--allow-empty", "-m", `Style ${count}`);
	put(".gitignore", "ignored.txt\n");
	put("ignored.txt", "secret ignored fixture\n");
	put("new.txt", `visible new text\n${"line\n".repeat(7_000)}`);
	const preview = await gitCommitPreview("w1");
	const input = await gitCommitMessageInput("w1", preview.fingerprint);
	expect(input.subjects).toHaveLength(10);
	expect(input.subjects[0]).toBe("Style 11");
	expect(input.diff).toContain("+visible new text");
	expect(input.diff).not.toContain("secret ignored fixture");
	expect(input.diff.length).toBeLessThanOrEqual(24_000);
	expect(input.diff).toContain("truncated");
});

posix("failed porcelain reads throw instead of reporting clean", async () => {
	seed();
	wrapGit('case " $* " in *" status "*) echo "fixture status failed" >&2; exit 73;; esac');
	await expect(gitCommitStatus("w1")).rejects.toThrow("fixture status failed");
	await expect(gitCommitPreview("w1")).rejects.toThrow("fixture status failed");
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"unreadable new files fail the whole preview and preserve index",
	async () => {
		seed();
		put("unreadable.txt", "cannot read\n");
		const path = join(repo, "unreadable.txt");
		const saved = index();
		chmodSync(path, 0);
		try {
			await expect(gitCommitPreview("w1")).rejects.toThrow();
			expect(index()).toEqual(saved);
		} finally {
			chmodSync(path, 0o644);
		}
	},
);

posix("a landed commit is returned even when Git subsequently reports failure", async () => {
	seed();
	put("README.md", "edited\n");
	const preview = await gitCommitPreview("w1");
	wrapGit(
		'case " $* " in *" commit "*) "$real" "$@" || exit $?; echo "fixture late failure" >&2; exit 74;; esac',
	);
	const result = await gitCommitAll({
		workspaceId: "w1",
		fingerprint: preview.fingerprint,
		message: "Landed",
	});
	expect(result.sha).toBe(git("rev-parse", "HEAD"));
	expect(git("status", "--porcelain")).toBe("");
	expect(git("show", "HEAD:README.md")).toBe("edited");
});

posix(
	"post-add HEAD/branch races reject without restoring an index over another HEAD",
	async () => {
		seed();
		git("branch", "other");
		put("README.md", "edited\n");
		const preview = await gitCommitPreview("w1");
		wrapGit(
			'case " $* " in *" add "*) "$real" "$@" || exit $?; case "$GIT_INDEX_FILE" in "") "$real" -C "$2" symbolic-ref HEAD refs/heads/other;; esac; exit 0;; esac',
		);
		await expect(
			gitCommitAll({ workspaceId: "w1", fingerprint: preview.fingerprint, message: "Race" }),
		).rejects.toMatchObject({ code: "COMMIT_PREVIEW_CHANGED" });
		expect((await gitCommitStatus("w1")).branch).toBe("other");
		expect(git("show", ":README.md")).toBe("edited");
	},
);

test("forced ignored intent-to-add content remains tracked in the preview and commit", async () => {
	seed();
	put(".gitignore", "ignored.txt\n");
	git("add", ".gitignore");
	git("commit", "-m", "Ignore fixture output");
	put("ignored.txt", "forced tracked content\n");
	git("add", "-N", "-f", "ignored.txt");
	const saved = index();
	const preview = await gitCommitPreview("w1");
	const input = await gitCommitMessageInput("w1", preview.fingerprint);
	expect(input.diff).toContain("+forced tracked content");
	expect(index()).toEqual(saved);
	await gitCommitAll({
		workspaceId: "w1",
		fingerprint: preview.fingerprint,
		message: "Forced tracked file",
	});
	expect(git("show", "HEAD:ignored.txt")).toBe("forced tracked content");
});

for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
	test(`special ${flag} index entries refuse safely rather than committing hidden edits/deletions`, async () => {
		seed();
		git("update-index", flag, "README.md");
		const saved = index();
		await expect(gitCommitPreview("w1")).rejects.toThrow("index entries");
		expect(index()).toEqual(saved);
	});
}

posix("configured signing failures surface Git diagnostics and restore staging", async () => {
	seed();
	put("README.md", "edited\n");
	const signer = join(dataDir, "signer");
	writeFileSync(signer, "#!/bin/sh\necho 'fixture signing rejected' >&2\nexit 1\n");
	chmodSync(signer, 0o755);
	git("config", "commit.gpgsign", "true");
	git("config", "gpg.program", signer);
	git("config", "user.signingkey", "fixture-key");
	const saved = index();
	const preview = await gitCommitPreview("w1");
	await expect(
		gitCommitAll({ workspaceId: "w1", fingerprint: preview.fingerprint, message: "Signed" }),
	).rejects.toThrow("fixture signing rejected");
	expect(index()).toEqual(saved);
	expect(git("log", "-1", "--format=%s")).toBe("Initial fixture");
});

posix("failed root commit restores an absent index and leaves HEAD unborn", async () => {
	put("first.txt", "first content\n");
	hook("pre-commit", "echo 'root hook rejected' >&2\nexit 1");
	const preview = await gitCommitPreview("w1");
	await expect(
		gitCommitAll({ workspaceId: "w1", fingerprint: preview.fingerprint, message: "First" }),
	).rejects.toThrow("root hook rejected");
	expect(existsSync(join(repo, ".git", "index"))).toBe(false);
	expect(git("rev-list", "--all")).toBe("");
});

posix(
	"a post-add staged tree race rejects before commit and preserves an external index write",
	async () => {
		seed();
		put("README.md", "edited\n");
		const preview = await gitCommitPreview("w1");
		wrapGit(
			'case " $* " in *" add "*) "$real" "$@" || exit $?; if test -z "$GIT_INDEX_FILE"; then printf "external content\\n" > "$2/external.txt"; "$real" -C "$2" add external.txt; fi; exit 0;; esac',
		);
		await expect(
			gitCommitAll({ workspaceId: "w1", fingerprint: preview.fingerprint, message: "Race" }),
		).rejects.toMatchObject({ code: "COMMIT_PREVIEW_CHANGED" });
		expect(git("show", ":external.txt")).toBe("external content");
		expect(git("log", "-1", "--format=%s")).toBe("Initial fixture");
	},
);
