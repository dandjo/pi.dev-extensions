/**
 * Statusline extension — mirrors the Claude Code status line
 * (https://github.com/dandjo/claude-code-cli-status-line), for any provider.
 *
 * Line 1: [model · thinking level]  📂 working dir  🌿 git branch
 * Line 2: context-window usage bar with the tokens in context; the session's input tokens (cache reads and writes
 *   included, as they are billed) with the part not read from the cache, its output tokens, and its cost, summed as
 *   Pi's own footer sums them: the requests on all branches of the session, and the usage tool results, compactions,
 *   branch summaries, and extensions (pi.appendUsage, e.g. a background subagent's) record
 * Then: the rows other extensions add as sections (claude-usage.ts: the Claude subscription limits)
 * Last line (optional): statuses other extensions set via ctx.ui.setStatus()
 * Prompt: the session name at the right end of the prompt's top border, as Claude Code shows it, and the elapsed
 * time at the right end of its bottom border
 *
 * Sections come through the event bus, whatever the load order: an extension emits "statusline:section" with a
 * StatuslineSection at load and again on every "statusline:section-request"; "statusline:changed" asks for a render.
 * A section's render() runs at every render of the footer, so it must return at once and never wait for anything.
 * The footer renders with every frame of the working spinner; context usage and cost walk the whole session, so they
 * are kept until the session's leaf or the model changes, and at most TICK_MS.
 * In fullscreen mode a click on an extension status in the last line emits "statusline:status-click" with its key
 * ({ key }); the extension that set the status decides what happens (scheduled-tasks.ts opens its task manager).
 */

import { CustomEditor, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { type TuiMouseEvent, type TuiMouseEventResult, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import * as os from "node:os";

const INDENT = " ";
const TICK_MS = 10_000;

/** Rows another extension adds below line 2 ("statusline:section" on the event bus). */
export interface StatuslineSection {
	/** Sections appear in the order of their ids; one emitted again under the same id replaces the earlier one. */
	id: string;
	/** The rows, without indent: the status line indents them and cuts them to the terminal width. */
	render(theme: Theme): string[];
}

function fmtTokens(n: number): string {
	if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}G`;
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return `${n}`;
}

function fmtElapsed(ms: number): string {
	const h = Math.floor(ms / 3_600_000);
	const m = Math.floor((ms % 3_600_000) / 60_000);
	const s = Math.floor((ms % 60_000) / 1000);
	return h > 0 ? `${h}h ${m}m` : `${m}m ${s}s`;
}

function tildify(dir: string): string {
	const home = os.homedir();
	return dir.startsWith(home) ? `~${dir.slice(home.length)}` : dir;
}

/** The text at the right end of one of the prompt's borders; one per process, since /reload evaluates this module anew. */
interface BorderLabel {
	text?: () => string | undefined;
}

const BORDERS = {
	top: { method: "renderTopBorder", key: Symbol.for("pi.statusline.border-label") },
	bottom: { method: "renderBottomBorder", key: Symbol.for("pi.statusline.border-label.bottom") },
} as const;

/**
 * Hooks the label into the top or bottom border of every prompt editor, Pi's own and the ones extensions set: all of
 * them are CustomEditors, so the hook goes on its prototype, once per border. As in Claude Code's prompt box, the text
 * sits near the right end with a stub of the line after it ("─── text ──"). Undefined when Pi's editor no longer
 * draws that border there.
 */
function borderLabel(border: keyof typeof BORDERS): BorderLabel | undefined {
	type Render = (this: unknown, width: number, hiddenLineCount: number) => string;
	const { method, key } = BORDERS[border];
	const proto = CustomEditor.prototype as unknown as Record<string, Render | undefined> & { [k: symbol]: BorderLabel };
	if (proto[key]) return proto[key];
	// The bottom border is drawn by pi-tui's Editor; the lookup finds it through the prototype chain.
	const original = proto[method];
	if (typeof original !== "function") return undefined;
	const label: BorderLabel = {};
	proto[key] = label;
	proto[method] = function (width, hiddenLineCount) {
		let text: string | undefined;
		try {
			text = label.text?.()?.trim();
		} catch {
			text = undefined;
		}
		if (!text || width < 30) return original.call(this, width, hiddenLineCount);
		const color = (this as { borderColor?: (s: string) => string }).borderColor ?? ((s: string) => s);
		const tail = "──";
		const shown = ` ${truncateToWidth(text, Math.floor(width / 2) - 4, "…")} `;
		return original.call(this, width - visibleWidth(shown) - tail.length, hiddenLineCount) + shown + color(tail);
	};
	return label;
}

/**
 * The bars of the status line: a label, a bar coloured by how full it is, and the percentage. statusline.ts draws its
 * context row with it, claude-usage.ts its limit rows.
 *
 * claude-usage.ts carries a copy of this block, or of a part of it: change them alike.
 */
const BAR_WIDTH = 20;
const LABEL_WIDTH = 7;

/** "Context ████████░░░░░░░░░░░░  42%"; a null percentage draws an empty bar with "?%". */
function meter(theme: Theme, label: string, pct: number | null): string {
	const head = label.padEnd(LABEL_WIDTH) + " ";
	if (pct === null) return head + theme.fg("dim", "░".repeat(BAR_WIDTH)) + theme.fg("dim", "   ?%");
	const p = Math.max(0, Math.round(pct));
	const color = p >= 90 ? "error" : p >= 70 ? "warning" : "success";
	const filled = Math.min(BAR_WIDTH, Math.floor((p * BAR_WIDTH) / 100));
	return head + theme.fg(color, "█".repeat(filled)) + theme.fg("dim", "░".repeat(BAR_WIDTH - filled)) + ` ${String(p).padStart(3)}%`;
}

function separator(theme: Theme): string {
	return theme.fg("dim", " | ");
}

export default function (pi: ExtensionAPI) {
	const startedAt = Date.now();
	const sections = new Map<string, StatuslineSection>();

	pi.events.on("statusline:section", (section) => {
		const s = section as StatuslineSection | undefined;
		if (typeof s?.id === "string" && typeof s.render === "function") sections.set(s.id, s);
	});
	pi.events.emit("statusline:section-request", undefined);

	const label = borderLabel("top");
	const clock = borderLabel("bottom");
	let requestRender: (() => void) | undefined;

	pi.on("session_info_changed", () => requestRender?.());

	pi.on("session_shutdown", () => {
		if (label) label.text = undefined;
		if (clock) clock.text = undefined;
		requestRender = undefined;
	});

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		if (label) label.text = () => pi.getSessionName();
		if (clock) clock.text = () => `⏳ ${fmtElapsed(Date.now() - startedAt)}`;

		ctx.ui.setFooter((tui, theme, footerData) => {
			const rerender = () => tui.requestRender();
			requestRender = rerender;
			const unsubBranch = footerData.onBranchChange(rerender);
			const unsubChanged = pi.events.on("statusline:changed", rerender);
			const timer = setInterval(rerender, TICK_MS);
			const sep = separator(theme);
			/** Where each extension status sits in the last render, for a click on it. */
			let statusLine = -1;
			let statusSpans: { key: string; from: number; to: number }[] = [];
			/** Cost, token sums, and context usage of the last walk over the session, and what they were taken for. */
			let totals:
				| {
						key: string;
						at: number;
						cost: number;
						/** All input tokens, cache reads and writes included. */
						input: number;
						/** The input not read from the cache: uncached input and cache writes. */
						fresh: number;
						output: number;
						usage: ReturnType<typeof ctx.getContextUsage>;
				  }
				| undefined;
			const sessionTotals = () => {
				// Every new entry moves the leaf, so the leaf stands for the entries.
				const key = `${ctx.sessionManager.getLeafId()}|${ctx.model?.provider}/${ctx.model?.id}`;
				if (totals?.key === key && Date.now() - totals.at < TICK_MS) return totals;
				let cost = 0;
				let input = 0;
				let fresh = 0;
				let output = 0;
				for (const e of ctx.sessionManager.getEntries()) {
					const u =
						e.type === "message"
							? e.message.role === "assistant" || e.message.role === "toolResult"
								? e.message.usage
								: undefined
							: e.type === "usage" || e.type === "compaction" || e.type === "branch_summary"
								? e.usage
								: undefined;
					if (!u) continue;
					cost += u.cost.total;
					input += u.input + u.cacheRead + u.cacheWrite;
					fresh += u.input + u.cacheWrite;
					output += u.output;
				}
				totals = { key, at: Date.now(), cost, input, fresh, output, usage: ctx.getContextUsage() };
				return totals;
			};

			return {
				dispose() {
					if (requestRender === rerender) requestRender = undefined;
					unsubBranch();
					unsubChanged();
					clearInterval(timer);
				},
				invalidate() {},
				handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
					if (event.button !== "left" || (event.type !== "press" && event.type !== "click") || event.y !== statusLine) return undefined;
					const span = statusSpans.find((s) => event.x >= s.from && event.x < s.to);
					if (!span) return undefined;
					if (event.type === "click") pi.events.emit("statusline:status-click", { key: span.key });
					return { handled: true };
				},
				render(width: number): string[] {
					// --- Line 1: model, dir, branch -------------------------------
					const modelName = ctx.model?.name ?? ctx.model?.id ?? "no model";
					const level = ctx.thinkingLevel;
					const modelFmt =
						theme.fg("accent", `[${modelName}`) +
						(level && level !== "off" ? theme.fg("dim", " · ") + theme.fg("warning", level) : "") +
						theme.fg("accent", "]");

					const dir = theme.fg("mdLink", tildify(ctx.cwd));
					const branch = footerData.getGitBranch();
					const branchFmt = branch ? sep + `🌿 ${theme.fg("success", branch)}` : "";

					const lines = [`${modelFmt} 📂 ${dir}${branchFmt}`];

					// --- Line 2: context bar, tokens, cost ------------------------
					const { cost, input, fresh, output, usage: ctxUsage } = sessionTotals();
					const tokens = ctxUsage?.tokens ?? null;
					// The part that costs: a token not read from the cache is billed 10 to 12.5 times a cache read. On Claude
					// nearly all of it is cache writes, so they count here with the uncached input.
					const freshFmt = input > 0 ? theme.fg("dim", ` (${fmtTokens(fresh)} new)`) : "";
					lines.push(
						meter(theme, "Context", ctxUsage?.percent ?? null) +
							` ${theme.fg("accent", tokens === null ? "?" : fmtTokens(tokens))}` +
							sep +
							// Up and down as in Pi's own footer: ▲ what goes to the provider, ▼ what comes back.
							`🪙 ▲ ${theme.fg("accent", fmtTokens(input))}${freshFmt}` +
							theme.fg("dim", " · ") +
							`▼ ${theme.fg("accent", fmtTokens(output))}` +
							` (${theme.fg("warning", `$${cost.toFixed(2)}`)})` +
							// Without the bottom border's hook the elapsed time stays in this line.
							(clock ? "" : sep + `⏳ ${fmtElapsed(Date.now() - startedAt)}`),
					);

					// --- Sections of other extensions ----------------------------
					for (const id of [...sections.keys()].sort()) {
						try {
							lines.push(...sections.get(id)!.render(theme));
						} catch {
							// a failing section must not take the footer down
						}
					}

					// --- Statuses from other extensions --------------------------
					const statuses = [...footerData.getExtensionStatuses().entries()];
					statusLine = -1;
					statusSpans = [];
					if (statuses.length > 0) {
						let x = INDENT.length;
						for (const [key, text] of statuses) {
							if (statusSpans.length > 0) x += 3; // " · "
							const w = visibleWidth(text);
							statusSpans.push({ key, from: x, to: x + w });
							x += w;
						}
						statusLine = lines.length;
						lines.push(statuses.map(([, text]) => text).join(theme.fg("dim", " · ")));
					}

					return lines.map((l) => truncateToWidth(INDENT + l, width));
				},
			};
		});
	});
}
