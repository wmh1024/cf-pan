import type { ReactNode } from "react";
import { ContextMenuItem, ContextMenuSeparator } from "@/components/ui/context-menu";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";

/** A menu action for a file item; `null` entries render as separators. */
export type FileAction = {
  key: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  destructive?: boolean;
} | null;

export function DropdownActions({ actions }: { actions: FileAction[] }) {
  return actions.map((a, i) =>
    a ? (
      <DropdownMenuItem key={a.key} variant={a.destructive ? "destructive" : "default"} onSelect={a.onSelect}>
        {a.icon}
        {a.label}
      </DropdownMenuItem>
    ) : (
      <DropdownMenuSeparator key={`sep-${i}`} />
    ),
  );
}

export function ContextActions({ actions }: { actions: FileAction[] }) {
  return actions.map((a, i) =>
    a ? (
      <ContextMenuItem key={a.key} variant={a.destructive ? "destructive" : "default"} onSelect={a.onSelect}>
        {a.icon}
        {a.label}
      </ContextMenuItem>
    ) : (
      <ContextMenuSeparator key={`sep-${i}`} />
    ),
  );
}
