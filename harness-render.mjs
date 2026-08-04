/** Render test for MeatDiffsView: processing banner, done rendering, scroll, close keys. */
import { createJiti } from "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs";

const jiti = createJiti("/Users/jrimmer/work/pi-meat/harness-render.js");
const { MeatDiffsView } = await jiti.import(
	"/Users/jrimmer/work/pi-meat/src/diffs-view.ts",
);

const theme = {
	fg: (color, text) => `<${color}>${text}</${color}>`,
	bold: (text) => `<b>${text}</b>`,
};

let closed = false;
let reruns = 0;
let renderRequests = 0;
let lastRenderRequests = 0;

function makeDeps(commit, sha = "0123456789abcdef") {
	return {
		title: "my-repo",
		sha,
		commit: () => commit,
		binPresent: () => true,
		getRows: () => 40,
		onReRun: () => {
			reruns++;
		},
		onClose: () => {
			closed = true;
		},
		onRequestRender: () => {
			renderRequests++;
		},
	};
}

const checks = [];
const check = (n, c) => {
	checks.push([n, !!c]);
	console.log(`${c ? "PASS" : "FAIL"}  ${n}`);
};

// 1. Processing state → shows "still processing"
{
	const view = new MeatDiffsView(
		makeDeps({ status: "processing", startedAt: Date.now() }),
		theme,
	);
	const lines = view.render(120);
	const joined = lines.join("\n");
	check("processing banner shown", joined.includes("still processing"));
	check("short sha shown", joined.includes("0123456"));
	check("footer has close hint", joined.includes("alt+m close"));
	check("footer has re-run hint", joined.includes("r re-run"));
	view.dispose();
}

// 2. Done state → summary + colored diff
{
	const view = new MeatDiffsView(
		makeDeps({
			status: "done",
			startedAt: Date.now() - 5000,
			finishedAt: Date.now(),
			result: {
				summary: "Add batching to the uploader",
				elision: "kept 14/120 changed lines",
				smartDiff:
					"diff --git a/a.txt b/a.txt\n@@ -1,2 +1,3 @@\n line\n+added line\n-removed line\n context line",
			},
		}),
		theme,
	);
	const lines = view.render(120);
	const joined = lines.join("\n");
	check("summary rendered", joined.includes("Add batching to the uploader"));
	check("elision rendered", joined.includes("kept 14/120"));
	check("diff meta rendered", joined.includes("diff --git"));
	check("hunk rendered", joined.includes("@@"));
	check(
		"added line colored",
		joined.includes("<success>+added line</success>"),
	);
	check(
		"removed line colored",
		joined.includes("<error>-removed line</error>"),
	);
	view.dispose();
}

// 3. Error state → error message + hint
{
	const view = new MeatDiffsView(
		makeDeps({
			status: "error",
			startedAt: Date.now() - 1000,
			finishedAt: Date.now(),
			result: {
				error:
					"meat: no OpenAI credentials: set OPENAI_API_KEY, OPENAI_BASE_URL",
			},
		}),
		theme,
	);
	const lines = view.render(120);
	const joined = lines.join("\n");
	check("error banner shown", joined.includes("meat failed"));
	check("error message shown", joined.includes("no OpenAI credentials"));
	check("api key hint shown", joined.includes("OPENAI_API_KEY"));
	view.dispose();
}

// 4. No result state
{
	const view = new MeatDiffsView(makeDeps(undefined), theme);
	const lines = view.render(120);
	const joined = lines.join("\n");
	check("no-result hint shown", joined.includes("No meat result yet"));
	view.dispose();
}

// 5. Keys: q closes, esc closes, alt+m closes, r re-runs, arrows scroll
// (data is RAW terminal input: arrows/alt are escape sequences)
{
	const view = new MeatDiffsView(
		makeDeps({
			status: "done",
			startedAt: 0,
			finishedAt: Date.now(),
			result: {
				summary: "s",
				smartDiff: Array.from({ length: 100 }, (_, i) => `line ${i}`).join(
					"\n",
				),
			},
		}),
		theme,
	);
	view.handleInput("\x1b[B");
	const scrolled1 = view.scroll;
	view.handleInput("\x1b[A");
	check("scroll down then up", scrolled1 === 1 && view.scroll === 0);
	check("scroll triggers re-render", renderRequests >= 2);
	view.handleInput("r");
	check("r triggers re-run", reruns === 1);
	view.handleInput("q");
	check("q closes", closed);
	view.dispose();
}
{
	const view = new MeatDiffsView(makeDeps(undefined), theme);
	view.handleInput("\x1b");
	check("esc closes", closed);
	view.dispose();
}
{
	const view = new MeatDiffsView(makeDeps(undefined), theme);
	view.handleInput("\x1bm");
	check("alt+m closes (toggle)", closed);
	view.dispose();
}

// 6. Long content is scrollable & footer stays at bottom
{
	const view = new MeatDiffsView(
		makeDeps({
			status: "done",
			startedAt: 0,
			finishedAt: Date.now(),
			result: {
				summary: "big",
				smartDiff: Array.from({ length: 200 }, (_, i) => `+line ${i}`).join(
					"\n",
				),
			},
		}),
		theme,
	);
	const lines = view.render(80);
	check("viewport bounded by terminal rows", lines.length <= 40);
	check("footer at bottom", lines[lines.length - 1].includes("alt+m close"));
	lastRenderRequests = renderRequests;
	view.handleInput("\x1b[F");
	const last = view.render(80);
	check(
		"end scroll shows last lines",
		last[last.length - 2].includes("line 199"),
	);
	check("end scroll requested render", renderRequests > lastRenderRequests);
	view.dispose();
}

const failed = checks.filter(([, ok]) => !ok);
console.log(
	`\n${checks.length - failed.length}/${checks.length} checks passed`,
);
if (failed.length) {
	console.log("Failed:", failed.map(([n]) => n).join(" | "));
	process.exit(1);
}
console.log("ALL RENDER CHECKS PASSED");
