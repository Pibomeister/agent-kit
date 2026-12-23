/**
 * Client lanes: repositories whose prompts the correction capture leaves out entirely. A prompt in
 * one records nothing, not even a fingerprint. The names come from `LearnConfig.clientLanes`.
 *
 * A lane matches a repository's directory name, its project name, or the host or a path segment of
 * one of its remotes, so a client's own forge such as `git.acme.example` counts as well as the
 * owner and repository name. It matches a whole word or a run of
 * words, so `contoso` matches `Contoso`, `contoso-api`, `ContosoApi`, `contoso2` and an owner
 * `contoso-org`, and does not match `contosonation`. A name's words are split at separators, and
 * also at case and letter-digit boundaries, so the lanes `northwind` and `north-wind` both match
 * `NorthWind`, `north-wind` and `North_Wind`.
 */
import { basename } from "node:path";
import { run } from "../core/proc.ts";

function words(name: string): string[] {
  return name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
}

function splitWords(name: string): string[] {
  return words(
    name
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .replace(/([a-zA-Z])(\d)/g, "$1 $2")
      .replace(/(\d)([a-zA-Z])/g, "$1 $2"),
  );
}

/**
 * Whether `lane` names `name`: the lane, with its separators dropped, spells a run of the name's
 * words next to each other.
 */
export function laneMatches(lane: string, name: string): boolean {
  const want = words(lane).join("");
  if (want === "") return false;
  const have = splitWords(name);
  for (let start = 0; start < have.length; start += 1) {
    let joined = "";
    for (let end = start; end < have.length && joined.length < want.length; end += 1) {
      joined += have[end];
      if (joined === want) return true;
    }
  }
  return false;
}

/**
 * The names in a remote URL: its host without user or port, then its path segments, which are the
 * owner and repository on a forge and every directory for a local path.
 */
export function remoteNames(url: string): string[] {
  const trimmed = url.trim().replace(/\.git\/?$/, "");
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?([^/:]*)(?::\d*)?(\/.*)?$/i.exec(trimmed);
  const scp = scheme === null ? /^(?:[^/@:]+@)?([^/:]+):(.*)$/.exec(trimmed) : null;
  const match = scheme ?? scp;
  const host = match?.[1] ?? "";
  const path = match !== null ? (match[2] ?? "") : trimmed;
  return [host, ...path.split(/[\\/]/)].filter((segment) => segment !== "");
}

/** The remote URLs of the repository at `root`; empty when git cannot say. */
function remoteUrls(root: string): string[] {
  const result = run(["git", "-C", root, "config", "--get-regexp", "^remote\\..*\\.url$"], { timeoutMs: 10_000 });
  if (result.code !== 0) return [];
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes(" "))
    .map((line) => line.slice(line.indexOf(" ") + 1).trim());
}

/** The client lane the repository at `root` belongs to, or null. Reads git only when no local name matches. */
export function clientLaneOf(lanes: readonly string[], root: string, project: string | null): string | null {
  if (lanes.length === 0) return null;
  const local = [basename(root), ...(project === null ? [] : [project])];
  const named = lanes.find((lane) => local.some((name) => laneMatches(lane, name)));
  if (named !== undefined) return named;
  const remote = remoteUrls(root).flatMap(remoteNames);
  return lanes.find((lane) => remote.some((name) => laneMatches(lane, name))) ?? null;
}
