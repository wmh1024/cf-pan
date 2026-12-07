import { Cloud } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { LanguageToggle } from "@/components/language-toggle";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { t } from "@/lib/i18n";

interface Props {
  title: string;
  description: string;
  submitLabel: string;
  pending: boolean;
  /** Ask for the password twice (account creation). */
  confirm?: boolean;
  footer?: ReactNode;
  onSubmit: (username: string, password: string) => void;
  onMismatch?: () => void;
}

/** Centered username/password card shared by the login and setup pages. */
export function AuthCard({ title, description, submitLabel, pending, confirm, footer, onSubmit, onMismatch }: Props) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (confirm && password !== password2) return onMismatch?.();
    onSubmit(username.trim(), password);
  };

  return (
    <div className="relative flex min-h-svh items-center justify-center bg-muted/40 p-4">
      <div className="absolute top-3 right-3">
        <LanguageToggle />
        <ThemeToggle />
      </div>
      <Card className="w-full max-w-sm">
        <CardHeader>
          <div className="mb-2 flex size-10 items-center justify-center rounded-xl bg-orange-500 text-white">
            <Cloud className="size-5" />
          </div>
          <CardTitle className="text-xl">{title}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        <CardContent>
          <form id="auth-form" onSubmit={submit} className="grid gap-4">
            <div className="grid gap-1.5">
              <Label htmlFor="username">{t("用户名")}</Label>
              <Input id="username" autoComplete="username" required autoFocus value={username} onChange={(e) => setUsername(e.target.value)} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="password">{t("密码")}</Label>
              <Input
                id="password"
                type="password"
                autoComplete={confirm ? "new-password" : "current-password"}
                required
                minLength={confirm ? 6 : undefined}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            {confirm && (
              <div className="grid gap-1.5">
                <Label htmlFor="password2">{t("确认密码")}</Label>
                <Input id="password2" type="password" autoComplete="new-password" required value={password2} onChange={(e) => setPassword2(e.target.value)} />
              </div>
            )}
          </form>
        </CardContent>
        <CardFooter className="flex-col gap-3">
          <Button type="submit" form="auth-form" className="w-full" disabled={pending}>
            {submitLabel}
          </Button>
          {footer}
        </CardFooter>
      </Card>
    </div>
  );
}
