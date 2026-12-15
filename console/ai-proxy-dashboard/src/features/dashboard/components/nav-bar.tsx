import {
  Activity,
  BarChart3,
  Code2,
  FileText,
  KeyRound,
  LogOut,
  MoreHorizontal,
  Palette,
  Route,
  Server,
  Settings,
  Shapes,
} from "lucide-react"
import { useTranslation } from "react-i18next"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { cn } from "@/lib/utils"

type Page = "monitor" | "usage" | "providers" | "models" | "routes" | "keys" | "logs" | "settings" | "api" | "design"

const PAGE_SUBTITLE: Record<Page, string> = {
  monitor: "实时流量概览",
  usage: "用量",
  logs: "请求日志",
  providers: "渠道管理",
  models: "模型",
  keys: "密钥管理",
  routes: "路由",
  settings: "配置",
  api: "API 文档",
  design: "设计规范展厅",
}

type NavigationProps = {
  activePage: Page
  onNavigate: (page: Page) => void
  logoutPending: boolean
  onLogout: () => void
}

export function NavBar({ activePage, onNavigate, logoutPending, onLogout }: NavigationProps) {
  const { t, i18n } = useTranslation()
  const isChinese = i18n.resolvedLanguage?.startsWith("zh") ?? i18n.language.startsWith("zh")
  const labels: Record<Page, string> = {
    monitor: t("nav.monitor"),
    usage: t("nav.usage"),
    logs: t("nav.logs"),
    providers: t("nav.providers"),
    models: t("nav.models"),
    keys: t("nav.keys"),
    routes: t("nav.routes"),
    settings: t("nav.settings"),
    api: isChinese ? "API 文档" : "API Docs",
    design: isChinese ? "设计规范展厅" : "Design Showcase",
  }

  const navItems: Page[] = ["monitor", "usage", "logs", "providers", "models", "keys", "routes"]
  const iconBtn =
    "flex h-8 w-8 items-center justify-center rounded-[9px] border border-border text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50"

  return (
    <header className="lrs-header flex h-[68px] shrink-0 items-center justify-between gap-4 border-b border-border bg-card px-5 lg:px-8">
      <div className="flex min-w-0 items-baseline gap-3">
        <button
          type="button"
          onClick={() => onNavigate("monitor")}
          className="flex shrink-0 items-center font-extrabold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          aria-label={labels.monitor}
        >
          <span className="text-[17px] tracking-[0.04em] text-foreground">LRS</span>
        </button>
        <span className="truncate text-[13px] text-muted-foreground">
          <span className="lg:hidden">{labels[activePage]}</span>
          <span className="hidden lg:inline">{isChinese ? PAGE_SUBTITLE[activePage] : labels[activePage]}</span>
        </span>
      </div>

      <nav aria-label={isChinese ? "主导航" : "Main navigation"} className="hidden flex-1 items-center justify-center gap-5 text-[13px] lg:flex lg:gap-6">
        {navItems.map((page) => (
          <button
            key={page}
            type="button"
            onClick={() => onNavigate(page)}
            aria-current={activePage === page ? "page" : undefined}
            className={cn(
              "transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
              activePage === page
                ? "font-semibold text-primary"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {labels[page]}
          </button>
        ))}
      </nav>

      <div className="hidden items-center gap-2.5 lg:flex">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-primary">
          <span className="lrs-pulse h-[7px] w-[7px] rounded-full bg-primary" />
          {t("nav.live")}
        </div>
        <button type="button" onClick={() => onNavigate("api")} className={cn(iconBtn, activePage === "api" && "border-primary bg-primary text-primary-foreground")} title={labels.api} aria-label={labels.api}>
          <Code2 className="h-[15px] w-[15px]" />
        </button>
        <button type="button" onClick={() => onNavigate("design")} className={cn(iconBtn, activePage === "design" && "border-primary bg-primary text-primary-foreground")} title={labels.design} aria-label={labels.design}>
          <Palette className="h-[15px] w-[15px]" />
        </button>
        <button type="button" onClick={() => onNavigate("settings")} className={cn(iconBtn, activePage === "settings" && "border-primary bg-primary text-primary-foreground")} title={labels.settings} aria-label={labels.settings}>
          <Settings className="h-[15px] w-[15px]" />
        </button>
        <button type="button" disabled={logoutPending} onClick={onLogout} className={iconBtn} title={t("nav.logout")} aria-label={t("nav.logout")}>
          <LogOut className="h-[15px] w-[15px]" />
        </button>
      </div>
    </header>
  )
}

export function MobileNav({ activePage, onNavigate, logoutPending, onLogout }: NavigationProps) {
  const { t, i18n } = useTranslation()
  const isChinese = i18n.resolvedLanguage?.startsWith("zh") ?? i18n.language.startsWith("zh")
  const primaryItems = [
    { page: "monitor" as const, label: t("nav.monitor"), icon: Activity },
    { page: "usage" as const, label: t("nav.usage"), icon: BarChart3 },
    { page: "logs" as const, label: t("nav.logs"), icon: FileText },
    { page: "providers" as const, label: t("nav.providers"), icon: Server },
  ]
  const moreItems = [
    { page: "models" as const, label: t("nav.models"), icon: Shapes },
    { page: "keys" as const, label: t("nav.keys"), icon: KeyRound },
    { page: "routes" as const, label: t("nav.routes"), icon: Route },
    { page: "settings" as const, label: t("nav.settings"), icon: Settings },
    { page: "api" as const, label: isChinese ? "API 文档" : "API Docs", icon: Code2 },
    { page: "design" as const, label: isChinese ? "设计规范展厅" : "Design Showcase", icon: Palette },
  ]
  const moreActive = moreItems.some(({ page }) => page === activePage)
  const moreLabel = isChinese ? "更多" : "More"
  const itemClass = "flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-md px-1 text-[10px] font-medium leading-tight focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"

  return (
    <nav aria-label={isChinese ? "移动端导航" : "Mobile navigation"} className="lrs-mobile-nav flex shrink-0 items-stretch border-t border-border bg-card lg:hidden">
      {primaryItems.map(({ page, label, icon: Icon }) => (
        <button
          key={page}
          type="button"
          onClick={() => onNavigate(page)}
          aria-current={activePage === page ? "page" : undefined}
          className={cn(itemClass, activePage === page ? "text-primary" : "text-muted-foreground")}
        >
          <Icon aria-hidden="true" className="size-5 shrink-0" />
          <span className="max-w-full truncate">{label}</span>
        </button>
      ))}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className={cn(itemClass, moreActive ? "text-primary" : "text-muted-foreground")}>
            <MoreHorizontal aria-hidden="true" className="size-5 shrink-0" />
            <span>{moreLabel}</span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" side="top" sideOffset={8} className="w-56 max-w-[calc(100vw-2rem)]">
          {moreItems.map(({ page, label, icon: Icon }) => (
            <DropdownMenuItem key={page} onSelect={() => onNavigate(page)} className={cn("min-h-11 text-sm", activePage === page && "bg-accent font-semibold text-accent-foreground")}>
              <Icon aria-hidden="true" />
              {label}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={logoutPending} onSelect={onLogout} className="min-h-11 text-sm">
            <LogOut aria-hidden="true" />
            {logoutPending ? t("nav.loggingOut") : t("nav.logout")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </nav>
  )
}
