// Telling the user when the software behind their Djinni has changed since
// this device last signed in: what changed, and where to read the change.
// The versions seen are kept with the account on this device.

/** Each as "owner/repo@tag", or "" when not known. */
export interface Software {
  keykeeper: string;
  bunker: string;
  perimeter: string;
}

export type Part = keyof Software;

export interface Change {
  part: Part;
  repo: string;
  /** The tag last seen on this device, or "" if none was recorded. */
  from: string;
  to: string;
  /** Where the new release is published. */
  release: string;
  /** Every change between the two, when both are known and from one repository. */
  compare: string;
}

const split = (name: string) => {
  const at = name.indexOf("@");
  return at < 0 ? { repo: name, tag: "" } : { repo: name.slice(0, at), tag: name.slice(at + 1) };
};

const PARTS: Part[] = ["keykeeper", "bunker", "perimeter"];
const GITHUB = /^[\w.-]+\/[\w.-]+$/;
const TAG = /^[\w.-]+$/;

/** What differs between what this device last saw and what runs now. Parts not known now are left out. */
export function changes(seen: Partial<Software> | undefined, now: Software): Change[] {
  const out: Change[] = [];
  for (const part of PARTS) {
    const current = now[part];
    if (!current || seen?.[part] === current) continue;
    const { repo, tag } = split(current);
    const before = split(seen?.[part] ?? "");
    const linkable = GITHUB.test(repo) && TAG.test(tag);
    out.push({
      part,
      repo,
      from: before.tag,
      to: tag,
      release: linkable ? `https://github.com/${repo}/releases/tag/${tag}` : "",
      compare: linkable && before.repo === repo && TAG.test(before.tag) ? `https://github.com/${repo}/compare/${before.tag}...${tag}` : "",
    });
  }
  return out;
}
