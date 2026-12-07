// Checks that the keykeeper is the released code running in an enclave, and
// gives back the only way the PWA may then talk to it.
//
// The check is Tinfoil's: the enclave's hardware quote, the Sigstore record
// of the release it claims to run, and the pin below must all agree. Requests
// then go through EHBP, encrypted to a key that the quote vouches for, so
// nothing between this page and the enclave (Tinfoil's proxy included) can
// read or answer them.

export interface KeykeeperProof {
  /** The pin this build was made with, for example "ahrussell/djinn@v0.1.1". */
  pin: string;
  repo: string;
  tag: string;
  /** Digest of the release's measured configuration. */
  codeDigest: string;
  verifiedAt: string;
}

export interface VerifiedKeykeeper {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  proof: KeykeeperProof;
}

export class AttestationError extends Error {}

/** What the page's footer says about a verified keykeeper: only what the proof holds. */
export interface ProofSummary {
  /** The repository and release, for example "ahrussell/djinn v0.1.2". */
  release: string;
  /** Where that release is published. */
  url: string;
  /** The measured code digest, shortened: "sha256:1a2b3c4d…5e6f". */
  digest: string;
  /** The time of day it was checked, in the reader's locale; "" if the proof carries no usable time. */
  checked: string;
}

export function shortDigest(digest: string): string {
  const hex = digest.replace(/^sha256:/, "");
  return `sha256:${hex.length > 14 ? `${hex.slice(0, 8)}…${hex.slice(-4)}` : hex}`;
}

export function summariseProof(proof: KeykeeperProof, locale?: string): ProofSummary {
  // The tag the enclave's report names; failing that, the release the build pinned.
  const pinned = proof.pin.slice(proof.pin.indexOf("@") + 1);
  const tag = proof.tag || (pinned.startsWith("sha256:") ? "" : pinned);
  const at = new Date(proof.verifiedAt);
  return {
    release: tag ? `${proof.repo} ${tag}` : proof.repo,
    url: `https://github.com/${proof.repo}${tag ? `/releases/tag/${encodeURIComponent(tag)}` : ""}`,
    digest: shortDigest(proof.codeDigest),
    checked: Number.isNaN(at.getTime()) ? "" : at.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }),
  };
}

/** A pin must name a release: a bare repository would accept any version of it. */
export function parsePin(pin: string): { repo: string; ref: string } {
  const match = /^([\w.-]+\/[\w.-]+)@(v[\w.-]+|sha256:[0-9a-f]{64})$/.exec(pin);
  if (!match) throw new AttestationError(`"${pin}" is not a release pin like owner/repo@v1.2.3.`);
  return { repo: match[1]!, ref: match[2]! };
}

export async function verifyKeykeeper(base: string, pin: string): Promise<VerifiedKeykeeper> {
  const { repo } = parsePin(pin);
  const host = new URL(base).host;
  try {
    const { EnclaveHTTPClient } = await import("../vendor/tinfoil.js");
    const client = await EnclaveHTTPClient.create(host, { kind: "repoPin", repo: pin }, { transport: { kind: "ehbp" } });
    const report = client.currentVerification().toJSON();
    const failed = report.steps.find((step) => step.status !== "passed");
    const facts = report.verified_facts;
    if (failed) throw new Error(`the ${failed.layer} check ${failed.status}`);
    if (facts.config_repo !== repo || !facts.code_digest) throw new Error("the report does not name the pinned repository");
    return {
      fetch: (url, init) => client.fetch(url, init),
      proof: { pin, repo, tag: facts.code_tag ?? "", codeDigest: facts.code_digest, verifiedAt: report.metadata.verified_at },
    };
  } catch (err) {
    throw new AttestationError(err instanceof Error ? err.message : String(err));
  }
}
