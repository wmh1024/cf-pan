import { ArrowDown, ArrowUp, FolderOpen, MoreHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { fileKind, formatDate, formatSize } from "@/lib/format";
import type { FileItem } from "@/lib/types";
import { ContextActions, DropdownActions, type FileAction } from "./actions";
import { FileIcon } from "./file-icon";
import { t } from "@/lib/i18n";

export type ViewMode = "list" | "grid";
export type SortKey = "name" | "size" | "modified";
export interface SortState {
  key: SortKey;
  desc: boolean;
}

const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

/** Directories first, then by the chosen key. */
export function sortItems(items: FileItem[], sort: SortState): FileItem[] {
  const dir = sort.desc ? -1 : 1;
  return [...items].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    let c = 0;
    if (sort.key === "size") c = a.size - b.size;
    else if (sort.key === "modified") c = (a.modified ?? 0) - (b.modified ?? 0);
    if (c === 0) c = collator.compare(a.name, b.name);
    return c * dir;
  });
}

interface Props {
  items: FileItem[] | undefined;
  loading: boolean;
  view: ViewMode;
  sort: SortState;
  onSortChange: (s: SortState) => void;
  onOpen: (item: FileItem) => void;
  actionsFor: (item: FileItem) => FileAction[];
  /** Enables checkboxes when provided. */
  selection?: { selected: Set<string>; onChange: (s: Set<string>) => void };
  emptyText?: string;
}

export function FileView(props: Props) {
  const { items, loading, view, emptyText } = props;
  if (loading || !items) return view === "grid" ? <GridSkeleton /> : <ListSkeleton />;
  if (items.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 py-20 text-muted-foreground">
        <FolderOpen className="size-10 opacity-40" />
        <p className="text-sm">{emptyText ?? t("此文件夹为空")}</p>
      </div>
    );
  }
  return view === "grid" ? <GridView {...props} items={items} /> : <ListView {...props} items={items} />;
}

function RowMenu({ actions }: { actions: FileAction[] }) {
  if (actions.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={t("更多操作")} onClick={(e) => e.stopPropagation()}>
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
        <DropdownActions actions={actions} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function WithContextMenu({ actions, children }: { actions: FileAction[]; children: React.ReactElement }) {
  if (actions.length === 0) return children;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextActions actions={actions} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

function toggle(set: Set<string>, key: string): Set<string> {
  const next = new Set(set);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

function ListView({ items, sort, onSortChange, onOpen, actionsFor, selection }: Props & { items: FileItem[] }) {
  const allSelected = !!selection && items.length > 0 && items.every((i) => selection.selected.has(i.path));
  const someSelected = !!selection && !allSelected && items.some((i) => selection.selected.has(i.path));

  const SortHead = ({ k, label, className }: { k: SortKey; label: string; className?: string }) => (
    <TableHead className={className}>
      <button
        type="button"
        className="inline-flex items-center gap-1 hover:text-foreground"
        onClick={() => onSortChange({ key: k, desc: sort.key === k ? !sort.desc : false })}
      >
        {label}
        {sort.key === k && (sort.desc ? <ArrowDown className="size-3.5" /> : <ArrowUp className="size-3.5" />)}
      </button>
    </TableHead>
  );

  return (
    <Table>
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          {selection && (
            <TableHead className="w-10">
              <Checkbox
                aria-label={t("全选")}
                checked={allSelected ? true : someSelected ? "indeterminate" : false}
                onCheckedChange={(v) => selection.onChange(v ? new Set(items.map((i) => i.path)) : new Set())}
              />
            </TableHead>
          )}
          <SortHead k="name" label={t("名称")} />
          <SortHead k="size" label={t("大小")} className="hidden w-28 sm:table-cell" />
          <SortHead k="modified" label={t("修改时间")} className="hidden w-44 md:table-cell" />
          <TableHead className="w-12" />
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((item) => {
          const actions = actionsFor(item);
          const checked = selection?.selected.has(item.path) ?? false;
          return (
            <WithContextMenu key={item.path} actions={actions}>
              <TableRow data-state={checked ? "selected" : undefined} className="cursor-default" onDoubleClick={() => onOpen(item)}>
                {selection && (
                  <TableCell>
                    <Checkbox
                      aria-label={t("选择 {name}", { name: item.name })}
                      checked={checked}
                      onCheckedChange={() => selection.onChange(toggle(selection.selected, item.path))}
                    />
                  </TableCell>
                )}
                <TableCell className="max-w-0">
                  <button
                    type="button"
                    className="flex w-full min-w-0 items-center gap-2.5 text-left hover:underline"
                    onClick={() => onOpen(item)}
                  >
                    <FileIcon item={item} className="size-5 shrink-0" />
                    <span className="truncate">{item.name}</span>
                  </button>
                </TableCell>
                <TableCell className="hidden text-muted-foreground tabular-nums sm:table-cell">
                  {item.isDir ? "-" : formatSize(item.size)}
                </TableCell>
                <TableCell className="hidden text-muted-foreground tabular-nums md:table-cell">{formatDate(item.modified)}</TableCell>
                <TableCell className="text-right">
                  <RowMenu actions={actions} />
                </TableCell>
              </TableRow>
            </WithContextMenu>
          );
        })}
      </TableBody>
    </Table>
  );
}

function GridView({ items, onOpen, actionsFor, selection }: Props & { items: FileItem[] }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-3">
      {items.map((item) => {
        const actions = actionsFor(item);
        const checked = selection?.selected.has(item.path) ?? false;
        const showThumb = !item.isDir && (item.thumb || (fileKind(item) === "image" && item.url));
        return (
          <WithContextMenu key={item.path} actions={actions}>
            <div
              className={cn(
                "group relative flex flex-col items-center gap-2 rounded-xl border bg-card p-3 transition-colors hover:bg-muted/60",
                checked && "border-primary bg-muted",
              )}
              onDoubleClick={() => onOpen(item)}
            >
              {selection && (
                <Checkbox
                  aria-label={t("选择 {name}", { name: item.name })}
                  className={cn("absolute top-2 left-2 bg-background", !checked && "opacity-0 group-hover:opacity-100")}
                  checked={checked}
                  onCheckedChange={() => selection.onChange(toggle(selection.selected, item.path))}
                />
              )}
              <div className="absolute top-1 right-1 opacity-0 group-hover:opacity-100 has-aria-expanded:opacity-100">
                <RowMenu actions={actions} />
              </div>
              <button type="button" className="flex w-full flex-col items-center gap-2" onClick={() => onOpen(item)}>
                <div className="flex aspect-square w-full items-center justify-center overflow-hidden rounded-lg bg-muted/50">
                  {showThumb ? (
                    <img src={item.thumb || item.url} alt="" loading="lazy" className="size-full object-cover" />
                  ) : (
                    <FileIcon item={item} className="size-12" />
                  )}
                </div>
                <span className="line-clamp-2 w-full text-center text-xs break-all" title={item.name}>
                  {item.name}
                </span>
              </button>
            </div>
          </WithContextMenu>
        );
      })}
    </div>
  );
}

function ListSkeleton() {
  return (
    <div className="space-y-2 py-2">
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className="flex items-center gap-3 px-2">
          <Skeleton className="size-5 rounded" />
          <Skeleton className="h-4 flex-1" />
          <Skeleton className="hidden h-4 w-20 sm:block" />
          <Skeleton className="hidden h-4 w-36 md:block" />
        </div>
      ))}
    </div>
  );
}

function GridSkeleton() {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-3">
      {Array.from({ length: 12 }, (_, i) => (
        <Skeleton key={i} className="aspect-[4/5] rounded-xl" />
      ))}
    </div>
  );
}
