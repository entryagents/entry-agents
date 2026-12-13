/**
 * Unified file-type icons powered by `@react-symbols/icons` (VS Code Symbols
 * theme) so chat file links, file summary cards, workspace file tree, open
 * tabs, and git review all render the exact same real language/file logos.
 */

import {
  DefaultFileIcon,
  FileIcon as SymbolsFileIcon,
} from "@react-symbols/icons/utils";
import { Folder, FolderOpen } from "lucide-react";
import type { SVGProps } from "react";
import { cn } from "@/lib/utils";

type IconProps = SVGProps<SVGSVGElement>;

export function FolderIcon(props: IconProps) {
  return (
    <Folder
      {...props}
      className={cn("text-muted-foreground", props.className)}
    />
  );
}

export function FolderOpenIcon(props: IconProps) {
  return (
    <FolderOpen
      {...props}
      className={cn("text-muted-foreground", props.className)}
    />
  );
}

export function GenericFileIcon(props: IconProps) {
  return (
    <DefaultFileIcon
      width={16}
      height={16}
      {...props}
      className={cn("shrink-0", props.className)}
    />
  );
}

/**
 * Returns the real VS Code Symbols SVG icon for a given file path or filename.
 * Strips query/hash suffixes and uses basename so paths like
 * `apps/web/README.md#L10` resolve cleanly to the Markdown logo.
 */
export function getFileIcon(filename: string, props: IconProps = {}) {
  const clean = filename.split(/[?#]/)[0] ?? filename;
  const basename = clean.split("/").pop()?.trim() ?? clean.trim();

  if (!basename) {
    return <GenericFileIcon {...props} />;
  }

  return (
    <SymbolsFileIcon
      fileName={basename}
      autoAssign
      width={16}
      height={16}
      {...props}
      className={cn("shrink-0", props.className)}
    />
  );
}

/**
 * Convenience React component for rendering a consistent file-type logo.
 */
export function FileTypeIcon({
  filename,
  path,
  ...rest
}: { filename?: string; path?: string } & IconProps) {
  return getFileIcon(filename ?? path ?? "", rest);
}
