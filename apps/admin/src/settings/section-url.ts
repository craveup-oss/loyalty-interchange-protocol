const SECTION_ID = /^[a-z][a-z0-9-]{0,39}$/;

/** `?section=about` opens Settings on About; `?section=overview` on the overview. */
export function sectionFromSearch(search: string): string | undefined {
  const value = new URLSearchParams(search).get("section");
  return value && SECTION_ID.test(value) ? value : undefined;
}

export function searchWithSection(search: string, section: string | undefined): string {
  const parameters = new URLSearchParams(search);
  if (section) parameters.set("section", section);
  else parameters.delete("section");
  const next = parameters.toString();
  return next ? `?${next}` : "";
}

/** Keeps the address in step without adding a history entry or reloading. */
export function showSectionInAddress(section: string | undefined): void {
  const { pathname, search, hash } = window.location;
  const next = searchWithSection(search, section);
  if (next !== search) window.history.replaceState(window.history.state, "", `${pathname}${next}${hash}`);
}
