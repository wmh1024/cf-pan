import { useMutation } from "@tanstack/react-query";
import { Navigate, useNavigate } from "react-router";
import { toast } from "sonner";
import { FullPageSpinner } from "@/components/full-page-spinner";
import { useAuth } from "@/hooks/use-auth";
import { api, errorMessage } from "@/lib/api";
import { t } from "@/lib/i18n";
import { AuthCard } from "./auth-card";

export function SetupPage() {
  const { info, loading, signIn } = useAuth();
  const navigate = useNavigate();
  const mutation = useMutation({
    mutationFn: ({ username, password }: { username: string; password: string }) => api.auth.setup(username, password),
    onSuccess: ({ token, user }) => {
      signIn(token, user);
      toast.success(t("初始化完成，已自动挂载 R2 存储到 /"));
      navigate("/files", { replace: true });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  if (loading) return <FullPageSpinner />;
  if (info?.initialized) return <Navigate to="/login" replace />;

  return (
    <AuthCard
      title={t("欢迎使用 cf-pan")}
      description={t("首次运行：创建管理员账号。系统会自动将 R2 存储桶挂载到根目录。")}
      submitLabel={t("创建管理员")}
      confirm
      pending={mutation.isPending}
      onMismatch={() => toast.error(t("两次输入的密码不一致"))}
      onSubmit={(username, password) => mutation.mutate({ username, password })}
    />
  );
}
