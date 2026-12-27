import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { VersionSwitcherDropdown } from "./version-switcher-dropdown";

const versions = [
  { versionNumber: 8, files: new Set(["docs/one.ts", "src/two.ts"]) },
  { versionNumber: 9, files: new Set(["src/three.ts"]) },
];

test("all changes and selected turn expose the current selection and exact file count", () => {
  const all = renderToStaticMarkup(
    <VersionSwitcherDropdown
      versions={versions}
      selectedVersionNumber={null}
      totalFilesCount={5}
      onSelect={() => {}}
    />,
  );
  expect(all).toContain(
    'aria-label="Select changes version: All changes, 5 files"',
  );
  expect(all).toContain('role="combobox"');
  const selected = renderToStaticMarkup(
    <VersionSwitcherDropdown
      versions={versions}
      selectedVersionNumber={9}
      totalFilesCount={5}
      onSelect={() => {}}
    />,
  );
  expect(selected).toContain(
    'aria-label="Select changes version: Version 9, 1 file"',
  );
});

test("compact selected version preserves full accessible label and inline provenance", () => {
  const html = renderToStaticMarkup(
    <VersionSwitcherDropdown
      versions={versions}
      selectedVersionNumber={8}
      totalFilesCount={5}
      onSelect={() => {}}
      statusSlot={<span role="status">Recorded edits · no full diff</span>}
    />,
  );
  expect(html).toContain(
    'aria-label="Select changes version: Version 8, 2 files"',
  );
  expect(html).toContain(">v8</span>");
  expect(html).toContain("Recorded edits · no full diff");
  expect(html).toContain("version-select-bar");
});
