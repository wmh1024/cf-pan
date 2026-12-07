import { CheckIcon, ChevronsUpDownIcon } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { t } from "@/lib/i18n";
import type { DriverManifest } from "@/lib/types";
import { cn } from "@/lib/utils";

interface Props {
  drivers: DriverManifest[];
  value: string;
  onChange: (name: string) => void;
  disabled?: boolean;
}

/** Searchable driver selector: matches display name, id and OpenList driver names. */
export function DriverPicker({ drivers, value, onChange, disabled }: Props) {
  const [open, setOpen] = useState(false);
  const current = drivers.find((d) => d.name === value);
  const sorted = [...drivers].sort((a, b) => a.displayName.localeCompare(b.displayName, "zh-CN"));
  const groups: [string, DriverManifest[]][] = [
    [t("内置驱动"), sorted.filter((d) => !d.remote)],
    [t("远程插件"), sorted.filter((d) => d.remote)],
  ];

  return (
    <Popover open={open} onOpenChange={setOpen} modal>
      <PopoverTrigger asChild>
        <Button variant="outline" role="combobox" aria-expanded={open} disabled={disabled} className="w-full justify-between font-normal">
          {current ? current.displayName : <span className="text-muted-foreground">{t("选择存储类型（共 {count} 种）", { count: drivers.length })}</span>}
          <ChevronsUpDownIcon className="opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-(--radix-popover-trigger-width) p-0" align="start">
        <Command>
          <CommandInput placeholder={t("搜索：名称 / OpenList 驱动名…")} />
          <CommandList className="max-h-80">
            <CommandEmpty>{t("没有匹配的驱动")}</CommandEmpty>
            {groups.map(
              ([label, list]) =>
                list.length > 0 && (
                  <CommandGroup key={label} heading={label}>
                    {list.map((d) => (
                      <CommandItem
                        key={d.name}
                        value={d.name}
                        keywords={[d.displayName, ...(d.openlist ?? []), d.description ?? ""]}
                        onSelect={() => {
                          onChange(d.name);
                          setOpen(false);
                        }}
                      >
                        <CheckIcon className={cn(value === d.name ? "opacity-100" : "opacity-0")} />
                        <span className="truncate">{d.displayName}</span>
                        <span className="ml-auto flex shrink-0 gap-1">
                          {d.openlist?.slice(0, 2).map((o) => (
                            <Badge key={o} variant="secondary" className="font-mono text-[10px]">
                              {o}
                            </Badge>
                          ))}
                        </span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ),
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
