/**
 * Get a drafted release ready to publish. Needs a `gh` login that can see drafts:
 *
 *   bun scripts/router-release-notes.ts vX.Y.Z NOTES.md
 *
 * Checks that the tag's build succeeded, downloads the release's three files,
 * checks them and their signature against the tag, saves the signed record as docs/provenance/vX.Y.Z.jsonl, and writes
 * the "Verify the download" section of NOTES.md. It changes nothing on GitHub.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyReleaseDirectory } from "../apps/cli/prepare-router-release";
import { attestationArguments } from "./router-release-assets";

const REPOSITORY = "StartupBros-com/hov-router";
const HEADING = "## Verify the download";

export function verifySection(release: {
	tag: string;
	sha: string;
	digest: string;
	bundleSha: string;
}): string {
	const { tag, sha, digest, bundleSha } = release;
	return `${HEADING}

Download \`hov-router-linux-amd64\`, \`SHA256SUMS\`, and \`release-manifest.json\` from this release. Before executing the binary, run this block in the directory holding the three files. It needs curl, sha256sum, and a current GitHub CLI, but no GitHub login.

\`\`\`bash
(
  set -eu
  binary=./hov-router-linux-amd64
  source_sha=${sha}
  digest=${digest}
  bundle_sha=${bundleSha}
  printf '%s  %s\\n' "$digest" "$binary" | sha256sum --check --strict -
  sha256sum --check --strict SHA256SUMS
  bundle_dir=$(mktemp -d "\${TMPDIR:-/tmp}/router-provenance.XXXXXX")
  bundle="$bundle_dir/${tag}.jsonl"
  curl -q --fail --location --proto '=https' --proto-redir '=https' \\
    --output "$bundle" https://raw.githubusercontent.com/${REPOSITORY}/refs/heads/main/docs/provenance/${tag}.jsonl
  printf '%s  %s\\n' "$bundle_sha" "$bundle" | sha256sum --check --strict -
  gh attestation verify "$binary" \\
    --repo ${REPOSITORY} \\
    --source-digest "$source_sha" \\
    --source-ref refs/tags/${tag} \\
    --cert-identity https://github.com/${REPOSITORY}/.github/workflows/router-release-artifacts.yml@refs/tags/${tag} \\
    --signer-digest "$source_sha" \\
    --deny-self-hosted-runners \\
    --bundle "$bundle"
)
\`\`\`
`;
}

/** Replace what stands under the notes' one verify heading, up to the next section. */
export function fillVerifySection(notes: string, section: string): string {
	const parts = notes.split(/^(?=## )/m);
	const at = parts.flatMap((part, index) =>
		part.split("\n")[0].trimEnd() === HEADING ? [index] : [],
	);
	if (at.length !== 1)
		throw new Error(`The notes need one "${HEADING}" line, not ${at.length}`);
	parts[at[0]] = at[0] === parts.length - 1 ? section : `${section}\n`;
	return parts.join("");
}

function prepare(tag: string, notesPath: string) {
	if (!/^v\d+\.\d+\.\d+$/.test(tag))
		throw new Error(`Not a release tag: ${tag}`);
	const notes = readFileSync(notesPath, "utf8").replaceAll("\r\n", "\n");
	fillVerifySection(notes, "");
	const work = mkdtempSync(join(tmpdir(), "router-release-notes-"));
	try {
		const gh = (...args: string[]) =>
			execFileSync("gh", args, {
				cwd: work,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "inherit"],
			}).trim();
		const files = join(work, "files");
		mkdirSync(files);
		const release = {
			repository: REPOSITORY,
			version: tag.slice(1),
			ref: `refs/tags/${tag}`,
			sha: gh(
				"api",
				`repos/${REPOSITORY}/git/ref/tags/${tag}`,
				"--jq",
				".object.sha",
			),
		};
		// The build uploads its files before its last checks, so a failed build can
		// leave a complete, signed draft behind.
		const build = gh(
			...["run", "list", "--repo", REPOSITORY],
			...["--workflow", "router-release-artifacts.yml"],
			...["--branch", tag, "--commit", release.sha, "--limit", "1"],
			...["--json", "status,conclusion"],
			...[
				"--jq",
				'.[0] | .conclusion // "" | if . == "" then "not finished" else . end',
			],
		);
		if (build !== "success")
			throw new Error(`The build of ${tag} did not succeed: ${build}`);
		gh("release", "download", tag, "--repo", REPOSITORY, "--dir", files);
		const binary = join(files, "hov-router-linux-amd64");
		const digest = createHash("sha256")
			.update(readFileSync(binary))
			.digest("hex");

		// A committed record is never rewritten: installs in the wild download it.
		const record = join(import.meta.dir, `../docs/provenance/${tag}.jsonl`);
		let bundle = record;
		if (!existsSync(record)) {
			gh("attestation", "download", binary, "--repo", REPOSITORY);
			bundle = join(work, `sha256:${digest}.jsonl`);
		}
		const bytes = readFileSync(bundle);
		const signatures = bytes.toString("utf8").trim().split("\n").length;
		if (signatures !== 1)
			throw new Error(`The signed record holds ${signatures} bundles, not one`);
		for (const name of ["hov-router-linux-amd64", "release-manifest.json"])
			gh(...attestationArguments(join(files, name), release, bundle));
		// Runs the binary, so only after its signature has been checked.
		verifyReleaseDirectory(files, release);

		if (bundle !== record) copyFileSync(bundle, record);
		writeFileSync(
			notesPath,
			fillVerifySection(
				notes,
				verifySection({
					tag,
					sha: release.sha,
					digest,
					bundleSha: createHash("sha256").update(bytes).digest("hex"),
				}),
			),
		);
		console.log(`${tag} at ${release.sha}: files and signature verified`);
		console.log(`Record: docs/provenance/${tag}.jsonl`);
		console.log(`Filled "${HEADING}" in ${notesPath}`);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	const [tag, notesPath, ...extra] = process.argv.slice(2);
	if (!tag || !notesPath || extra.length) {
		console.error("Usage: bun scripts/router-release-notes.ts vX.Y.Z NOTES.md");
		process.exit(2);
	}
	prepare(tag, notesPath);
}
