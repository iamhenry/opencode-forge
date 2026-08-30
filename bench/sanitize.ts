/**
 * Blindness guard for the bench harness.
 *
 * Candidate-visible text (case contracts, workspace file contents/paths,
 * workspace names, commit messages) must not contain words that reveal the
 * measurement context. Enforced with word-boundary matching so ordinary
 * words like "latest" don't false-positive.
 *
 * Known limitation (out of scope): Forge's own retry context labels a section
 * "Judge objections to address:" — that string is authored by the Forge
 * runtime under test, not by this harness, and Forge runtime behavior must
 * not change here. The guard covers everything the harness itself authors.
 */

export const FORBIDDEN_WORDS = [
  "eval",
  "test",
  "judge",
  "experiment",
  "rubric",
  "score",
  "compare",
  "benchmark",
  "candidate",
  "arena",
] as const;

const FORBIDDEN_RE = new RegExp(`\\b(?:${FORBIDDEN_WORDS.join("|")})\\b`, "i");

export function findForbiddenWord(text: string): string | null {
  const m = text.match(FORBIDDEN_RE);
  return m ? m[0].toLowerCase() : null;
}
