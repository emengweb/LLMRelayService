import { useMemo, useRef, useState } from "react"
import { CircleCheck, ScanSearch, TriangleAlert } from "lucide-react"
import { useTranslation } from "react-i18next"

import { Alert, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { FieldLegend, FieldSet } from "@/components/ui/field"
import type { ModelAlias, ProviderInfo } from "../types"
import { auditRoutes, previewCleanup, type Rule } from "./route-audit"

type Props = {
  aliases: ModelAlias[]
  providers: ProviderInfo[]
  rules: Rule[]
  onApply: (next: Rule[]) => void
  disabled: boolean
}

export function RouteDiagnostics({
  aliases,
  providers,
  rules,
  onApply,
  disabled,
}: Props) {
  const { i18n } = useTranslation()
  const en = i18n.language.startsWith("en")
  const [open, setOpen] = useState(false)
  const groups = useMemo(
    () => (open ? auditRoutes(aliases, providers, rules, en) : []),
    [open, aliases, providers, rules, en]
  )

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm" disabled={disabled}>
          <ScanSearch data-icon="inline-start" />
          {en ? "Configuration diagnostics" : "配置诊断"}
        </Button>
      </DialogTrigger>
      {open && (
        <DialogContent className="max-h-[85dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-2xl">
          <AuditPanel
            // Never reuse position-based selections after a draft or diagnosis changes.
            key={JSON.stringify([rules, groups])}
            groups={groups}
            rules={rules}
            en={en}
            disabled={disabled}
            onApply={(next) => {
              setOpen(false)
              onApply(next)
            }}
          />
        </DialogContent>
      )}
    </Dialog>
  )
}

function AuditPanel({
  groups,
  rules,
  disabled,
  onApply,
  en,
}: Pick<Props, "rules" | "disabled" | "onApply"> & {
  groups: ReturnType<typeof auditRoutes>
  en: boolean
}) {
  const findings = groups.flatMap((group) => group.findings)
  const choices = findings.flatMap((item) =>
    item.removal ? [item.removal] : []
  )
  const defaults = () =>
    new Set(choices.filter((item) => item.recommended).map((item) => item.id))
  const [selected, setSelected] = useState(defaults)
  const [review, setReview] = useState(false)
  const title = useRef<HTMLHeadingElement>(null)
  function switchStep(preview: boolean) {
    setReview(preview)
    title.current?.focus()
  }
  const { changes, next } = previewCleanup(rules, selected)
  const cleared = changes.filter((change) => !change.kept.length).length
  const levels = {
    error: { label: en ? "Error" : "错误", variant: "destructive" },
    warning: { label: en ? "Warning" : "警告", variant: "secondary" },
    info: { label: en ? "Note" : "提示", variant: "outline" },
  } as const
  const ruleLabel = (index: number, name: string) =>
    `${en ? "Rule" : "规则"} ${index + 1} · ${name.trim() || (en ? "Unnamed" : "未命名")}`

  function toggle(id: string, checked: boolean) {
    setSelected((current) => {
      const updated = new Set(current)
      if (checked) updated.add(id)
      else updated.delete(id)
      return updated
    })
  }

  return (
    <>
      <DialogHeader className="pr-9">
        <DialogTitle ref={title} tabIndex={-1} aria-live="polite">
          {review
            ? en
              ? "Confirm draft cleanup"
              : "确认清理草稿"
            : en
              ? "Site-wide configuration diagnostics"
              : "全站配置诊断"}
        </DialogTitle>
        <DialogDescription>
          {review
            ? en
              ? `Remove ${selected.size} targets from ${changes.length} custom rules. Changes take effect only after saving.`
              : `从 ${changes.length} 条自定义规则中移除 ${selected.size} 个目标，仅更新草稿，保存后生效。`
            : en
              ? "Checks route aliases and custom model fallbacks. Only clear duplicates are preselected. Aliases stay unchanged."
              : "检查路由别名和自定义模型回退。仅预选明确重复的回退目标，不修改别名。"}
        </DialogDescription>
      </DialogHeader>
      <div
        key={review ? "preview" : "findings"}
        className="min-h-0 overflow-y-auto overscroll-contain pr-1 [overflow-wrap:anywhere]"
      >
        {review ? (
          <>
            {cleared > 0 && (
              <Alert variant="destructive">
                <TriangleAlert aria-hidden="true" />
                <AlertTitle>
                  {en
                    ? `Rules left empty will be removed from the draft (${cleared}).`
                    : `有 ${cleared} 条规则将被清空并从草稿中移除。`}
                </AlertTitle>
              </Alert>
            )}
            <div className="divide-y">
              {changes.map(({ index, model, removed, kept }) => (
                <section key={index} className="grid gap-2 py-3">
                  <h3 className="text-sm font-medium">
                    {ruleLabel(index, model)}
                  </h3>
                  <dl className="grid gap-3 sm:grid-cols-2">
                    <div className="min-w-0">
                      <dt className="text-destructive">
                        {en ? "Remove" : "移除"} · {removed.length}
                      </dt>
                      <dd className="font-mono whitespace-pre-wrap">
                        {removed.join("\n")}
                      </dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-muted-foreground">
                        {en ? "Keep in order" : "按原顺序保留"} · {kept.length}
                      </dt>
                      {kept.length ? (
                        <dd className="font-mono whitespace-pre-wrap">
                          {kept.join("\n")}
                        </dd>
                      ) : (
                        <dd className="text-destructive">
                          {en ? "Empty — remove this rule" : "清空后移除此规则"}
                        </dd>
                      )}
                    </div>
                  </dl>
                </section>
              ))}
            </div>
          </>
        ) : !groups.length ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <CircleCheck aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>
                {en ? "No configuration issues found" : "未发现配置问题"}
              </EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 pb-2">
              {Object.entries(levels).map(([level, { label, variant }]) => (
                <Badge key={level} variant={variant}>
                  {label} · {findings.filter((f) => f.level === level).length}
                </Badge>
              ))}
              {choices.length > 0 && (
                <div className="ml-auto flex flex-wrap gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    onClick={() => setSelected(defaults())}
                  >
                    {en ? "Only clear duplicates" : "仅选明确重复项"}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={disabled || !selected.size}
                    onClick={() => setSelected(new Set())}
                  >
                    {en ? "Clear selection" : "取消全选"}
                  </Button>
                </div>
              )}
            </div>
            {groups.map(({ scope, name, index, findings }) => (
              <FieldSet
                key={`${scope}:${index}`}
                className="min-w-0 gap-0 pb-3"
              >
                <FieldLegend className="mb-1 w-full bg-muted/60 px-2 py-1.5">
                  {scope === "alias"
                    ? `${en ? "Alias" : "路由别名"} · ${name}`
                    : ruleLabel(index, name)}
                </FieldLegend>
                {findings.map(
                  ({ level, message, target, position, removal }, i) => {
                    const { label, variant } = levels[level]
                    const content = (
                      <>
                        <Badge variant={variant}>{label}</Badge>
                        <span className="min-w-0">
                          {target && (
                            <span className="block font-mono">
                              #{(position ?? 0) + 1} · {target}
                            </span>
                          )}
                          <span className="text-muted-foreground">
                            {message}
                          </span>
                        </span>
                      </>
                    )
                    return removal ? (
                      <label
                        key={i}
                        className="flex min-h-11 cursor-pointer items-start gap-2 px-2 py-2 hover:bg-accent/50"
                      >
                        <Checkbox
                          className="mt-0.5"
                          disabled={disabled}
                          checked={selected.has(removal.id)}
                          onCheckedChange={(value) =>
                            toggle(removal.id, value === true)
                          }
                        />
                        <span className="sr-only">
                          {en ? "Remove" : "移除"}
                        </span>
                        {content}
                      </label>
                    ) : (
                      <div key={i} className="flex items-start gap-2 px-2 py-2">
                        {content}
                      </div>
                    )
                  }
                )}
              </FieldSet>
            ))}
          </>
        )}
      </div>
      <DialogFooter className="flex-row flex-wrap justify-end">
        {review ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => switchStep(false)}
          >
            {en ? "Back" : "返回调整"}
          </Button>
        ) : (
          <DialogClose asChild>
            <Button type="button" variant="outline">
              {en ? "Close" : "关闭"}
            </Button>
          </DialogClose>
        )}
        {choices.length > 0 &&
          (review ? (
            <Button
              key="apply"
              type="button"
              disabled={disabled || !changes.length}
              onClick={() => onApply(next)}
            >
              {en ? "Confirm and update draft" : "确认并更新草稿"}
            </Button>
          ) : (
            <Button
              type="button"
              disabled={disabled || !selected.size}
              onClick={() => switchStep(true)}
            >
              {en ? "Preview cleanup" : "预览清理"} · {selected.size}
            </Button>
          ))}
      </DialogFooter>
    </>
  )
}
