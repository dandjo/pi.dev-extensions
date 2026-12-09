/**
 * Claude Code login: signs in the login the claude-bridge provider runs on, from Pi's /login, and hands its token to
 * the extensions that need one while no prompt runs: claude-usage.ts for the plan limits, claude-remote-control.ts for
 * its connection.
 *
 * The claude-bridge provider (pi-claude-bridge) runs every prompt in Claude Code, the program the Claude Agent SDK
 * brings, so no Claude Code of its own needs installing. Claude Code runs on its own claude.ai login
 * (~/.claude/.credentials.json, on macOS the login keychain); Pi's Anthropic login (/login, Anthropic,
 * ~/.pi/agent/auth.json) never reaches it. So this file adds "Claude Code Bridge" to /login, which runs `claude auth
 * login` with the SDK's Claude Code (else `claude` on the PATH) in Pi's login dialog. Claude Code opens its sign-in
 * page in the browser and takes the answer on this machine's localhost, so nothing needs typing in Pi. Where the
 * browser cannot reach that (over SSH), the dialog shows Claude Code's other link, whose page shows a code to paste
 * into the dialog; a code Claude Code refuses ends the sign-in with what it said, as the dialog asks only once. Esc
 * cancels; a cancelled or failed sign-in leaves the login as it was. Signing in with another account switches the
 * account: a Claude Code process uses the changed login with its next request, so the sessions need no restart.
 * Afterwards a notice names the account and its plan.
 *
 * Pi keeps a placeholder for this entry in its auth.json (no token): the login itself stays Claude Code's, renewed by
 * Claude Code alone. A copy of its refresh token in Pi would be renewed by both, and as every renewal replaces the
 * refresh token, the other copy would be left dead. So /logout in Pi removes only the placeholder; `claude auth
 * logout` ends the login itself. Pi's list marks the entry as logged in by that placeholder, not by Claude Code's
 * login.
 *
 * Claude Code renews its token only when it makes a request, so after about eight hours without a prompt the token
 * has run out. Pi never refreshes it itself, which would rotate Claude Code's refresh token behind its back: a short
 * Claude Code process (Agent SDK, no prompt, no settings, nothing persisted) is asked for its usage instead, a request
 * without a model call, which Claude Code sends only after renewing the token under its own lock. One renewal runs at
 * a time in a Pi process, the next one waits RETRY_MS after it started, and after one that leaves no valid token the
 * wait doubles, up to MAX_RETRY_MS. A login that reached its time limit (no refresh token, or loginEnded) cannot be
 * renewed: token() answers "ended" at once, and it needs a new sign-in.
 *
 * A prompt or a compaction of the claude-bridge provider that fails because Claude Code's login cannot be used
 * (Claude Code's own text: "Failed to authenticate", "Not logged in · Please run /login", …) gets a notice below the
 * error that names /login and Claude Code Bridge: Claude Code's "/login" means its own login, not Pi's Anthropic one.
 *
 * Other extensions reach the token through the event bus, whatever the load order: "claude-code-login:source" carries
 * a ClaudeCodeLoginSource, at load and on every "claude-code-login:source-request", and "claude-code-login:changed"
 * follows every sign-in. An extension that finds no source reads Claude Code's login itself, without the renewal.
 */

import {
	type ExtensionAPI,
	type ExtensionUIContext,
	getAgentDir,
	type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

/** The provider that carries the /login entry; it has no models. */
const PROVIDER_ID = "claude-code-login";
/** The entry's name in /login: the bridge's Claude models run on the login it signs in. */
const PROVIDER_NAME = "Claude Code Bridge";
/** What Pi keeps in auth.json for the entry: no token, only a mark that the entry was used. */
const PLACEHOLDER = "claude-code";
/** The placeholder never runs out for Pi: ten years. */
const PLACEHOLDER_MS = 10 * 365 * 24 * 60 * 60_000;
/** The provider of the prompts that run on Claude Code's login. */
const BRIDGE_PROVIDER = "claude-bridge";
const RETRY_MS = 5 * 60_000;
const MAX_RETRY_MS = 60 * 60_000;
const TIMEOUT_MS = 30_000;
const STATUS_TIMEOUT_MS = 15_000;
/** Pi shows its own line after a sign-in, and that line takes the place of an info line right before it. */
const NOTICE_DELAY_MS = 1_000;
/** How long Claude Code may go on after it refused a pasted code, before the sign-in ends with what it said. */
const REFUSED_MS = 2_000;
/** A token that runs out within this margin counts as run out. */
const MARGIN_MS = 60_000;
/** Claude Code's answer to a login it cannot use, as the claude-bridge provider passes it on. */
const LOGIN_FAILURE = new RegExp(
	"Failed to authenticate|reached its time limit|OAuth token (?:has expired|(?:was )?revoked)|" +
		"Not logged in|Please run /login",
	"i",
);
const LOGIN_NOTICE = `If Claude Code's login keeps failing: /login, then ${PROVIDER_NAME}, signs it in again`;

/** The callbacks Pi hands the login of an extension's provider. */
type LoginCallbacks = Parameters<NonNullable<ProviderConfig["oauth"]>["login"]>[0];

/** What "claude-code-login:source" carries. */
export interface ClaudeCodeLoginSource {
	/**
	 * Claude Code's claude.ai access token, valid for at least another minute; a run-out login is renewed by Claude
	 * Code first. Without a token, reason says why: "none" without a claude.ai login, "ended" for one that reached its
	 * time limit (it needs a new sign-in), "expired" for a run-out one that could not be renewed now. Never rejects.
	 */
	token(): Promise<ClaudeCodeToken>;
}

/** Claude Code's login as the extensions read it: its token, or why there is none (see ClaudeCodeLoginSource). */
export type ClaudeCodeToken = { value: string; renewed?: boolean } | { reason: "none" | "ended" | "expired" };

function claudeDir(): string {
	return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

const execFileAsync = promisify(execFile);

/**
 * Claude Code's stored login, the JSON with claudeAiOauth, or undefined. On macOS Claude Code keeps it in the login
 * keychain as the generic password "Claude Code-credentials" (with CLAUDE_CONFIG_DIR set, followed by "-" and the first
 * eight hex digits of that directory's SHA-256), and .credentials.json is only its fallback; elsewhere the file is the
 * store. macOS 26 prints a password with non-ASCII content as hex, which is decoded here.
 * claude-remote-control.ts, claude-usage.ts carry a copy of this function: change them alike.
 */
async function claudeCodeCredentials(): Promise<any> {
	if (process.platform === "darwin") {
		const dir = process.env.CLAUDE_CONFIG_DIR;
		const suffix = dir ? `-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}` : "";
		try {
			const { stdout } = await execFileAsync(
				"/usr/bin/security",
				["find-generic-password", "-s", `Claude Code-credentials${suffix}`, "-w"],
				{ timeout: 5_000 },
			);
			const raw = stdout.trim();
			const parsed = JSON.parse(/^(?:[0-9a-f]{2})+$/i.test(raw) ? Buffer.from(raw, "hex").toString("utf8") : raw);
			if (parsed?.claudeAiOauth) return parsed;
		} catch {
			// no keychain item: the file
		}
	}
	try {
		return JSON.parse(await readFile(path.join(claudeDir(), ".credentials.json"), "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * Claude Code's claude.ai login as it is stored, without a renewal: its access token while it is valid for at least
 * another minute, else why there is none. The token is never printed and never written anywhere.
 * claude-remote-control.ts, claude-usage.ts carry a copy of this function: change them alike.
 */
async function claudeCodeLogin(): Promise<ClaudeCodeToken> {
	try {
		const o = (await claudeCodeCredentials())?.claudeAiOauth;
		if (!o) return { reason: "none" };
		const access = typeof o.accessToken === "string" ? o.accessToken : "";
		if (access && (!o.expiresAt || o.expiresAt > Date.now() + MARGIN_MS)) return { value: access };
		return { reason: o.loginEnded || typeof o.refreshToken !== "string" || !o.refreshToken ? "ended" : "expired" };
	} catch {
		return { reason: "none" };
	}
}

/** The Pi package that brings the Claude Agent SDK, and with it Claude Code. */
const SDK_PACKAGE = "pi-claude-bridge";

/**
 * The Claude Agent SDK that pi-claude-bridge brings, wherever Pi installed that package: in the user scope
 * (~/.pi/agent/npm) or the project scope (.pi/npm). The package's own copy below it comes first (it pins the SDK
 * exactly, so npm nests it when another version is hoisted), then the hoisted one beside it. Undefined when the
 * package or its SDK is in neither.
 * claude-remote-control.ts carries a copy of this function: change them alike.
 */
function claudeSdkDir(): string | undefined {
	const roots = [
		path.join(getAgentDir(), "npm", "node_modules"),
		path.join(process.cwd(), ".pi", "npm", "node_modules"),
	];
	for (const root of roots) {
		const pkg = path.join(root, SDK_PACKAGE);
		if (!existsSync(path.join(pkg, "package.json"))) continue;
		for (const base of [path.join(pkg, "node_modules"), root]) {
			const dir = path.join(base, "@anthropic-ai", "claude-agent-sdk");
			if (existsSync(path.join(dir, "sdk.mjs"))) return dir;
		}
	}
	return undefined;
}

/**
 * The Claude Code program: the one the Claude Agent SDK brings, which the claude-bridge provider runs, looked up as the
 * SDK does (its platform package beside it or below it; on Linux the glibc build, the musl one without glibc), else
 * `claude` on the PATH. Undefined without either. The C library is asked only when both Linux builds are there: the
 * question blocks Node for a moment.
 */
function claudeProgram(): string | undefined {
	const exe = process.platform === "win32" ? ".exe" : "";
	const sdkDir = claudeSdkDir();
	if (sdkDir) {
		const base = `claude-agent-sdk-${process.platform}-${process.arch}`;
		const names = process.platform === "linux" ? [base, `${base}-musl`] : [base];
		const found = names.flatMap((name) => {
			for (const root of [path.join(sdkDir, "node_modules", "@anthropic-ai"), path.dirname(sdkDir)]) {
				const file = path.join(root, name, `claude${exe}`);
				if (existsSync(file)) return [file];
			}
			return [];
		});
		if (found.length > 1) {
			const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
			return report?.header?.glibcVersionRuntime ? found[0] : found[1];
		}
		if (found.length === 1) return found[0];
	}
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		const file = dir ? path.join(dir, `claude${exe}`) : "";
		if (file && existsSync(file)) return file;
	}
	return undefined;
}

/**
 * The environment of a Claude Code process that works on its stored login: the subscription login, as the
 * claude-bridge provider runs Claude Code, without CLAUDE_CODE_OAUTH_TOKEN, which outranks the stored login (it would
 * then be neither used nor renewed), and with usage as allowed traffic.
 */
function storedLoginEnv(): Record<string, string | undefined> {
	return {
		...process.env,
		ANTHROPIC_API_KEY: undefined,
		ANTHROPIC_AUTH_TOKEN: undefined,
		CLAUDE_CODE_OAUTH_TOKEN: undefined,
		CLAUDE_CODE_USE_BEDROCK: undefined,
		CLAUDE_CODE_USE_VERTEX: undefined,
		CLAUDE_CODE_USE_FOUNDRY: undefined,
		CLAUDECODE: undefined,
		CLAUDE_CODE_ENTRYPOINT: undefined,
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: undefined,
	};
}

/** The part of the Agent SDK's query that a renewal uses. */
interface ClaudeSdk {
	query(args: { prompt: AsyncIterable<never>; options: Record<string, unknown> }): {
		usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(opts?: { skipBehaviors?: boolean }): Promise<unknown>;
		close(): void;
	};
}

/** Has a short Claude Code process ask for its usage: Claude Code renews a run-out token before it does. */
async function askClaudeCodeForUsage(): Promise<void> {
	const sdkDir = claudeSdkDir();
	if (!sdkDir) throw new Error("The Claude Agent SDK is not installed: `pi install npm:pi-claude-bridge` brings it.");
	const sdk = (await import(pathToFileURL(path.join(sdkDir, "sdk.mjs")).href)) as ClaudeSdk;
	const idle: AsyncIterable<never> = {
		[Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<never>>(() => {}) }),
	};
	const program = claudeProgram();
	const q = sdk.query({
		prompt: idle,
		options: {
			cwd: os.tmpdir(),
			tools: [],
			mcpServers: {},
			settingSources: [],
			strictMcpConfig: true,
			persistSession: false,
			env: storedLoginEnv(),
			stderr: () => {},
			...(program ? { pathToClaudeCodeExecutable: program } : {}),
		},
	});
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error("timeout")), TIMEOUT_MS);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
		try {
			q.close();
		} catch {
			// already gone
		}
	}
}

/** Process-wide, so the runtimes /reload replaces share one renewal and one wait. */
interface Gate {
	running: Promise<boolean> | null;
	nextAt: number;
	retryMs: number;
}

const gate = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi.claude-code-login.renewal.v1")] ??= {
	running: null,
	nextAt: 0,
	retryMs: RETRY_MS,
}) as Gate;

/**
 * Has Claude Code renew its run-out claude.ai login; true when its token is valid afterwards. Joins a renewal that is
 * running, and answers false at once while the wait after the last one lasts or the login has ended.
 */
async function renewClaudeCodeLogin(): Promise<boolean> {
	if (gate.running) return gate.running;
	const login = await claudeCodeLogin();
	if ("value" in login) return true;
	if (login.reason !== "expired") return false;
	if (gate.running) return gate.running;
	if (Date.now() < gate.nextAt) return false;
	gate.nextAt = Date.now() + gate.retryMs;
	const running = askClaudeCodeForUsage()
		.catch(() => {
			// whether the token is valid now decides
		})
		.then(async () => "value" in (await claudeCodeLogin()))
		.then((valid) => {
			gate.retryMs = valid ? RETRY_MS : Math.min(gate.retryMs * 2, MAX_RETRY_MS);
			return valid;
		})
		.finally(() => {
			if (gate.running === running) gate.running = null;
		});
	gate.running = running;
	return running;
}

/** ClaudeCodeLoginSource.token: Claude Code's login, renewed by Claude Code first when it ran out. */
async function loginToken(): Promise<ClaudeCodeToken> {
	const login = await claudeCodeLogin();
	if ("value" in login || login.reason !== "expired") return login;
	if (!(await renewClaudeCodeLogin())) return claudeCodeLogin();
	const renewed = await claudeCodeLogin();
	return "value" in renewed ? { value: renewed.value, renewed: true } : renewed;
}

/** Who Claude Code is signed in as, from `claude auth status --json`; undefined when that cannot be told. */
interface ClaudeAccount {
	loggedIn: boolean;
	email?: string;
	organization?: string;
	plan?: string;
}

async function claudeAccount(program: string): Promise<ClaudeAccount | undefined> {
	let stdout: string;
	try {
		({ stdout } = await execFileAsync(program, ["auth", "status", "--json"], {
			env: storedLoginEnv(),
			timeout: STATUS_TIMEOUT_MS,
		}));
	} catch (e) {
		// It exits with 1 while signed out, the answer on stdout all the same.
		stdout = String((e as { stdout?: unknown }).stdout ?? "");
	}
	try {
		const status = JSON.parse(stdout);
		const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
		return {
			loggedIn: status.loggedIn === true,
			email: text(status.email),
			organization: text(status.orgName),
			plan: text(status.subscriptionType),
		};
	} catch {
		return undefined;
	}
}

/** "name@example.com (Example, max)", as far as it is known. */
function describeAccount(account: ClaudeAccount): string {
	const details = [account.organization, account.plan].filter(Boolean).join(", ");
	return `${account.email ?? "an account"}${details ? ` (${details})` : ""}`;
}

/** Text Claude Code printed, without its terminal sequences: hyperlinks, colours, carriage returns. */
function plainOutput(text: string): string {
	return text
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
		.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
		.replace(/\r/g, "");
}

/**
 * Runs `claude auth login` in Pi's login dialog until it ends, or Esc ends it. Claude Code opens the browser itself;
 * its other link, for a browser that cannot reach this machine, is shown as text, as Pi's own link would open a second
 * sign-in page.
 */
function signIn(program: string, callbacks: LoginCallbacks): Promise<void> {
	const { signal } = callbacks;
	if (signal?.aborted) return Promise.reject(new Error("Login cancelled"));
	return new Promise<void>((resolve, reject) => {
		const child = spawn(program, ["auth", "login", "--claudeai"], {
			env: storedLoginEnv(),
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		let finished = false;
		let refused: NodeJS.Timeout | undefined;
		const finish = (error?: Error) => {
			if (finished) return;
			finished = true;
			clearTimeout(refused);
			signal?.removeEventListener("abort", cancel);
			if (child.exitCode === null && child.signalCode === null) child.kill();
			if (error) reject(error);
			else resolve();
		};
		// Pi's dialog takes "Login cancelled" as Esc, and goes back to its list.
		const cancel = () => finish(new Error("Login cancelled"));
		signal?.addEventListener("abort", cancel, { once: true });
		callbacks.onProgress?.(
			"Claude Code opens its sign-in page in your browser: sign in there with the account to run on.",
		);

		let output = "";
		let errors = "";
		let link: string | undefined;
		let pasted = false;
		/** The last line Claude Code wrote, without its prompt. */
		const lastSaid = (text: string) =>
			plainOutput(text)
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line && !line.startsWith("Paste code here"))
				.at(-1);
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			output += chunk;
			if (link || finished) return;
			// The link of the page that shows a code, once it is whole.
			const found = plainOutput(output).match(/https:\/\/\S+(?=\s)/)?.[0];
			if (!found) return;
			link = found;
			callbacks.onProgress?.(
				"Browser didn't open, or it runs on another machine? Open this page, and paste the code it shows:",
			);
			callbacks.onProgress?.(link);
			const code = callbacks.onManualCodeInput
				? callbacks.onManualCodeInput()
				: callbacks.onPrompt({ message: "Code:" });
			code
				.then((value) => {
					if (finished || !value.trim()) return;
					callbacks.onProgress?.("Checking the code…");
					pasted = true;
					child.stdin.write(`${value.trim()}\n`);
				})
				.catch(() => {
					// cancelled: the signal ends the sign-in
				});
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			errors += chunk;
			// A code it refuses and then waits on ("doesn't look like the full code"): Pi's dialog asks only once, so
			// the sign-in ends with what Claude Code said. A code it rejects ends the process by itself.
			if (!pasted || refused || finished) return;
			const refuse = () => finish(new Error(lastSaid(errors) ?? "Claude Code refused the code"));
			refused = setTimeout(refuse, REFUSED_MS);
			refused.unref();
		});
		child.stdin.on("error", () => {
			// the process ended before the code arrived; its exit tells
		});
		child.on("error", (error) => finish(error));
		child.on("close", (code) => {
			if (code === 0) return finish();
			finish(new Error(lastSaid(errors || output) ?? `claude auth login ended with exit code ${code}`));
		});
	});
}

export default function (pi: ExtensionAPI) {
	/** Whether this runtime is still the session's; after /reload, /new, /resume, or /fork `pi` throws. */
	let live = true;
	/** The UI of the latest session_start, for the notice after a sign-in. */
	let ui: ExtensionUIContext | undefined;

	const source: ClaudeCodeLoginSource = {
		token: () => loginToken().catch((): ClaudeCodeToken => ({ reason: "none" })),
	};
	pi.events.on("claude-code-login:source-request", () => pi.events.emit("claude-code-login:source", source));
	pi.events.emit("claude-code-login:source", source);

	/** The /login entry: Claude Code signs in, and Pi keeps only the placeholder. */
	async function login(callbacks: LoginCallbacks) {
		const program = claudeProgram();
		if (!program) throw new Error("Claude Code was not found: `pi install npm:pi-claude-bridge` brings it.");
		await signIn(program, callbacks);
		// A login that waits after a failed renewal is valid now.
		gate.nextAt = 0;
		gate.retryMs = RETRY_MS;
		const account = await claudeAccount(program);
		if (live) {
			try {
				pi.events.emit("claude-code-login:changed", undefined);
			} catch {
				live = false;
			}
		}
		const who = account?.loggedIn
			? `Claude Code is signed in as ${describeAccount(account)}.`
			: "Claude Code is signed in.";
		setTimeout(() => {
			if (!live) return;
			try {
				ui?.notify(`${who} The Claude sessions run on it from their next prompt.`, "info");
				if (process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
					ui?.notify(
						"CLAUDE_CODE_OAUTH_TOKEN is set and outranks this login: " +
							"the prompts keep running on its account until Pi starts without it.",
						"warning",
					);
				}
			} catch {
				live = false;
			}
		}, NOTICE_DELAY_MS).unref();
		return { access: PLACEHOLDER, refresh: PLACEHOLDER, expires: Date.now() + PLACEHOLDER_MS };
	}

	pi.registerProvider(PROVIDER_ID, {
		name: PROVIDER_NAME,
		oauth: {
			name: PROVIDER_NAME,
			isSubscription: true,
			login,
			refreshToken: async (credentials) => ({ ...credentials, expires: Date.now() + PLACEHOLDER_MS }),
			getApiKey: () => PLACEHOLDER,
		},
	});

	pi.on("session_start", (_event, ctx) => {
		live = true;
		ui = ctx.hasUI ? ctx.ui : undefined;
	});
	pi.on("session_shutdown", () => {
		live = false;
	});

	pi.on("message_end", (event, ctx) => {
		const message = event.message as {
			role?: string;
			stopReason?: string;
			provider?: string;
			errorMessage?: string;
		};
		if (message.role !== "assistant" || message.stopReason !== "error") return;
		if (message.provider !== BRIDGE_PROVIDER) return;
		if (ctx.hasUI && LOGIN_FAILURE.test(message.errorMessage ?? "")) ctx.ui.notify(`${LOGIN_NOTICE}.`, "warning");
	});

	pi.on("session_compact_failed", (event, ctx) => {
		if (!ctx.hasUI || ctx.model?.provider !== BRIDGE_PROVIDER) return;
		if (!LOGIN_FAILURE.test(event.errorMessage ?? "")) return;
		ctx.ui.notify(`${LOGIN_NOTICE}${event.reason === "manual" ? ", then /compact again" : ""}.`, "warning");
	});
}
