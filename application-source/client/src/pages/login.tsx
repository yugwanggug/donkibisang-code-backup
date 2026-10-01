import { useState } from "react";
import { Link, useLocation } from "wouter";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useMutation } from "@tanstack/react-query";
import { ArrowLeft, Eye, EyeOff } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { SiteLogoBadge } from "@/components/site-logo";

export default function LoginPage() {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [, setLocation] = useLocation();
  const { toast } = useToast();

  const [findPwOpen, setFindPwOpen] = useState(false);
  const [findPwUsername, setFindPwUsername] = useState("");
  const [findPwPhone, setFindPwPhone] = useState("");
  const [foundPassword, setFoundPassword] = useState<string | null>(null);
  const [showFoundPw, setShowFoundPw] = useState(false);

  const findPasswordMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/auth/find-password", { username: findPwUsername, phone: findPwPhone }),
    onSuccess: async (res) => {
      const data = await res.json();
      setFoundPassword(data.password);
    },
    onError: async (err: any) => {
      let msg = "일치하는 회원 정보가 없습니다";
      try { const d = await err.response?.json(); if (d?.message) msg = d.message; } catch {}
      toast({ title: "비밀번호 찾기 실패", description: msg, variant: "destructive" });
    },
  });

  const loginMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/auth/login", { username, password });
      return res.json();
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/me"] });
      if (data.user.isAdmin) {
        setLocation("/admin");
      } else {
        setLocation("/");
      }
    },
    onError: (error: Error) => {
      let description = "오류가 발생했습니다";
      if (error.message.includes("401")) {
        description = "아이디 또는 비밀번호가 일치하지 않습니다";
      } else if (error.message.includes("403")) {
        try {
          const bodyStr = error.message.replace(/^\d+:\s*/, "");
          const body = JSON.parse(bodyStr);
          if (body.code === "PENDING_APPROVAL") {
            description = "가입 승인 대기 중입니다. 관리자 승인 후 로그인이 가능합니다.";
          } else {
            description = "계정이 동결되었습니다. 관리자에게 문의하세요.";
          }
        } catch {
          description = "계정이 동결되었습니다. 관리자에게 문의하세요.";
        }
      }
      toast({
        title: "로그인 실패",
        description,
        variant: "destructive",
      });
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    loginMutation.mutate();
  };

  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <Link href="/">
            <Button variant="ghost" size="sm" className="mb-4" data-testid="link-back-home">
              <ArrowLeft className="w-4 h-4 mr-1" /> 홈으로
            </Button>
          </Link>
          <div className="flex items-center justify-center gap-2.5 mb-4">
            <SiteLogoBadge size={36} />
          </div>
          <h1 className="text-2xl font-bold tracking-tight">로그인</h1>
          <p className="text-sm text-muted-foreground mt-1">비상장 주식 관리 시스템</p>
        </div>

        <div>
            <Card className="p-6">
              <form onSubmit={handleSubmit} className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="username">아이디</Label>
                  <Input
                    id="username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="아이디를 입력하세요"
                    required
                    data-testid="input-username"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="password">비밀번호</Label>
                  <Input
                    id="password"
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="비밀번호를 입력하세요"
                    required
                    data-testid="input-password"
                  />
                </div>
                <Button
                  type="submit"
                  className="w-full"
                  disabled={loginMutation.isPending}
                  data-testid="button-login"
                >
                  {loginMutation.isPending ? "로그인 중..." : "로그인"}
                </Button>
              </form>
              <div className="mt-4 text-center text-sm text-muted-foreground space-y-1">
                <div>
                  계정이 없으신가요?{" "}
                  <Link href="/register" className="text-primary font-medium" data-testid="link-register">
                    회원가입
                  </Link>
                </div>
                <div>
                  <button
                    type="button"
                    className="text-muted-foreground hover:text-primary underline underline-offset-2 text-xs"
                    onClick={() => { setFindPwOpen(true); setFoundPassword(null); setFindPwUsername(""); setFindPwPhone(""); }}
                    data-testid="button-find-password"
                  >
                    비밀번호 찾기
                  </button>
                </div>
              </div>
            </Card>

            <Dialog open={findPwOpen} onOpenChange={(o) => { setFindPwOpen(o); if (!o) { setFoundPassword(null); setShowFoundPw(false); } }}>
              <DialogContent className="max-w-sm">
                <DialogHeader>
                  <DialogTitle>비밀번호 찾기</DialogTitle>
                  <DialogDescription>가입 시 등록한 아이디와 휴대폰 번호를 입력하세요</DialogDescription>
                </DialogHeader>
                {foundPassword ? (
                  <div className="space-y-4">
                    <div className="rounded-lg bg-green-50 border border-green-200 p-4 text-center">
                      <p className="text-xs text-green-700 mb-2 font-medium">비밀번호가 확인되었습니다</p>
                      <div className="flex items-center justify-center gap-2">
                        <span className="font-mono text-lg font-bold text-green-800">
                          {showFoundPw ? foundPassword : "•".repeat(foundPassword.length)}
                        </span>
                        <button type="button" onClick={() => setShowFoundPw(v => !v)} className="text-green-600 hover:text-green-800">
                          {showFoundPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                    </div>
                    <Button className="w-full" onClick={() => { setFindPwOpen(false); setPassword(foundPassword); setUsername(findPwUsername); setFoundPassword(null); setShowFoundPw(false); }} data-testid="button-use-found-password">
                      이 비밀번호로 로그인
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="space-y-1">
                      <Label htmlFor="find-username">아이디</Label>
                      <Input id="find-username" value={findPwUsername} onChange={e => setFindPwUsername(e.target.value)} placeholder="아이디를 입력하세요" data-testid="input-find-username" />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="find-phone">휴대폰 번호</Label>
                      <Input id="find-phone" value={findPwPhone} onChange={e => setFindPwPhone(e.target.value)} placeholder="010-0000-0000" data-testid="input-find-phone" />
                    </div>
                    <Button
                      className="w-full"
                      onClick={() => findPasswordMutation.mutate()}
                      disabled={findPasswordMutation.isPending || !findPwUsername || !findPwPhone}
                      data-testid="button-submit-find-password"
                    >
                      {findPasswordMutation.isPending ? "확인 중..." : "비밀번호 확인"}
                    </Button>
                  </div>
                )}
              </DialogContent>
            </Dialog>
        </div>
      </div>
    </div>
  );
}
