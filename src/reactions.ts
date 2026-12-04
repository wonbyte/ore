// Reactions: a fixed set of emoji that signed-in readers put on an issue,
// a pull request or an issue comment, one of each per person. Kept free of
// imports so the web UI shows them as the API stores them.

export const REACTION_EMOJI = {
  "+1": "\u{1F44D}",
  "-1": "\u{1F44E}",
  laugh: "\u{1F604}",
  hooray: "\u{1F389}",
  confused: "\u{1F615}",
  heart: "\u{2764}\u{FE0F}",
  rocket: "\u{1F680}",
  eyes: "\u{1F440}",
} as const;

export type Reaction = keyof typeof REACTION_EMOJI;

export const REACTIONS = Object.keys(REACTION_EMOJI) as readonly Reaction[];

// Who reacted with each, in the order they did.
export type Reactions = { readonly [K in Reaction]?: readonly string[] };

// People per reaction on one thing.
export const MAX_REACTORS = 200;

export function isReaction(value: string): value is Reaction {
  return Object.hasOwn(REACTION_EMOJI, value);
}

// The reactions with `login`'s `reaction` added (`on`) or taken away;
// the same object when nothing changes, "full" when no one more fits.
export function react(
  reactions: Reactions | undefined,
  reaction: Reaction,
  login: string,
  on: boolean,
): Reactions | "full" {
  const current = reactions ?? {};
  const people = current[reaction] ?? [];
  if (people.includes(login) === on) return current;
  if (on && people.length >= MAX_REACTORS) return "full";
  const next = on ? [...people, login] : people.filter((p) => p !== login);
  const { [reaction]: _gone, ...rest } = current;
  return next.length === 0 ? rest : { ...rest, [reaction]: next };
}
