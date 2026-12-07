import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { t } from "@/lib/i18n";

interface Props {
  open: boolean;
  title: string;
  initial?: string;
  pending?: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (name: string) => void;
}

/** Single text-field dialog used for "new folder" and "rename". */
export function NameDialog({ open, title, initial = "", pending, onOpenChange, onSubmit }: Props) {
  const [name, setName] = useState(initial);
  useEffect(() => {
    if (open) setName(initial);
  }, [open, initial]);

  const invalid = !name.trim() || /[/\\]/.test(name);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!invalid) onSubmit(name.trim());
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <form id="name-form" onSubmit={submit}>
          <Input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onFocus={(e) => {
              // Select the base name without the extension.
              const dot = e.target.value.lastIndexOf(".");
              e.target.setSelectionRange(0, dot > 0 ? dot : e.target.value.length);
            }}
            aria-invalid={name !== "" && invalid}
          />
        </form>
        <DialogFooter>
          <Button type="submit" form="name-form" disabled={invalid || pending}>
            {t("确定")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
