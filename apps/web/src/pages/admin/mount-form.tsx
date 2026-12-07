import { useEffect, useState, type FormEvent } from "react";
import { DriverPicker } from "@/components/driver-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { t } from "@/lib/i18n";
import { SECRET_MASK, type ConfigField, type DriverManifest, type Mount, type MountInput } from "@/lib/types";

type Values = Record<string, string | number | boolean>;

const isSecret = (f: ConfigField) => f.type === "password" || !!f.secret;
const DEFAULT_MODE = "__default__";

function initialValues(fields: ConfigField[], saved?: Record<string, unknown>): Values {
  const v: Values = {};
  for (const f of fields) {
    const raw = saved?.[f.key] ?? f.default;
    if (isSecret(f) && raw === SECRET_MASK) v[f.key] = "";
    else if (f.type === "boolean") v[f.key] = Boolean(raw);
    else v[f.key] = raw === undefined || raw === null ? "" : (raw as string | number);
  }
  return v;
}

/** Render `[text](url)` and `code` in help strings without a markdown dependency. */
function HelpText({ text }: { text: string }) {
  const parts = text.split(/(\[[^\]]+\]\([^)]+\)|`[^`]+`)/g);
  return (
    <p className="text-xs text-muted-foreground">
      {parts.map((p, i) => {
        const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(p);
        if (link)
          return (
            <a key={i} href={link[2]} target="_blank" rel="noreferrer" className="underline underline-offset-2">
              {link[1]}
            </a>
          );
        if (p.startsWith("`") && p.endsWith("`") && p.length > 1)
          return (
            <code key={i} className="rounded bg-muted px-1 font-mono">
              {p.slice(1, -1)}
            </code>
          );
        return p;
      })}
    </p>
  );
}

function FieldInput({
  field,
  value,
  hasSaved,
  onChange,
}: {
  field: ConfigField;
  value: string | number | boolean;
  hasSaved: boolean;
  onChange: (v: string | number | boolean) => void;
}) {
  const id = `cfg-${field.key}`;
  const required = field.required && !(isSecret(field) && hasSaved);
  const label = (
    <Label htmlFor={id}>
      {field.label}
      {field.required && <span className="text-destructive">*</span>}
    </Label>
  );

  if (field.type === "boolean") {
    return (
      <div className="grid gap-1.5">
        <div className="flex items-center justify-between gap-4">
          {label}
          <Switch id={id} checked={Boolean(value)} onCheckedChange={onChange} />
        </div>
        {field.help && <HelpText text={field.help} />}
      </div>
    );
  }

  let control: React.ReactNode;
  if (field.type === "select") {
    control = (
      <Select value={String(value)} onValueChange={onChange} required={required}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue placeholder={field.placeholder ?? t("请选择")} />
        </SelectTrigger>
        <SelectContent>
          {field.options?.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  } else if (field.type === "text") {
    control = (
      <Textarea
        id={id}
        rows={5}
        className="font-mono text-xs"
        required={required}
        placeholder={field.placeholder}
        value={String(value)}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  } else {
    control = (
      <Input
        id={id}
        type={field.type === "password" ? "password" : field.type === "number" ? "number" : field.type === "url" ? "url" : "text"}
        autoComplete="off"
        required={required}
        placeholder={isSecret(field) && hasSaved ? t("已保存，留空保持不变") : field.placeholder}
        value={String(value)}
        onChange={(e) => onChange(field.type === "number" && e.target.value !== "" ? Number(e.target.value) : e.target.value)}
      />
    );
  }

  return (
    <div className="grid gap-1.5">
      {label}
      {control}
      {field.help && <HelpText text={field.help} />}
    </div>
  );
}

interface Props {
  open: boolean;
  /** Mount being edited; undefined = create. */
  mount?: Mount;
  drivers: DriverManifest[];
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (input: MountInput) => void;
}

export function MountFormSheet({ open, mount, drivers, pending, onOpenChange, onSubmit }: Props) {
  const [driverName, setDriverName] = useState("");
  const [path, setPath] = useState("/");
  const [order, setOrder] = useState(0);
  const [remark, setRemark] = useState("");
  const [mode, setMode] = useState<string>(DEFAULT_MODE);
  const [disabled, setDisabled] = useState(false);
  const [values, setValues] = useState<Values>({});

  const driver = drivers.find((d) => d.name === driverName);

  useEffect(() => {
    if (!open) return;
    const name = mount?.driver ?? "";
    setDriverName(name);
    setPath(mount?.path ?? "/");
    setOrder(mount?.order ?? 0);
    setRemark(mount?.remark ?? "");
    setMode(mount?.downloadMode ?? DEFAULT_MODE);
    setDisabled(mount?.disabled ?? false);
    setValues(initialValues(drivers.find((d) => d.name === name)?.config ?? [], mount?.config));
  }, [open, mount, drivers]);

  const selectDriver = (name: string) => {
    setDriverName(name);
    setValues(initialValues(drivers.find((d) => d.name === name)?.config ?? []));
  };

  const savedSecret = (f: ConfigField) => isSecret(f) && mount?.driver === driverName && mount.config[f.key] === SECRET_MASK;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!driver) return;
    const config: Record<string, unknown> = {};
    for (const f of driver.config) {
      const v = values[f.key];
      if (savedSecret(f) && v === "") config[f.key] = SECRET_MASK;
      else if (v !== "" && v !== undefined) config[f.key] = v;
    }
    onSubmit({
      path: "/" + path.split("/").filter(Boolean).join("/"),
      driver: driver.name,
      config,
      downloadMode: mode === DEFAULT_MODE ? null : (mode as MountInput["downloadMode"]),
      disabled,
      order,
      remark,
    });
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-lg">
        <SheetHeader className="border-b">
          <SheetTitle>{mount ? t("编辑挂载") : t("添加挂载")}</SheetTitle>
          <SheetDescription>{t("将存储挂载到网盘的某个路径下")}</SheetDescription>
        </SheetHeader>
        <ScrollArea className="min-h-0 flex-1">
          <form id="mount-form" onSubmit={submit} className="grid gap-4 p-4">
            <div className="grid gap-1.5">
              <Label>{t("存储驱动")}<span className="text-destructive">*</span></Label>
              <DriverPicker drivers={drivers} value={driverName} onChange={selectDriver} disabled={!!mount} />
              {driver?.description && <p className="text-xs text-muted-foreground">{driver.description}</p>}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="mount-path">{t("挂载路径")}<span className="text-destructive">*</span></Label>
              <Input id="mount-path" required value={path} onChange={(e) => setPath(e.target.value)} placeholder="/onedrive" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label>{t("下载方式")}</Label>
                <Select value={mode} onValueChange={setMode}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_MODE}>
                      {driver?.defaultDownloadMode
                        ? t("驱动默认（{mode}）", { mode: driver.defaultDownloadMode === "proxy" ? t("代理") : t("重定向") })
                        : t("驱动默认")}
                    </SelectItem>
                    <SelectItem value="redirect">{t("302 重定向")}</SelectItem>
                    <SelectItem value="proxy">{t("Worker 代理")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="mount-order">{t("排序")}</Label>
                <Input id="mount-order" type="number" value={order} onChange={(e) => setOrder(Number(e.target.value) || 0)} />
              </div>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="mount-remark">{t("备注")}</Label>
              <Input id="mount-remark" value={remark} onChange={(e) => setRemark(e.target.value)} />
            </div>
            <div className="flex items-center justify-between">
              <Label htmlFor="mount-disabled">{t("停用此挂载")}</Label>
              <Switch id="mount-disabled" checked={disabled} onCheckedChange={setDisabled} />
            </div>

            {driver && driver.config.length > 0 && (
              <>
                <Separator />
                <p className="text-sm font-medium">{t("{driver} 配置", { driver: driver.displayName })}</p>
                {driver.config.map((f) => (
                  <FieldInput
                    key={f.key}
                    field={f}
                    value={values[f.key] ?? ""}
                    hasSaved={savedSecret(f)}
                    onChange={(v) => setValues((prev) => ({ ...prev, [f.key]: v }))}
                  />
                ))}
              </>
            )}
          </form>
        </ScrollArea>
        <SheetFooter className="border-t">
          <Button type="submit" form="mount-form" disabled={!driver || pending}>
            {t("保存")}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
