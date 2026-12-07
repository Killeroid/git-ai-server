/** Joins class names, skipping the ones a CSS module lookup left undefined. */
export function cx(...names: (string | false | undefined)[]): string {
  return names.filter((n): n is string => typeof n === "string" && n !== "").join(" ");
}
