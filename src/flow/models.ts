/** Lowercase and drop everything but letters/digits, so "nano-banana-pro" ≈ "🍌 Nano Banana Pro". */
export const normalizeName = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]/g, "");

export type ModelMatch = { match: string; error?: undefined } | { match?: undefined; error: string };

/**
 * Pick one of Flow's model names for a loose query.
 *
 * Order matters: an exact (normalised) match wins, so "Nano Banana 2" selects "Nano Banana 2" rather than
 * "Nano Banana 2 Lite" or "Nano Banana 2.1", which merely contain it. Otherwise a query that matches exactly one
 * option is accepted, as a substring ("pro") or as a set of words ("veo fast"); several candidates are an error the caller can show
 * verbatim, since guessing would silently spend credits on the wrong model.
 */
export function resolveModel(options: string[], query: string): ModelMatch {
  const list = options.map((o) => o.trim()).filter(Boolean);
  const target = normalizeName(query);
  if (target.length === 0) return { error: `Empty model name. Options: ${list.join(", ")}` };

  const exact = list.filter((o) => normalizeName(o) === target);
  if (exact.length >= 1) return { match: exact[0] };

  // Substring first ("pro"); failing that, every word of the query must appear somewhere in the name, which
  // lets "veo fast" find "Veo 3.1 - Fast" even though a version number sits between the words.
  const words = query.split(/[\s\-_/]+/).map(normalizeName).filter(Boolean);
  let partial = list.filter((o) => normalizeName(o).includes(target));
  if (partial.length === 0 && words.length > 1) partial = list.filter((o) => words.every((w) => normalizeName(o).includes(w)));
  if (partial.length === 1) return { match: partial[0] };
  if (partial.length > 1) return { error: `"${query}" is ambiguous: ${partial.join(", ")}.` };
  return { error: `No model matches "${query}". Options: ${list.join(", ")}` };
}
