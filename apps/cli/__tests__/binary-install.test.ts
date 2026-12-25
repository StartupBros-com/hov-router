import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { COMMAND_NAMES } from "../../../packages/core/src/product-identity";

const root = resolve(import.meta.dir, "../../..");
const reference = readFileSync(join(root, "docs/reference.md"), "utf8");
const releaseGuide = readFileSync(
	join(root, "docs/hov-router-releases.md"),
	"utf8",
);
const migrationGuide = readFileSync(
	join(root, "docs/hov-router-migration.md"),
	"utf8",
);
const readme = readFileSync(join(root, "README.md"), "utf8");
const agentSetup = readFileSync(join(root, "docs/agent-setup.md"), "utf8");
// The install guide looks up the latest release instead of naming one, so these
// tests give it a made-up one. Publishing a real release changes nothing here,
// a real 10.0.0 included.
const latestVersion = "10.0.0";
const latestTag = `v${latestVersion}`;
const latestSha = "a".repeat(40);
const releasePage = "https://github.com/StartupBros-com/hov-router/releases";
const lookupUrl = `${releasePage}/latest`;
const releaseUrl = `${releasePage}/download/${latestTag}/hov-router-linux-amd64`;
/** 8.0.0 renamed the release asset; a published bundle keeps its signed name. */
function releaseAssetName(tag: string): string {
	const major = Number(tag.slice(1).split(".")[0]);
	return major >= 8 ? "hov-router-linux-amd64" : "better-ccflare-linux-amd64";
}
const release900Sha = "6aa110f2934a9e2ae856f5242d5e8673d6cf8e00";
const release621Sha = "786722ba026b7095e31aef91ca62f34bda79d490";
const historicalDigest =
	"b01a4989323ecf4e2d0a68394b45828741430d89eb35288f7318a28c45b4c9d7";
const historicalSha = "5d7b2a888a9b61d87916332b414e46606498d896";
// Synthetic downloads only: this is not proof of the real published releases.
// Only the expected digests are substituted; Bash and sha256sum remain real.
function syntheticBinary(display: string, version: string, sha: string) {
	return `#!/bin/sh
printf 'executed\\n' >> "$HOME/executed"
case "$1" in
  --help) printf '${display}\\n';;
  --version) printf '${display} v${version}\\n';;
  --git-sha) printf '${sha}\\n';;
esac
`;
}
const payload = syntheticBinary("HoV Router", latestVersion, latestSha);
const historicalPayload = syntheticBinary(
	"wstack Router",
	"3.6.2",
	historicalSha,
);
// An earlier HoV Router release. Its guide installed it under hov-router/9.0.0,
// with the same layout as 8.0.0's through 8.4.0's: a new install created hov-router, and an
// upgrade from 7.0.0 also kept better-ccflare, without wstack-router. Its row in
// the table of releases signed in the organization verifies the same path and bytes.
const previousPayload = syntheticBinary("HoV Router", "9.0.0", release900Sha);
const sha256 = (bytes: string | Buffer) =>
	createHash("sha256").update(bytes).digest("hex");
// Each documented block fetches the bundle committed under docs/provenance and
// verifies it under the repository and certificate the release was signed with.
// Releases signed before the repository moved to StartupBros-com on 2026-11-20
// depend on that: GitHub no longer finds their attestations by repository.
// The first block takes the version from the installed binary's folder and works
// for every release signed under the organization's name. 6.2.1 was the first of
// those; its pinned block is kept under its own heading, and the releases after
// it, up to 9.0.1, have a table row that verifies with it.
const currentHome = "StartupBros-com/hov-router";
const signingIdentities = [
	currentHome,
	"StartupBros/hov-router",
	"StartupBros/wstack-router",
] as const;
const bundleBase =
	"https://raw.githubusercontent.com/StartupBros-com/hov-router/refs/heads/main/docs/provenance/";
const release371Sha = "6b88f789e30c3a86ee918d35a6673e7be12f9243";
const provenanceReleases = [
	{
		marker: "router-release-provenance-v6.2.1",
		tag: "v6.2.1",
		signer: currentHome,
		binary: ".local/lib/hov-router/6.2.1/hov-router",
		sha: release621Sha,
		digest: "d6af6b2fa24873b6876ffd86bd41513f97536160bf7cd75670f1393e8edc2011",
		manifestDigest:
			"7f568e6a94d8b6e584a65a1417050d88767c3c1d1d5012a820bd5da749d8ae07",
		payload: syntheticBinary("HoV Router", "6.2.1", release621Sha),
	},
	{
		marker: "router-release-provenance-v3.7.1",
		tag: "v3.7.1",
		signer: "StartupBros/hov-router",
		binary: ".local/lib/hov-router/3.7.1/hov-router",
		sha: release371Sha,
		digest: "f6e6ee137d0766eb6df9d6c76d264603e9696c12797e1570b8ad6b9648d0b12c",
		manifestDigest:
			"5e88ab1d8376fe783da736003c40f34a0207db4c71be5f6a5c328d1c30881d0c",
		payload: syntheticBinary("HoV Router", "3.7.1", release371Sha),
	},
	{
		marker: "router-release-provenance-v3.6.2",
		tag: "v3.6.2",
		signer: "StartupBros/wstack-router",
		binary: ".local/lib/wstack-router/3.6.2/wstack-router",
		sha: historicalSha,
		digest: historicalDigest,
		manifestDigest:
			"a90aa5f71ba5ae9f4b255e487c2afc80f39d44bc70a6193da43d83f4b05dc60b",
		payload: historicalPayload,
	},
].map((release) => ({
	...release,
	fixtureDigest: sha256(release.payload),
	bundleUrl: `${bundleBase}${release.tag}.jsonl`,
	runLine: `"$HOME/${release.binary}" --help\n`,
}));
// A table section runs from its heading to the next heading of any level, so a
// table placed beside another never takes that one's rows.
function sectionOf(heading: string) {
	const sections = releaseGuide.split(`\n### ${heading}\n`);
	if (sections.length !== 2)
		throw new Error(`guide has ${sections.length - 1} sections "${heading}"`);
	return sections[1].split(/\n#{1,6} /)[0];
}
// The other releases of one signer get one row each in a guide table instead of
// a block; the guide verifies them with that signer's kept block.
function tableRowsOf(heading: string, signer: string) {
	return sectionOf(heading)
		.split("\n")
		.filter((line) => line.startsWith("| ["))
		.map((line) => {
			const [link, sha, digest, bundleSha] = line
				.split("|")
				.slice(1, -1)
				.map((cell) => cell.trim().replaceAll("`", ""));
			const version = link.slice(1, link.indexOf("]"));
			const binary = `.local/lib/hov-router/${version}/hov-router`;
			const releasePayload = syntheticBinary("HoV Router", version, sha);
			return {
				tag: `v${version}`,
				link,
				signer,
				binary,
				sha,
				digest,
				bundleSha,
				payload: releasePayload,
				fixtureDigest: sha256(releasePayload),
				runLine: `"$HOME/${binary}" --help\n`,
			};
		});
}
// Signed as StartupBros/hov-router; the guide verifies them with the 3.7.1 block.
const tableSigner = "StartupBros/hov-router";
const preMoveHeading = "Verify another release from before the move";
const tableReleases = tableRowsOf(preMoveHeading, tableSigner);
// Signed as StartupBros-com/hov-router after 6.2.1; verified with the 6.2.1 block.
const orgHeading = "Verify another release signed in the organization";
const orgTableReleases = tableRowsOf(orgHeading, currentHome);
const documentedReleases = [
	...provenanceReleases,
	...tableReleases,
	...orgTableReleases,
];
// Guides for 3.6.2 through 3.7.1 created all three names, and the 6.4.0 and
// 7.0.0 guides created hov-router and better-ccflare. New installs create
// COMMAND_NAMES only, and upgrades repoint hov-router only.
const earlierGuideAliases = [
	"hov-router",
	"wstack-router",
	"better-ccflare",
] as const;
const previousGuideAliases = ["hov-router", "better-ccflare"] as const;
const retiredAliases = ["wstack-router", "better-ccflare"] as const;
const committedTags = readdirSync(join(root, "docs/provenance")).map((file) =>
	file.replace(/\.jsonl$/, ""),
);
const byVersion = (a: string, b: string) => {
	const [x, y] = [a, b].map((tag) => tag.slice(1).split(".").map(Number));
	return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};
const statementOf = (tag: string) => {
	const bundle = JSON.parse(
		readFileSync(join(root, "docs/provenance", `${tag}.jsonl`), "utf8"),
	);
	return JSON.parse(
		Buffer.from(bundle.dsseEnvelope.payload, "base64").toString("utf8"),
	);
};
// The made-up release's bundle: a real committed one, byte for byte, except that
// its statement names the made-up tag and the synthetic binary. Not a signature.
const latestBundle = (() => {
	const template = "v9.0.1";
	const statement = statementOf(template);
	statement.subject[0].digest.sha256 = sha256(payload);
	const line = readFileSync(
		join(root, "docs/provenance", `${template}.jsonl`),
		"utf8",
	);
	return line.replace(
		JSON.parse(line).dsseEnvelope.payload,
		Buffer.from(
			JSON.stringify(statement).replaceAll(template, latestTag),
		).toString("base64"),
	);
})();
const homes: string[] = [];
afterEach(() => {
	for (const home of homes.splice(0))
		rmSync(home, { recursive: true, force: true });
});

function block(marker: string) {
	const document = marker.startsWith("router-release-provenance")
		? releaseGuide
		: reference;
	const sections = document.split(`<!-- ${marker} -->`);
	expect(sections, `reference block ${marker}`).toHaveLength(2);
	return sections[1]
		.split(`<!-- /${marker} -->`)[0]
		.split("```bash\n")[1]
		.split("```")[0];
}

function fixture(mode = "ok") {
	const home = mkdtempSync(join(tmpdir(), "hov-binary-install-"));
	homes.push(home);
	const tools = join(home, "tools");
	mkdirSync(tools);
	writeFileSync(join(home, "payload"), payload);
	// The bundles committed in this repository, byte for byte: the documented
	// blocks check them against their pinned SHA-256 before gh sees them.
	mkdirSync(join(home, "served"));
	for (const release of documentedReleases)
		writeFileSync(
			join(home, "served", `${release.tag}.jsonl`),
			readFileSync(join(root, "docs/provenance", `${release.tag}.jsonl`)),
		);
	writeFileSync(join(home, "served", `${latestTag}.jsonl`), latestBundle);
	for (const profile of [".profile", ".bashrc", ".zshrc"])
		writeFileSync(join(home, profile), "keep profile\n");
	// This stand-in is transport. Record every request, honor --output, and answer
	// the latest-release lookup with the page GitHub's redirect ends at;
	// no network, provider requests, credential environment, or fake checksum pass.
	writeFileSync(
		join(tools, "curl"),
		`#!/bin/bash
set -eu
printf '%s\\n' "$*" >> "$HOME/downloads"
output=/dev/stdout
url=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) output="$2"; shift ;;
    https://*) url="$1" ;;
  esac
  shift
done
case "$url" in
  "${lookupUrl}")
    case "$DOWNLOAD_MODE" in
      lookup-fail) exit 22 ;;
      no-release) printf '${releasePage}' ;;
      odd-tag) printf '${releasePage}/tag/${latestTag}-rc.1' ;;
      *) printf '${releasePage}/tag/${latestTag}' ;;
    esac
    ;;
  "${bundleBase}"*)
    case "$DOWNLOAD_MODE" in
      bundle-fail) exit 22 ;;
      bad-bundle) printf 'corrupt\\n' > "$output" ;;
      other-asset) cat "$HOME/served/v7.0.0.jsonl" > "$output" ;;
      *) cat "$HOME/served/\${url#"${bundleBase}"}" > "$output" ;;
    esac
    ;;
  *)
    case "$DOWNLOAD_MODE" in
      fail) exit 22 ;;
      corrupt) printf 'corrupt\\n' > "$output" ;;
      *) cp "$HOME/payload" "$output" ;;
    esac
    ;;
esac
`,
		{ mode: 0o755 },
	);
	// A strict policy stand-in, not a cryptographic verifier. The real checksums
	// and extracted documentation run unchanged except for the fixture digests.
	// It refuses an attestation lookup: each documented release verifies the
	// committed bundle the block fetched, under its signer's exact identity.
	const subjects = [
		...documentedReleases,
		{
			tag: latestTag,
			signer: currentHome,
			binary: `.local/lib/hov-router/${latestVersion}/hov-router`,
			sha: latestSha,
			fixtureDigest: sha256(payload),
		},
	]
		.map(
			(release) =>
				`  "$HOME/${release.binary}") tag=${release.tag} repo=${release.signer} sha=${release.sha} digest=${release.fixtureDigest} ;;`,
		)
		.join("\n");
	writeFileSync(
		join(tools, "gh"),
		`#!/bin/bash
set -eu
printf '%s\\n' "$*" >> "$HOME/attestations"
[ "$#" -gt 2 ] && [ "$1 $2" = 'attestation verify' ] || exit 93
[ "$DOWNLOAD_MODE" != attestation-fail ] || exit 1
subject="$3"
case "$subject" in
${subjects}
  *) exit 94 ;;
esac
identity="https://github.com/$repo/.github/workflows/router-release-artifacts.yml@refs/tags/$tag"
# The version-free block has no commit to pin; every kept block pins one.
if [ "$MARKER" = router-release-provenance ]; then
  expected=(attestation verify "$subject" --repo "$repo" --source-ref "refs/tags/$tag"
    --cert-identity "$identity" --deny-self-hosted-runners --bundle)
else
  expected=(attestation verify "$subject" --repo "$repo"
    --source-digest "$sha" --source-ref "refs/tags/$tag" --cert-identity "$identity"
    --signer-digest "$sha" --deny-self-hosted-runners --bundle)
fi
[ "$#" -eq "$(( \${#expected[@]} + 1 ))" ] || exit 92
for arg in "\${expected[@]}"; do [ "$1" = "$arg" ] || exit 92; shift; done
case "$1" in "$TMPDIR"/router-provenance.*/"$tag.jsonl") ;; *) exit 95 ;; esac
cmp "$HOME/served/$tag.jsonl" "$1"
printf '%s  %s\\n' "$digest" "$subject" | sha256sum --check --strict -
`,
		{ mode: 0o755 },
	);
	const binDir = join(home, ".local/bin");
	const historicalBinary = join(
		home,
		".local/lib/wstack-router/3.6.2/wstack-router",
	);
	const previousBinary = join(home, ".local/lib/hov-router/9.0.0/hov-router");
	return {
		home,
		binary: join(home, `.local/lib/hov-router/${latestVersion}/hov-router`),
		versionDir: join(home, `.local/lib/hov-router/${latestVersion}`),
		/** Every request the stand-in curl received, in order. */
		downloads() {
			const log = join(home, "downloads");
			return existsSync(log)
				? readFileSync(log, "utf8").trim().split("\n")
				: [];
		},
		historicalBinary,
		previousBinary,
		binDir,
		// Plant the layout that earlier versions of this guide produced for 3.6.2.
		installHistorical(aliases: readonly string[] = earlierGuideAliases) {
			mkdirSync(dirname(historicalBinary), { recursive: true });
			writeFileSync(historicalBinary, historicalPayload, { mode: 0o755 });
			mkdirSync(binDir, { recursive: true });
			for (const name of aliases)
				symlinkSync(historicalBinary, join(binDir, name));
		},
		// Plant the layout that the 9.0.0 version of this guide produced, the same
		// as 8.0.0's through 8.4.0's, on an install upgraded from 7.0.0.
		installPrevious(aliases: readonly string[] = previousGuideAliases) {
			mkdirSync(dirname(previousBinary), { recursive: true });
			writeFileSync(previousBinary, previousPayload, { mode: 0o755 });
			mkdirSync(binDir, { recursive: true });
			for (const name of aliases)
				symlinkSync(previousBinary, join(binDir, name));
		},
		// Plant a release's binary at its documented path, without aliases.
		install(release: { binary: string; payload: string }) {
			const path = join(home, release.binary);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, release.payload, { mode: 0o755 });
			return path;
		},
		run(
			marker: string,
			rewrite = (script: string) => script,
			then: string | false = false,
			shell = "/bin/bash",
		) {
			let script = block(marker);
			for (const release of provenanceReleases)
				script = script.replaceAll(release.digest, release.fixtureDigest);
			script = rewrite(script);
			return spawnSync(
				shell,
				[
					...(shell === "/bin/bash" ? ["--noprofile", "--norc"] : []),
					"-eu",
					"-c",
					script + (then ? `\n${then}` : ""),
				],
				{
					cwd: home,
					env: {
						HOME: home,
						TMPDIR: home,
						PATH: `${tools}:/usr/bin:/bin`,
						DOWNLOAD_MODE: mode,
						MARKER: marker,
					},
					encoding: "utf8",
					timeout: 10000,
				},
			);
		},
	};
}

// What the guides say to change for a particular release.
const installOf = (tag: string) => (script: string) => {
	const lookup = script.match(/release=\$\([\s\S]*?\n.*\)\n/)?.[0] ?? "";
	expect(lookup).toContain("/releases/latest");
	expect(script.match(/hov-router-linux-amd64/g)).toHaveLength(2);
	return script
		.replace(lookup, `release=${tag}\n`)
		.replaceAll("hov-router-linux-amd64", releaseAssetName(tag));
};

describe("documented binary install (synthetic downloads)", () => {
	it("offers the signed provenance check before the first run", () => {
		const link =
			"hov-router-releases.md#optional-consumer-provenance-verification";
		expect(reference.indexOf(link)).toBeGreaterThan(0);
		expect(reference.indexOf(link)).toBeLessThan(
			reference.indexOf("<!-- router-release-run -->"),
		);
		const policy = block("router-release-provenance");
		// The current release must not borrow a former signing identity.
		expect(policy).not.toContain("wstack-router");
		expect(policy).not.toContain("StartupBros/hov-router");
		// The former names are recorded in the migration guide's move history.
		const history = migrationGuide.replace(/\s+/g, " ");
		expect(history).toContain(
			"renamed from `StartupBros/wstack-router` on 2026-10-21",
		);
		expect(history).toContain(
			"moved to the `StartupBros-com` organization on 2026-11-20",
		);
		for (const document of [reference, releaseGuide, migrationGuide]) {
			expect(document).toContain(`\`${currentHome}\``);
			expect(document).toContain("1278801682");
			expect(document).not.toContain("Before the repository rename");
			// The organization move happened; no guide may still call it pending.
			// The repository left the fork network (#910); none may still call it a fork.
			for (const pending of [
				"is moving",
				"Until the move",
				"tracked in [#911]",
				"retains the fork relationship",
				"has not been made",
			])
				expect(document).not.toContain(pending);
		}
		for (const document of [reference, releaseGuide])
			expect(document).toContain("hov-router-migration.md#repository-move");
	});

	it("names no current release, so publishing one needs no edit here", () => {
		for (const marker of [
			"router-release-install",
			"router-release-run",
			"router-release-path",
			"router-release-upgrade",
			"router-release-provenance",
		])
			expect(block(marker), marker).not.toMatch(/\d+\.\d+\.\d+/);
		const install = reference
			.split("\n### Install the Linux x86_64 release\n")[1]
			.split("\n#### Upgrade an earlier binary install\n")[0];
		for (const document of [readme, install])
			expect(document).toContain(`[latest release](${lookupUrl})`);
		const newest = [...committedTags].sort(byVersion).at(-1)?.slice(1) ?? "";
		expect(newest).toMatch(/^\d+\.\d+\.\d+$/);
		const opening = releaseGuide.split("\n## ")[0];
		for (const document of [readme, agentSetup, install, opening])
			expect(document).not.toContain(newest);
	});

	it("tells upgraders to read what changed before they switch", () => {
		const upgrade = reference.split(
			"\n#### Upgrade an earlier binary install\n",
		)[1];
		const reading = upgrade.indexOf("**First read what changed");
		expect(reading).toBeGreaterThan(-1);
		expect(reading).toBeLessThan(
			upgrade.indexOf("<!-- router-release-upgrade -->"),
		);
		// Said before step 1 too, which can bring in a breaking release.
		const warning = reference.indexOf("**Already have an earlier binary?**");
		expect(warning).toBeGreaterThan(-1);
		expect(warning).toBeLessThan(
			reference.indexOf("<!-- router-release-install -->"),
		);
	});

	it("links only migration guide sections that exist", () => {
		// GitHub's heading anchor: lowercase, punctuation dropped, spaces to hyphens.
		const slug = (heading: string) =>
			heading
				.trim()
				.toLowerCase()
				.replace(/[^a-z0-9 -]/g, "")
				.replace(/ /g, "-");
		let fenced = false;
		const anchors = new Set<string>();
		for (const line of migrationGuide.split("\n")) {
			if (line.startsWith("```")) fenced = !fenced;
			else if (!fenced && /^#{1,6} /.test(line))
				anchors.add(slug(line.replace(/^#+/, "")));
		}
		const links = [readme, reference, releaseGuide].flatMap((document) =>
			[...document.matchAll(/hov-router-migration\.md#([a-z0-9-]+)/g)].map(
				(match) => match[1],
			),
		);
		expect(links).toContain("upgrade-leftovers-removed");
		expect(links).toContain("insights-page-removed");
		expect(links).toContain("old-model-mapping-formats-removed");
		expect(links.filter((anchor) => !anchors.has(anchor))).toEqual([]);
	});

	it("looks up the latest release, checks its binary against the committed record, and waits for a separate run step", () => {
		const commands = block("router-release-install");
		expect(commands).not.toMatch(/\b(gh|node|bun)\b/);
		expect(commands.trim().split("\n").length).toBeLessThanOrEqual(24);
		const f = fixture();
		const result = f.run("router-release-install");
		expect(result.status, result.stderr).toBe(0);
		expect(result.stderr).toBe("");
		expect(result.stdout).toBe(
			`hov-router: OK\nInstalled ${f.binary}\nRelease notes: ${releasePage}/tag/${latestTag}\n`,
		);
		expect(readFileSync(f.binary, "utf8")).toBe(payload);
		expect(statSync(f.binary).mode & 0o100).toBe(0o100);
		expect(statSync(f.versionDir).mode & 0o077).toBe(0);
		const downloads = f.downloads();
		expect(downloads).toHaveLength(3);
		expect(downloads[0]).toEndWith(` ${lookupUrl}`);
		expect(downloads[1]).toEndWith(` ${bundleBase}${latestTag}.jsonl`);
		expect(downloads[2]).toEndWith(` ${releaseUrl}`);
		for (const download of downloads) {
			expect(download).toContain("--proto =https --proto-redir =https");
			expect(download).toContain("--fail ");
		}
		expect(existsSync(join(f.home, "executed"))).toBe(false);
		expect(existsSync(f.binDir)).toBe(false);
		expect(f.run("router-release-run").status).toBe(0);
		expect(readFileSync(join(f.home, "executed"), "utf8")).toBe("executed\n");
	});

	it("rejects corrupt bytes before granting executable permissions", () => {
		const f = fixture("corrupt");
		const result = f.run("router-release-install");
		expect(result.status).toBe(1);
		expect(result.stdout).toContain("hov-router: FAILED");
		expect(statSync(f.binary).mode & 0o111).toBe(0);
		expect(existsSync(join(f.home, "executed"))).toBe(false);
	});

	it("stops when the download fails", () => {
		const f = fixture("fail");
		const result = f.run("router-release-install");
		expect(result.status).toBe(22);
		expect(result.stdout).not.toContain("OK");
		expect(existsSync(f.binary)).toBe(false);
		expect(existsSync(join(f.home, "executed"))).toBe(false);
	});

	it.each([
		["the lookup fails", "lookup-fail", 22, ""],
		["no release is published", "no-release", 1, "No release found at"],
		["the latest tag is not a plain version", "odd-tag", 1, "No release found"],
		["the release has no committed record", "bundle-fail", 22, ""],
		["the record is unreadable", "bad-bundle", 1, "No recorded checksum for"],
		["the record names no such binary", "other-asset", 1, "No recorded"],
	])("creates and downloads nothing when %s", (_, mode, status, message) => {
		const f = fixture(mode);
		const result = f.run("router-release-install");
		expect(result.status).toBe(status);
		expect(result.stderr).toContain(message);
		expect(result.stdout).toBe("");
		expect(existsSync(join(f.home, ".local"))).toBe(false);
		expect(f.downloads().join("\n")).not.toContain("/releases/download/");
	});

	// Real committed bundles: the checksum a reader's block would really use.
	it.each(
		committedTags,
	)("reads the signed checksum of %s out of its committed record", (tag) => {
		const f = fixture();
		const real = join(root, "docs/provenance", `${tag}.jsonl`);
		writeFileSync(join(f.home, "served", `${tag}.jsonl`), readFileSync(real));
		const next = '  mkdir -p "$HOME/.local/lib/hov-router"\n';
		const result = f.run("router-release-install", (script) => {
			expect(script).toContain(next);
			return installOf(tag)(script).replace(
				next,
				"  printf '%s' \"$digest\"; exit 0\n",
			);
		});
		expect(result.status, result.stderr).toBe(0);
		const [binary] = statementOf(tag).subject;
		expect(binary.name).toBe(releaseAssetName(tag));
		expect(result.stdout).toBe(binary.digest.sha256);
	});

	it("fetches a named release, and its own checksum refuses other bytes", () => {
		expect(reference).toContain("`release=v8.4.0`");
		const f = fixture();
		// The served binary is synthetic, so 8.4.0's real checksum refuses it.
		const result = f.run("router-release-install", installOf("v8.4.0"));
		expect(result.status).toBe(1);
		expect(result.stdout).toContain("hov-router: FAILED");
		const refused = join(f.home, ".local/lib/hov-router/8.4.0/hov-router");
		expect(statSync(refused).mode & 0o111).toBe(0);
		expect(f.downloads()).toHaveLength(2);
		expect(f.downloads()[1]).toEndWith(
			` ${releasePage}/download/v8.4.0/hov-router-linux-amd64`,
		);
	});

	it.each([
		"directory",
		"symlink",
		"broken symlink",
		"file",
	])("preserves an existing version path (%s) without downloading a binary", (kind) => {
		const f = fixture();
		mkdirSync(join(f.home, ".local/lib/hov-router"), { recursive: true });
		const target = join(f.home, "previous-install");
		mkdirSync(target);
		writeFileSync(join(target, "sentinel"), "keep");
		if (kind === "directory") {
			mkdirSync(f.versionDir);
			writeFileSync(join(f.versionDir, "sentinel"), "keep");
		} else if (kind === "file") {
			writeFileSync(f.versionDir, "keep");
		} else {
			symlinkSync(
				kind === "symlink" ? target : `${target}-missing`,
				f.versionDir,
			);
		}
		const before = lstatSync(f.versionDir);
		expect(f.run("router-release-install").status).not.toBe(0);
		expect(lstatSync(f.versionDir).ino).toBe(before.ino);
		if (kind === "directory")
			expect(readFileSync(join(f.versionDir, "sentinel"), "utf8")).toBe("keep");
		else if (kind === "file")
			expect(readFileSync(f.versionDir, "utf8")).toBe("keep");
		else
			expect(readlinkSync(f.versionDir)).toBe(
				kind === "symlink" ? target : `${target}-missing`,
			);
		expect(readFileSync(join(target, "sentinel"), "utf8")).toBe("keep");
		expect(existsSync(join(target, "hov-router"))).toBe(false);
		expect(f.downloads()).toHaveLength(2);
		expect(f.downloads().join("\n")).not.toContain("/releases/download/");
	});

	it("leaves an earlier 3.6.2 install untouched", () => {
		const f = fixture();
		f.installHistorical();
		expect(f.run("router-release-install").status).toBe(0);
		expect(readFileSync(f.historicalBinary, "utf8")).toBe(historicalPayload);
		for (const name of earlierGuideAliases)
			expect(readlinkSync(join(f.binDir, name))).toBe(f.historicalBinary);
	});

	it("creates the optional command link to the verified binary without running it", () => {
		const f = fixture();
		expect(f.run("router-release-install").status).toBe(0);
		expect(f.run("router-release-path").status).toBe(0);
		for (const name of COMMAND_NAMES) {
			expect(readlinkSync(join(f.binDir, name))).toBe(f.binary);
			expect(readFileSync(join(f.binDir, name), "utf8")).toBe(payload);
		}
		expect(readdirSync(f.binDir).sort()).toEqual([...COMMAND_NAMES].sort());
		for (const retired of retiredAliases)
			expect(() => lstatSync(join(f.binDir, retired))).toThrow();
		for (const profile of [".profile", ".bashrc", ".zshrc"])
			expect(readFileSync(join(f.home, profile), "utf8")).toBe(
				"keep profile\n",
			);
		expect(existsSync(join(f.home, "executed"))).toBe(false);
	});

	it("leaves an existing wstack-router entry alone, since new installs no longer create it", () => {
		const f = fixture();
		expect(f.run("router-release-install").status).toBe(0);
		mkdirSync(f.binDir, { recursive: true });
		const earlier = join(f.binDir, "wstack-router");
		writeFileSync(earlier, "keep");
		const result = f.run("router-release-path");
		expect(result.status, result.stderr).toBe(0);
		expect(readFileSync(earlier, "utf8")).toBe("keep");
		for (const name of COMMAND_NAMES)
			expect(readlinkSync(join(f.binDir, name))).toBe(f.binary);
	});

	it("reports the release display and source SHA through the installed command (fixture)", () => {
		const f = fixture();
		expect(f.run("router-release-install").status).toBe(0);
		expect(f.run("router-release-path").status).toBe(0);
		for (const name of COMMAND_NAMES) {
			for (const [flag, output] of [
				["--version", `HoV Router ${latestTag}\n`],
				["--git-sha", `${latestSha}\n`],
			]) {
				const result = spawnSync(join(f.binDir, name), [flag], {
					cwd: f.home,
					env: { HOME: f.home, PATH: "/usr/bin:/bin" },
					encoding: "utf8",
					timeout: 10000,
				});
				expect(result.status, result.stderr).toBe(0);
				expect(result.stdout).toBe(output);
			}
		}
	});

	for (const name of COMMAND_NAMES) {
		it.each([
			"file",
			"symlink",
			"broken symlink",
			"directory",
		])(`refuses an existing ${name} (%s) before creating any missing alias`, (kind) => {
			const f = fixture();
			expect(f.run("router-release-install").status).toBe(0);
			mkdirSync(f.binDir, { recursive: true });
			const collision = join(f.binDir, name);
			if (kind === "file") writeFileSync(collision, "keep");
			else if (kind === "symlink") symlinkSync(f.binary, collision);
			else if (kind === "broken symlink")
				symlinkSync("missing-command", collision);
			else {
				mkdirSync(collision);
				writeFileSync(join(collision, "sentinel"), "keep");
			}
			const before = lstatSync(collision);
			const result = f.run("router-release-path");
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("Refusing existing command:");
			expect(lstatSync(collision).ino).toBe(before.ino);
			if (kind === "file") expect(readFileSync(collision, "utf8")).toBe("keep");
			else if (kind === "symlink")
				expect(readlinkSync(collision)).toBe(f.binary);
			else if (kind === "broken symlink")
				expect(readlinkSync(collision)).toBe("missing-command");
			else {
				expect(readFileSync(join(collision, "sentinel"), "utf8")).toBe("keep");
				expect(readdirSync(collision)).toEqual(["sentinel"]);
			}
			for (const other of COMMAND_NAMES.filter((alias) => alias !== name))
				expect(() => lstatSync(join(f.binDir, other))).toThrow();
			expect(readFileSync(f.binary, "utf8")).toBe(payload);
		});
	}
});

describe("documented upgrade of an earlier binary install (synthetic)", () => {
	const currentBinaryLine = `binary=$(command ls -t "$HOME"/.local/lib/hov-router/*/hov-router | head -n 1)`;
	const toHistorical = (script: string) =>
		script.replace(
			currentBinaryLine,
			'binary="$HOME/.local/lib/wstack-router/3.6.2/wstack-router"',
		);
	const previousBinaryPath = "$HOME/.local/lib/hov-router/9.0.0/hov-router";
	const toPrevious = (script: string) =>
		script.replace(currentBinaryLine, `binary="${previousBinaryPath}"`);

	it("replaces only a link this guide made, and neither deletes nor moves anything", () => {
		const commands = block("router-release-upgrade");
		expect(commands).toContain(currentBinaryLine);
		expect(commands).not.toMatch(/\b(rm|mv|gh|node|bun|sudo)\b/);
		expect(commands.match(/\bln -\S+/g)).toEqual(["ln -sfT", "ln -sT"]);
		expect(toHistorical(commands)).not.toBe(commands);
		// An agent's command guard has to be able to read it (#1352).
		expect(commands.trim().split("\n").length).toBeLessThanOrEqual(14);
		// Every block that needs the installed binary finds it the same way.
		for (const marker of [
			"router-release-run",
			"router-release-path",
			"router-release-provenance",
		])
			expect(block(marker), marker).toContain(currentBinaryLine);
	});

	it("repoints a 3.6.2 command to the verified release, keeps 3.6.2, and rolls back", () => {
		const f = fixture();
		f.installHistorical();
		expect(f.run("router-release-install").status).toBe(0);
		const upgraded = f.run("router-release-upgrade");
		expect(upgraded.status, upgraded.stderr).toBe(0);
		expect(upgraded.stderr).toBe("");
		expect(readlinkSync(join(f.binDir, "hov-router"))).toBe(f.binary);
		expect(readFileSync(f.historicalBinary, "utf8")).toBe(historicalPayload);
		for (const profile of [".profile", ".bashrc", ".zshrc"])
			expect(readFileSync(join(f.home, profile), "utf8")).toBe(
				"keep profile\n",
			);
		expect(existsSync(join(f.home, "executed"))).toBe(false);

		const rolledBack = f.run("router-release-upgrade", toHistorical);
		expect(rolledBack.status, rolledBack.stderr).toBe(0);
		expect(readlinkSync(join(f.binDir, "hov-router"))).toBe(f.historicalBinary);

		expect(f.run("router-release-upgrade").status).toBe(0);
		expect(readlinkSync(join(f.binDir, "hov-router"))).toBe(f.binary);
		// The names only an earlier guide created stay on the release they had.
		for (const retired of retiredAliases)
			expect(readlinkSync(join(f.binDir, retired))).toBe(f.historicalBinary);
		expect(reference).toContain(
			"Change those scripts, and the `ExecStart` line of a systemd service, to `hov-router`",
		);
		expect(readdirSync(f.binDir).sort()).toEqual(
			[...earlierGuideAliases].sort(),
		);
	});

	it("repoints a 9.0.0 command to the verified release, keeps 9.0.0, and rolls back", () => {
		const f = fixture();
		f.installPrevious();
		expect(f.run("router-release-install").status).toBe(0);
		const upgraded = f.run("router-release-upgrade");
		expect(upgraded.status, upgraded.stderr).toBe(0);
		expect(upgraded.stderr).toBe("");
		// The old target, which a rollback needs, and the new one.
		expect(upgraded.stdout).toBe(
			`was: ${f.previousBinary}\nnow: ${f.binary}\n`,
		);
		expect(readlinkSync(join(f.binDir, "hov-router"))).toBe(f.binary);
		expect(readdirSync(f.binDir).sort()).toEqual(
			[...previousGuideAliases].sort(),
		);
		expect(readFileSync(f.previousBinary, "utf8")).toBe(previousPayload);
		expect(existsSync(join(f.home, "executed"))).toBe(false);

		const rolledBack = f.run("router-release-upgrade", toPrevious);
		expect(rolledBack.status, rolledBack.stderr).toBe(0);
		expect(readlinkSync(join(f.binDir, "hov-router"))).toBe(f.previousBinary);
		// The guide's rollback example names the path this rollback used, not
		// that of a release before it.
		expect(reference).toContain(`such as \`${previousBinaryPath}\` or`);
	});

	it("creates hov-router when there is none, and no other name", () => {
		const f = fixture();
		f.installPrevious([]);
		expect(f.run("router-release-install").status).toBe(0);
		const upgraded = f.run("router-release-upgrade");
		expect(upgraded.status, upgraded.stderr).toBe(0);
		expect(upgraded.stdout).toBe(`was: none\nnow: ${f.binary}\n`);
		for (const name of COMMAND_NAMES)
			expect(readlinkSync(join(f.binDir, name))).toBe(f.binary);
		expect(readdirSync(f.binDir).sort()).toEqual([...COMMAND_NAMES].sort());
	});

	it("repoints a command whose earlier version directory is gone", () => {
		const f = fixture();
		f.installPrevious([]);
		expect(f.run("router-release-install").status).toBe(0);
		symlinkSync(
			join(f.home, ".local/lib/hov-router/8.4.0/hov-router"),
			join(f.binDir, "hov-router"),
		);
		const upgraded = f.run("router-release-upgrade");
		expect(upgraded.status, upgraded.stderr).toBe(0);
		expect(readlinkSync(join(f.binDir, "hov-router"))).toBe(f.binary);
	});

	it("refuses before the new release is installed", () => {
		const f = fixture();
		f.installHistorical();
		expect(f.run("router-release-upgrade").status).not.toBe(0);
		for (const name of earlierGuideAliases)
			expect(readlinkSync(join(f.binDir, name))).toBe(f.historicalBinary);
	});

	it("follows the release just installed, even when a newer one is there", () => {
		const f = fixture();
		expect(f.run("router-release-install").status).toBe(0);
		expect(f.run("router-release-path").status).toBe(0);
		// 9.0.0's record, naming the synthetic binary so its checksum passes.
		writeFileSync(join(f.home, "served/v9.0.0.jsonl"), latestBundle);
		const named = f.run("router-release-install", installOf("v9.0.0"));
		expect(named.status, named.stderr).toBe(0);
		expect(named.stdout).toContain(`Installed ${f.previousBinary}\n`);
		const switched = f.run("router-release-upgrade");
		expect(switched.status, switched.stderr).toBe(0);
		expect(switched.stdout).toBe(
			`was: ${f.binary}\nnow: ${f.previousBinary}\n`,
		);
		expect(readlinkSync(join(f.binDir, "hov-router"))).toBe(f.previousBinary);
	});

	it("links no command to a first install whose checksum failed", () => {
		const f = fixture("corrupt");
		expect(f.run("router-release-install").status).toBe(1);
		for (const marker of ["router-release-path", "router-release-upgrade"])
			expect(f.run(marker).status, marker).not.toBe(0);
		expect(() => lstatSync(join(f.binDir, "hov-router"))).toThrow();
	});

	it("installs again once the reader deletes the failed version directory", () => {
		const f = fixture("corrupt");
		expect(f.run("router-release-install").status).toBe(1);
		const blocked = f.run("router-release-install");
		expect(blocked.stderr).toContain("File exists");
		expect(reference).toContain("delete that one version directory");
		rmSync(f.versionDir, { recursive: true });
		const retried = f.run("router-release-install");
		// The stand-in still serves corrupt bytes: it got past the directory.
		expect(retried.stdout).toContain("hov-router: FAILED");
	});

	it("refuses a release whose checksum failed, even with an older one installed", () => {
		const f = fixture("corrupt");
		f.installPrevious();
		expect(f.run("router-release-install").status).toBe(1);
		for (const marker of [
			"router-release-run",
			"router-release-path",
			"router-release-upgrade",
		])
			expect(f.run(marker).status, marker).not.toBe(0);
		for (const name of previousGuideAliases)
			expect(readlinkSync(join(f.binDir, name))).toBe(f.previousBinary);
		expect(existsSync(join(f.home, "executed"))).toBe(false);
	});

	it.each([
		"file",
		"directory",
		"symlink elsewhere",
		"symlink to a wrapper kept beside the releases",
		"symlink to a patched copy of a release",
		"symlink to a wrapper kept beside 3.6.2",
		"broken symlink",
	])("refuses a foreign hov-router (%s) and leaves it alone", (kind) => {
		const f = fixture();
		f.installPrevious(["better-ccflare"]);
		expect(f.run("router-release-install").status).toBe(0);
		const collision = join(f.binDir, "hov-router");
		const target = {
			// Ends in the command name but sits outside this guide's install roots.
			"symlink elsewhere": join(f.home, ".local/lib/other/3.7.1/hov-router"),
			// Inside them, but not a binary this guide installs.
			"symlink to a wrapper kept beside the releases": join(
				f.home,
				".local/lib/hov-router/custom/wrapper",
			),
			"symlink to a patched copy of a release": join(
				f.home,
				".local/lib/hov-router/8.4.0/hov-router.patched",
			),
			"symlink to a wrapper kept beside 3.6.2": join(
				f.home,
				".local/lib/wstack-router/my-shim.sh",
			),
			"broken symlink": "missing-command",
		}[kind];
		if (kind === "file") writeFileSync(collision, "keep");
		else if (kind === "directory") {
			mkdirSync(collision);
			writeFileSync(join(collision, "sentinel"), "keep");
		} else symlinkSync(target ?? "", collision);
		const before = lstatSync(collision);
		const result = f.run("router-release-upgrade");
		expect(result.status).not.toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("File exists");
		expect(reference).toContain("stops it with `File exists`, unchanged");
		expect(lstatSync(collision).ino).toBe(before.ino);
		if (kind === "file") expect(readFileSync(collision, "utf8")).toBe("keep");
		else if (kind === "directory")
			expect(readdirSync(collision)).toEqual(["sentinel"]);
		else expect(readlinkSync(collision)).toBe(target ?? "");
		expect(readdirSync(f.binDir).sort()).toEqual([
			"better-ccflare",
			"hov-router",
		]);
	});

	it("changes nothing and runs nothing when pasted into sh", () => {
		const f = fixture();
		f.installPrevious([]);
		expect(f.run("router-release-install").status).toBe(0);
		const link = join(f.binDir, "hov-router");
		// `sh` reads a bash `||` inside [[ ]] as "or run this command".
		const foreign = join(f.home, "my-tool");
		writeFileSync(foreign, '#!/bin/sh\nprintf ran > "$HOME/executed"\n', {
			mode: 0o700,
		});
		symlinkSync(foreign, link);
		const result = f.run("router-release-upgrade", undefined, false, "/bin/sh");
		expect(result.status).not.toBe(0);
		expect(result.stdout).toBe("");
		expect(readlinkSync(link)).toBe(foreign);
		expect(existsSync(join(f.home, "executed"))).toBe(false);
	});
});

describe("documented provenance from committed bundles (synthetic policy fixture, not cryptographic proof)", () => {
	it("verifies the binary just installed from its committed bundle before the separate run step", () => {
		const f = fixture();
		f.installPrevious();
		expect(f.run("router-release-install").status).toBe(0);
		const verified = f.run("router-release-provenance");
		expect(verified.status, verified.stderr).toBe(0);
		expect(verified.stdout).toEndWith(`Verified ${f.binary} as ${latestTag}\n`);
		const calls = readFileSync(join(f.home, "attestations"), "utf8")
			.trim()
			.split("\n");
		expect(calls).toHaveLength(1);
		expect(calls[0]).toStartWith(
			[
				`attestation verify ${f.binary}`,
				`--repo ${currentHome}`,
				`--source-ref refs/tags/${latestTag}`,
				`--cert-identity https://github.com/${currentHome}/.github/workflows/router-release-artifacts.yml@refs/tags/${latestTag}`,
				"--deny-self-hosted-runners",
				`--bundle ${f.home}/router-provenance.`,
			].join(" "),
		);
		expect(calls[0]).toEndWith(`/${latestTag}.jsonl`);
		const downloads = f.downloads();
		expect(downloads).toHaveLength(4);
		expect(downloads[3]).toContain(`${bundleBase}${latestTag}.jsonl`);
		expect(existsSync(join(f.home, "executed"))).toBe(false);
		expect(f.run("router-release-run").status).toBe(0);
		expect(readFileSync(join(f.home, "executed"), "utf8")).toBe("executed\n");
	});

	it("verifies an earlier release when the reader sets binary to it", () => {
		const f = fixture();
		f.installPrevious();
		expect(f.run("router-release-install").status).toBe(0);
		const verified = f.run("router-release-provenance", (script) =>
			script.replace(/binary=.*/, () => `binary="${f.previousBinary}"`),
		);
		expect(verified.status, verified.stderr).toBe(0);
		expect(verified.stdout).toEndWith(
			`Verified ${f.previousBinary} as v9.0.0\n`,
		);
	});

	it.each([
		["the bundle is missing", "bundle-fail", 0],
		["the attestation fails", "attestation-fail", 1],
	])("reports nothing verified when %s", (_, mode, attempts) => {
		const f = fixture(mode);
		f.installPrevious();
		const result = f.run("router-release-provenance");
		expect(result.status).not.toBe(0);
		expect(result.stdout).not.toContain("Verified");
		const calls = join(f.home, "attestations");
		expect(
			existsSync(calls)
				? readFileSync(calls, "utf8").trim().split("\n").length
				: 0,
		).toBe(attempts);
	});

	it.each([
		["another repository", '--repo "$repo"', "--repo StartupBros/hov-router"],
		["an owner-only policy", '--repo "$repo"', "--owner StartupBros-com"],
		["a branch build", '"refs/tags/$tag"', "refs/heads/main"],
		["another workflow", "router-release-artifacts.yml", "other.yml"],
		["self-hosted runners", "--deny-self-hosted-runners", ""],
		["a lookup without the bundle", '--bundle "$bundle"', ""],
		["another release's bundle", "nance/$tag.jsonl", "nance/v8.4.0.jsonl"],
	])("does not accept %s in place of its policy", (_, from, to) => {
		const f = fixture();
		f.installPrevious();
		expect(f.run("router-release-provenance").status).toBe(0);
		expect(block("router-release-provenance")).toContain(from);
		const result = f.run("router-release-provenance", (script) =>
			script.replace(from, to),
		);
		expect(result.status).not.toBe(0);
		expect(result.stdout).not.toContain("Verified");
	});

	it("keeps a committed bundle for every documented release, one bundle per file", () => {
		// Bundles are never deleted (older guide copies fetch them from main), so a
		// committed file may outlive its block; each still holds one named bundle.
		const files = readdirSync(join(root, "docs/provenance"));
		for (const release of provenanceReleases)
			expect(files).toContain(`${release.tag}.jsonl`);
		for (const file of files) {
			expect(file).toMatch(/^v\d+\.\d+\.\d+\.jsonl$/);
			const lines = readFileSync(
				join(root, "docs/provenance", file),
				"utf8",
			).split("\n");
			expect(lines, file).toHaveLength(2);
			expect(lines[1], file).toBe("");
			expect(JSON.parse(lines[0]).mediaType, file).toBe(
				"application/vnd.dev.sigstore.bundle.v0.3+json",
			);
		}
	});

	it("keeps the 6.2.1 evidence, the first release signed in the organization", () => {
		for (const pin of [
			"453439321",
			release621Sha,
			"refs/tags/v6.2.1",
			"774423044",
			"d6af6b2fa24873b6876ffd86bd41513f97536160bf7cd75670f1393e8edc2011",
			"774423382",
			"7f568e6a94d8b6e584a65a1417050d88767c3c1d1d5012a820bd5da749d8ae07",
			"774422735",
			"8b79b1669b6ba39c87467d41098da165cb0386fe6bc09ebe9ac5ae890db2e34e",
		])
			expect(releaseGuide).toContain(pin);
		expect(releaseGuide).toContain("### Verify release 6.2.1\n");
		expect(releaseGuide).toContain("[its own heading](#verify-release-621)");
	});

	it("tells a reader of each kept block what to change in the install block", () => {
		for (const tag of ["v6.2.1", "v3.7.1"]) {
			const section = releaseGuide
				.split(`### Verify release ${tag.slice(1)}\n`)[1]
				.split(`<!-- router-release-provenance-${tag} -->`)[0]
				.replace(/\s+/g, " ");
			expect(section).toContain(`\`release=${tag}\` in place of the lookup`);
			expect(section).toContain(
				`\`${releaseAssetName(tag)}\` in place of \`hov-router-linux-amd64\` in both places`,
			);
		}
	});

	it("keeps the 3.7.1 evidence for installs that stay on PostgreSQL", () => {
		for (const pin of [
			"423574844",
			"6b88f789e30c3a86ee918d35a6673e7be12f9243",
			"refs/tags/v3.7.1",
			"f6e6ee137d0766eb6df9d6c76d264603e9696c12797e1570b8ad6b9648d0b12c",
		])
			expect(releaseGuide).toContain(pin);
		expect(migrationGuide).toContain(
			"hov-router-releases.md#verify-release-371",
		);
	});

	it("pins historical release and asset evidence independently of the new display name", () => {
		for (const pin of [
			"418096444",
			historicalSha,
			"refs/tags/v3.6.2",
			"658578101",
			"97965536",
			historicalDigest,
			"658578455",
			"a90aa5f71ba5ae9f4b255e487c2afc80f39d44bc70a6193da43d83f4b05dc60b",
			"658577847",
			"dee851d757ec92a28946c838a11919d34bf2fc4755613e67b34bd1e3cdf70b29",
		])
			expect(releaseGuide).toContain(pin);
		expect(releaseGuide).toContain("wstack Router v3.6.2");
		expect(releaseGuide).toContain("v1:startupbros-wstack-router-binary");
	});

	for (const release of provenanceReleases) {
		describe(release.tag, () => {
			const policy = () => block(release.marker);
			const otherSigners = signingIdentities.filter(
				(identity) => identity !== release.signer,
			);
			const binaryCheck = String.raw`printf '%s  %s\n' "$digest" "$binary" | sha256sum --check --strict -`;
			const fetch = `curl -q --fail --location --proto '=https' --proto-redir '=https'`;
			const bundleCheck = String.raw`printf '%s  %s\n' "$bundle_sha" "$bundle" | sha256sum --check --strict -`;
			const verify = 'gh attestation verify "$binary"';

			it("pins the signer's exact policy and checks each input before using it", () => {
				const text = policy();
				for (const pin of [
					`binary="$HOME/${release.binary}"`,
					`source_sha=${release.sha}`,
					`digest=${release.digest}`,
					binaryCheck,
					fetch,
					release.bundleUrl,
					bundleCheck,
					verify,
					`--repo ${release.signer}`,
					'--source-digest "$source_sha"',
					`--source-ref refs/tags/${release.tag}`,
					`--cert-identity https://github.com/${release.signer}/.github/workflows/router-release-artifacts.yml@refs/tags/${release.tag}`,
					'--signer-digest "$source_sha"',
					"--deny-self-hosted-runners",
					'--bundle "$bundle"',
				])
					expect(text).toContain(pin);
				// The binary's checksum first, then the bundle and its checksum, then gh.
				const order = [binaryCheck, release.bundleUrl, bundleCheck, verify].map(
					(pin) => text.indexOf(pin),
				);
				expect(order).toEqual([...order].sort((a, b) => a - b));
				// No lookup by repository or owner, and no other identity's certificate.
				expect(text).not.toContain("attestation download");
				for (const other of otherSigners)
					expect(text).not.toContain(`github.com/${other}/.github`);
			});

			it("commits the bundle its block pins, signed for the release's binary and manifest", () => {
				const bytes = readFileSync(
					join(root, "docs/provenance", `${release.tag}.jsonl`),
				);
				expect(policy()).toContain(`bundle_sha=${sha256(bytes)}`);
				const lines = bytes.toString("utf8").split("\n");
				expect(lines).toHaveLength(2);
				expect(lines[1]).toBe("");
				const bundle = JSON.parse(lines[0]);
				expect(bundle.mediaType).toBe(
					"application/vnd.dev.sigstore.bundle.v0.3+json",
				);
				const statement = JSON.parse(
					Buffer.from(bundle.dsseEnvelope.payload, "base64").toString("utf8"),
				);
				expect(statement.predicateType).toBe("https://slsa.dev/provenance/v1");
				expect(statement.subject).toEqual([
					{
						name: releaseAssetName(release.tag),
						digest: { sha256: release.digest },
					},
					{
						name: "release-manifest.json",
						digest: { sha256: release.manifestDigest },
					},
				]);
				expect(
					statement.predicate.buildDefinition.externalParameters.workflow,
				).toEqual({
					ref: `refs/tags/${release.tag}`,
					repository: `https://github.com/${release.signer}`,
					path: ".github/workflows/router-release-artifacts.yml",
				});
				expect(releaseGuide).toContain(release.manifestDigest);
			});

			it("verifies the committed bundle under the signer's identity before execution", () => {
				const f = fixture();
				const binary = f.install(release);
				const verified = f.run(release.marker, undefined, release.runLine);
				expect(verified.status, verified.stderr).toBe(0);
				const calls = readFileSync(join(f.home, "attestations"), "utf8")
					.trim()
					.split("\n");
				expect(calls).toHaveLength(1);
				expect(calls[0]).toStartWith(
					`attestation verify ${binary} --repo ${release.signer} `,
				);
				expect(calls[0]).toEndWith(`/${release.tag}.jsonl`);
				const downloads = readFileSync(join(f.home, "downloads"), "utf8")
					.trim()
					.split("\n");
				expect(downloads).toHaveLength(1);
				expect(downloads[0]).toContain(release.bundleUrl);
				expect(readFileSync(join(f.home, "executed"), "utf8")).toBe(
					"executed\n",
				);
			});

			it("rejects changed binary bytes before fetching the bundle", () => {
				const f = fixture();
				writeFileSync(f.install(release), "tampered bytes\n");
				expect(
					f.run(release.marker, undefined, release.runLine).status,
				).not.toBe(0);
				expect(existsSync(join(f.home, "downloads"))).toBe(false);
				expect(existsSync(join(f.home, "attestations"))).toBe(false);
				expect(existsSync(join(f.home, "executed"))).toBe(false);
			});

			for (const mode of ["bundle-fail", "bad-bundle"]) {
				it(`stops on ${mode} before attestation or execution`, () => {
					const f = fixture(mode);
					f.install(release);
					expect(
						f.run(release.marker, undefined, release.runLine).status,
					).not.toBe(0);
					expect(existsSync(join(f.home, "attestations"))).toBe(false);
					expect(existsSync(join(f.home, "executed"))).toBe(false);
				});
			}

			it("stops on a failed attestation before execution", () => {
				const f = fixture("attestation-fail");
				f.install(release);
				expect(
					f.run(release.marker, undefined, release.runLine).status,
				).not.toBe(0);
				expect(
					readFileSync(join(f.home, "attestations"), "utf8").trim().split("\n"),
				).toHaveLength(1);
				expect(existsSync(join(f.home, "executed"))).toBe(false);
			});

			const otherRelease =
				provenanceReleases[
					(provenanceReleases.indexOf(release) + 1) % provenanceReleases.length
				];
			const mutations: [string, string, string][] = [
				...otherSigners.flatMap((other): [string, string, string][] => [
					[
						`${other} as verification repository`,
						`--repo ${release.signer}`,
						`--repo ${other}`,
					],
					[
						`${other}'s certificate`,
						`--cert-identity https://github.com/${release.signer}/`,
						`--cert-identity https://github.com/${other}/`,
					],
				]),
				[
					"owner-only policy",
					`--repo ${release.signer}`,
					`--owner ${release.signer.split("/")[0]}`,
				],
				[
					"short source SHA",
					'--source-digest "$source_sha"',
					`--source-digest ${release.sha.slice(0, 7)}`,
				],
				[
					"wrong signer SHA",
					'--signer-digest "$source_sha"',
					`--signer-digest ${"b".repeat(40)}`,
				],
				[
					"wrong tag",
					`--source-ref refs/tags/${release.tag}`,
					"--source-ref refs/heads/main",
				],
				["self-hosted runner allowance", "--deny-self-hosted-runners", ""],
				["a lookup without the committed bundle", '--bundle "$bundle"', ""],
				[
					"a different local bundle",
					'--bundle "$bundle"',
					'--bundle "$bundle_dir/other.jsonl"',
				],
				["another release's bundle", release.bundleUrl, otherRelease.bundleUrl],
			];
			for (const [label, from, to] of mutations) {
				it(`rejects ${label} before execution`, () => {
					const f = fixture();
					f.install(release);
					expect(policy()).toContain(from);
					const result = f.run(
						release.marker,
						(script) => script.replace(from, to),
						release.runLine,
					);
					expect(result.status).not.toBe(0);
					expect(existsSync(join(f.home, "executed"))).toBe(false);
				});
			}
		});
	}
});

// A guide table's rows verify with one kept block, changed as the table says:
// set binary, source_sha, digest and bundle_sha from the row, then change every
// tag of the kept block to the row's.
function describeTable(table: {
	title: string;
	heading: string;
	rows: typeof tableReleases;
	signer: string;
	blockTag: string;
	extra?: () => void;
}) {
	const version = table.blockTag.slice(1);
	const template = `router-release-provenance-${table.blockTag}`;
	const asRow = (row: (typeof tableReleases)[number]) => (script: string) => {
		const values: Record<string, string> = {
			binary: `"$HOME/${row.binary}"`,
			source_sha: row.sha,
			digest: row.digest,
			bundle_sha: row.bundleSha,
		};
		const set = new Set<string>();
		const lines = script.split("\n").map((line) => {
			const name = line.trim().split("=")[0];
			if (!(name in values) || !line.trim().startsWith(`${name}=`)) return line;
			set.add(name);
			return `  ${name}=${values[name]}`;
		});
		expect([...set].sort()).toEqual(Object.keys(values).sort());
		return lines
			.join("\n")
			.replaceAll(table.blockTag, row.tag)
			.replaceAll(row.digest, row.fixtureDigest);
	};

	describe(table.title, () => {
		it("tells readers to change the block these rows are tested with", () => {
			expect(table.rows.length).toBeGreaterThan(0);
			const section = sectionOf(table.heading).replace(/\s+/g, " ");
			expect(block(template)).toContain(`--repo ${table.signer} `);
			expect(section).toContain(
				`run the [${version} block](#verify-release-${version.replaceAll(".", "")})`,
			);
			expect(section).toContain(
				`change every \`${table.blockTag}\` in the block to that release's tag`,
			);
		});

		table.extra?.();

		for (const row of table.rows) {
			describe(row.tag, () => {
				it("pins the source, binary and bundle that its committed bundle was signed for", () => {
					expect(row.link).toBe(
						`[${row.tag.slice(1)}](https://github.com/${currentHome}/releases/tag/${row.tag})`,
					);
					const bytes = readFileSync(
						join(root, "docs/provenance", `${row.tag}.jsonl`),
					);
					expect(sha256(bytes)).toBe(row.bundleSha);
					const statement = statementOf(row.tag);
					expect(statement.subject[0]).toEqual({
						name: releaseAssetName(row.tag),
						digest: { sha256: row.digest },
					});
					const build = statement.predicate.buildDefinition;
					expect(build.externalParameters.workflow).toEqual({
						ref: `refs/tags/${row.tag}`,
						repository: `https://github.com/${table.signer}`,
						path: ".github/workflows/router-release-artifacts.yml",
					});
					expect(build.resolvedDependencies[0].digest.gitCommit).toBe(row.sha);
				});

				it(`verifies as ${table.signer} with the ${version} block changed as the guide says`, () => {
					const f = fixture();
					const binary = f.install(row);
					const verified = f.run(template, asRow(row), row.runLine);
					expect(verified.status, verified.stderr).toBe(0);
					const calls = readFileSync(join(f.home, "attestations"), "utf8")
						.trim()
						.split("\n");
					expect(calls).toHaveLength(1);
					expect(calls[0]).toStartWith(
						`attestation verify ${binary} --repo ${table.signer} `,
					);
					expect(calls[0]).toEndWith(`/${row.tag}.jsonl`);
					expect(readFileSync(join(f.home, "executed"), "utf8")).toBe(
						"executed\n",
					);
				});
			});
		}
	});
}

describeTable({
	title:
		"documented table of other releases signed before the move (synthetic policy fixture, not cryptographic proof)",
	heading: preMoveHeading,
	rows: tableReleases,
	signer: tableSigner,
	blockTag: "v3.7.1",
	extra: () => {
		// Releases after the last table row need no row: the version-free blocks
		// install and verify them from their bundles, and their own notes pin the
		// values a row would. So each of those bundles must be signed here, for its
		// own tag, and name the binary the install block asks for.
		it("lists every committed bundle up to the last table row, and each later one is signed for its own tag here", () => {
			const last = documentedReleases
				.map((release) => release.tag)
				.sort(byVersion)
				.at(-1) as string;
			const later = committedTags.filter((tag) => byVersion(tag, last) > 0);
			for (const tag of later) {
				const statement = statementOf(tag);
				expect(statement.subject[0].name).toBe("hov-router-linux-amd64");
				expect(
					statement.predicate.buildDefinition.externalParameters.workflow,
				).toEqual({
					ref: `refs/tags/${tag}`,
					repository: `https://github.com/${currentHome}`,
					path: ".github/workflows/router-release-artifacts.yml",
				});
			}
			expect(
				committedTags.filter((tag) => !later.includes(tag)).sort(),
			).toEqual(documentedReleases.map((release) => release.tag).sort());
		});
	},
});

describeTable({
	title:
		"documented table of other releases signed in the organization (synthetic policy fixture, not cryptographic proof)",
	heading: orgHeading,
	rows: orgTableReleases,
	signer: currentHome,
	blockTag: "v6.2.1",
});
