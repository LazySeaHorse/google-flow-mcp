import { GFlowError } from "../errors.js";

/**
 * Prompt guard.
 *
 * Aliases are meant to travel only in dedicated parameters (`media`, `refs`, ...), never inside prompt
 * text. If Claude pastes "wren" into a prompt, Flow will happily draw a wren. The alias words are
 * deliberately abstract, so a standalone alias word in a prompt is almost always this mistake.
 */

export class PromptContainsAliasError extends GFlowError {
  readonly aliases: string[];

  constructor(aliases: string[]) {
    const list = aliases.map((a) => `"${a}"`).join(", ");
    super(
      "PROMPT_CONTAINS_ALIAS",
      `The prompt contains ${list}, which ${aliases.length === 1 ? "is a media alias" : "are media aliases"} in this project. ` +
        "Aliases belong in the media/refs parameters, not in prompt text, because Flow would treat them as words to draw. " +
        "Reword the prompt, or pass force=true if the word is intentional."
    );
    this.aliases = aliases;
  }
}

// Words, optionally hyphen-joined (so compound aliases like "wren-ledger" are matched as one unit).
const TOKEN_RE = /[a-z]+(?:-[a-z]+)*/gi;

/** Alias words/compounds from `live` that appear as standalone tokens in `prompt`, in first-seen order. */
export function findAliasLeaks(prompt: string, live: ReadonlySet<string>): string[] {
  if (live.size === 0) return [];
  const hits: string[] = [];
  const seen = new Set<string>();
  for (const match of prompt.matchAll(TOKEN_RE)) {
    const token = match[0].toLowerCase();
    if (live.has(token) && !seen.has(token)) {
      seen.add(token);
      hits.push(token);
    }
  }
  return hits;
}

/** Throws PromptContainsAliasError when the prompt leaks live aliases, unless `force` is set. */
export function assertPromptClean(prompt: string, live: ReadonlySet<string>, force = false): void {
  if (force) return;
  const leaks = findAliasLeaks(prompt, live);
  if (leaks.length > 0) throw new PromptContainsAliasError(leaks);
}
