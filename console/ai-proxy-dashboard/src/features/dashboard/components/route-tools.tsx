import { useId, useRef, useState, type ReactNode } from "react"
import { ChevronDown, Copy, Import, ListPlus } from "lucide-react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { ModelAlias, ProviderInfo } from "../types"
import { findProvider, getAliasTargets, type Target } from "./route-helper"
import { TargetPrice } from "./route-editor-tools"
import type { routePriceIndex } from "./route-chain-model"
import {
  candidates,
  draftTargets,
  previewTargets,
  targetKey,
  type ImportMode,
} from "./route-import"

type Props = {
  prices?: ReturnType<typeof routePriceIndex>
  providers: ProviderInfo[]
  aliases: ModelAlias[]
  targets: Target[]
  alias: string
  onApply: (targets: Target[]) => void
  onClone: (
    name: string,
    targets: Target[],
    copySettings: boolean,
    copyFallbacks: boolean
  ) => void
  disabled: boolean
}

type Tool = "quick" | "import" | "clone"

function useText() {
  const { i18n } = useTranslation()
  return (zh: string, en: string) => (i18n.language.startsWith("en") ? en : zh)
}

export function Choice({
  label,
  value,
  options,
  change,
  placeholder,
  invalid,
}: {
  label: string
  value: string
  options: [string, string][]
  change: (value: string) => void
  placeholder?: string
  invalid?: boolean
}) {
  return (
    <Select value={value} onValueChange={change} disabled={!options.length}>
      <SelectTrigger
        aria-label={label}
        aria-invalid={invalid}
        className="w-full min-w-0 [&>[data-slot=select-value]]:min-w-0"
      >
        <SelectValue placeholder={placeholder ?? label} />
      </SelectTrigger>
      <SelectContent
        position="popper"
        align="start"
        className="max-w-[calc(100vw-2rem)]"
      >
        <SelectGroup>
          {options.map(([key, text]) => (
            <SelectItem key={key} value={key}>
              <span className="wrap-anywhere">{text}</span>
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  )
}

export function Check({
  checked,
  change,
  children,
}: {
  checked: boolean
  change: (value: boolean) => void
  children: ReactNode
}) {
  return (
    <label className="flex min-w-0 cursor-pointer items-center gap-2 max-lg:min-h-11">
      <Checkbox checked={checked} onCheckedChange={(v) => change(v === true)} />
      {children}
    </label>
  )
}

function Actions({
  disabled,
  apply,
  children,
}: {
  disabled: boolean
  apply: () => void
  children: ReactNode
}) {
  const { t } = useTranslation()
  return (
    <DialogFooter className="flex-row flex-wrap justify-end">
      <DialogClose asChild>
        <Button type="button" variant="outline">
          {t("common.cancel")}
        </Button>
      </DialogClose>
      <Button type="button" disabled={disabled} onClick={apply}>
        {children}
      </Button>
    </DialogFooter>
  )
}

function QuickAdd({ providers, targets, onApply, disabled, prices }: Props) {
  const text = useText()
  const id = useId()
  const primary = findProvider(providers, targets[0]?.provider ?? "")
  const [query, setQuery] = useState(targets[0]?.model ?? "")
  const [same, setSame] = useState(!!primary)
  const [status, setStatus] = useState("enabled")
  const [priority, setPriority] = useState("all")
  const [match, setMatch] = useState("exact")
  const [selected, setSelected] = useState(new Set<string>())
  const priorities = [...new Set(providers.map((p) => p.priority))].sort(
    (a, b) => b - a
  )
  const channels = providers.filter(
    (p) =>
      (!same || !primary || p.type === primary.type) &&
      (status === "all" || p.enabled === (status === "enabled")) &&
      (priority === "all" || String(p.priority) === priority)
  )
  const rows = candidates(channels, targets, query, match === "similar")
  const picked = rows
    .filter((row) => selected.has(row.key))
    .map((row) => row.target)
  const priorityLabel = text("优先级", "Priority")
  function reset(value: string, update: (s: string) => void) {
    update(value)
    setSelected(new Set())
  }
  return (
    <>
      <FieldGroup className="min-h-0 gap-3 overflow-y-auto overscroll-contain p-1">
        <Field>
          <FieldLabel htmlFor={id}>{text("模型名称", "Model name")}</FieldLabel>
          <Input
            id={id}
            value={query}
            placeholder={text("输入模型名称", "Enter a model name")}
            className="max-lg:min-h-11"
            onChange={(e) => reset(e.target.value, setQuery)}
          />
        </Field>
        <div className="grid grid-cols-2 items-center gap-2 sm:grid-cols-[1fr_1fr_auto]">
          <Choice
            label={text("启用状态", "Status")}
            value={status}
            change={(v) => reset(v, setStatus)}
            options={[
              ["enabled", text("仅已启用", "Enabled only")],
              ["disabled", text("仅已停用", "Disabled only")],
              ["all", text("全部状态", "All statuses")],
            ]}
          />
          <Choice
            label={priorityLabel}
            value={priority}
            change={(v) => reset(v, setPriority)}
            options={[
              ["all", text("全部优先级", "All priorities")],
              ...priorities.map((n): [string, string] => [
                String(n),
                `${priorityLabel} ${n}`,
              ]),
            ]}
          />
          {primary && (
            <div className="max-sm:col-span-2">
              <Check
                checked={same}
                change={(v) => {
                  setSame(v)
                  setSelected(new Set())
                }}
              >
                {text("同协议", "Same protocol")} · {primary.type}
              </Check>
            </div>
          )}
        </div>
        <Tabs value={match} onValueChange={(v) => reset(v, setMatch)}>
          <TabsList className="w-full">
            <TabsTrigger value="exact">
              {text("精确匹配", "Exact match")}
            </TabsTrigger>
            <TabsTrigger value="similar">
              {text("相似匹配", "Similar models")}
            </TabsTrigger>
          </TabsList>
          <TabsContent value={match}>
            {rows.length > 0 && match === "exact" && (
              <div className="px-2 py-1.5">
                <Check
                  checked={picked.length === rows.length}
                  change={(v) =>
                    setSelected(new Set(v ? rows.map((r) => r.key) : []))
                  }
                >
                  {text("全选", "Select all")} ({rows.length})
                </Check>
              </div>
            )}
            {!rows.length && (
              <p
                role="status"
                className="py-4 text-center text-muted-foreground"
              >
                {query.trim()
                  ? text("没有可添加的匹配项", "No new matches")
                  : text(
                      "输入模型名称查找渠道",
                      "Enter a model name to find channels"
                    )}
              </p>
            )}
            <ul className="divide-y">
              {rows.map(({ key, target, channel }) => (
                <li
                  key={key}
                  className="rounded-md px-2 py-1.5 hover:bg-muted/50"
                >
                  <Check
                    checked={selected.has(key)}
                    change={(v) => {
                      const next = new Set(selected)
                      if (v) next.add(key)
                      else next.delete(key)
                      setSelected(next)
                    }}
                  >
                    <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 wrap-anywhere">
                      <span className="grid min-w-0">
                        <strong className="font-medium">
                          {channel.channelName}
                        </strong>
                        {channel.remark && <span className="text-xs text-muted-foreground">{channel.remark}</span>}
                        {target.model}
                      </span>
                      <span className="text-muted-foreground">
                        {channel.type} · {priorityLabel} {channel.priority} ·{" "}
                        {channel.enabled
                          ? text("已启用", "Enabled")
                          : text("已停用", "Disabled")}
                      </span>
                      {prices && (
                        <TargetPrice
                          row={prices.models.get(key)}
                          channel={prices.channels.get(target.provider)}
                        />
                      )}
                    </span>
                  </Check>
                </li>
              ))}
            </ul>
          </TabsContent>
        </Tabs>
      </FieldGroup>
      <Actions
        disabled={disabled || !picked.length}
        apply={() => onApply([...targets, ...picked])}
      >
        {text("添加到草稿", "Add to draft")} ({picked.length})
      </Actions>
    </>
  )
}

function Transfer({
  clone,
  providers,
  aliases,
  alias,
  targets,
  disabled,
  onClone,
  onApply,
}: Props & { clone: boolean }) {
  const text = useText()
  const id = useId()
  const [name, setName] = useState("")
  const [copySettings, setCopySettings] = useState(true)
  const [copyFallbacks, setCopyFallbacks] = useState(false)
  const [sourceId, setSourceId] = useState("")
  const [mode, setMode] = useState<ImportMode>(clone ? "clone" : "append")
  const routes = aliases.filter((a) => a.alias !== alias.trim())
  const route = routes.find((a) => String(a.id) === sourceId)
  const source = clone
    ? targets
    : route
      ? draftTargets(getAliasTargets(route), providers)
      : []
  const trimmed = name.trim()
  const error = !trimmed
    ? ""
    : !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed)
      ? text(
          "以英文字母或数字开头，只能包含英文字母、数字、点、下划线和连字符。",
          "Start with a letter or digit. Use A–Z, a–z, 0–9, dots, underscores or hyphens."
        )
      : trimmed === alias.trim() || aliases.some((a) => a.alias === trimmed)
        ? text("别名已存在", "Alias already in use")
        : ""
  return (
    <TransferPreview
      key={JSON.stringify([mode, sourceId, source.map(targetKey)])}
      mode={mode}
      providers={providers}
      targets={targets}
      source={source}
      disabled={disabled || (clone && (!trimmed || !!error))}
      apply={(result) =>
        clone
          ? onClone(trimmed, result, copySettings, copyFallbacks)
          : onApply(result)
      }
    >
      {clone ? (
        <>
          <Field data-invalid={!!error}>
            <FieldLabel htmlFor={id}>{text("新别名", "New alias")}</FieldLabel>
            <Input
              id={id}
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="max-lg:min-h-11"
              aria-invalid={!!error}
              aria-describedby={error ? `${id}-error` : undefined}
            />
            {error && <FieldError id={`${id}-error`}>{error}</FieldError>}
          </Field>
          <div className="flex flex-wrap gap-x-5 gap-y-1">
            <Check checked={copySettings} change={setCopySettings}>
              {text("复制设置", "Copy settings")}
            </Check>
            <Check checked={copyFallbacks} change={setCopyFallbacks}>
              {text("复制额外回退", "Copy extra fallbacks")}
            </Check>
          </div>
        </>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          <Choice
            label={text("来源路由", "Source route")}
            value={sourceId}
            change={setSourceId}
            placeholder={
              routes.length
                ? text("选择来源路由", "Choose a source route")
                : text("没有其他路由", "No other routes")
            }
            options={routes.map((a) => [String(a.id), a.alias])}
          />
          <Choice
            label={text("导入方式", "Import mode")}
            value={mode}
            change={(v) => setMode(v as ImportMode)}
            options={[
              ["append", text("追加", "Append")],
              ["replace", text("替换当前目标", "Replace current targets")],
              [
                "channels",
                text(
                  "仅追加渠道，重选模型",
                  "Append channels, reselect models"
                ),
              ],
            ]}
          />
        </div>
      )}
    </TransferPreview>
  )
}

function TransferPreview({
  mode,
  providers,
  targets,
  source,
  disabled,
  apply,
  children,
}: {
  mode: ImportMode
  providers: ProviderInfo[]
  targets: Target[]
  source: Target[]
  disabled: boolean
  apply: (targets: Target[]) => void
  children: ReactNode
}) {
  const text = useText()
  const id = useId()
  const [from, setFrom] = useState("all")
  const [replacement, setReplacement] = useState("")
  const [choices, setChoices] = useState(new Map<number, string>())
  const [excluded, setExcluded] = useState(new Set<number>())
  const models = [...new Set(source.map((t) => t.model).filter(Boolean))]
  const preview = previewTargets(
    providers,
    targets,
    source,
    mode,
    from === "all" ? "" : from.slice(1),
    replacement,
    choices,
    excluded
  )
  const count = preview.additions.length
  const notes = {
    excluded: text("已排除", "Excluded"),
    missing: text("找不到渠道", "Channel not found"),
    empty: text("请选择模型", "Choose a model"),
    unsupported: text("渠道不支持该模型", "Unsupported model"),
    duplicate: text("跳过重复项", "Duplicate skipped"),
    ready: "",
  }
  return (
    <>
      <FieldGroup className="min-h-0 gap-3 overflow-y-auto overscroll-contain p-1">
        {children}
        {source.length > 0 && (
          <>
            <Field>
              <FieldLabel htmlFor={id}>
                {text("批量替换模型", "Replace models in bulk")}
              </FieldLabel>
              <div className="grid gap-2 sm:grid-cols-2">
                <Choice
                  label={text("来源模型", "Source model")}
                  value={from}
                  change={(v) => {
                    setFrom(v)
                    setChoices(new Map())
                  }}
                  options={[
                    ["all", text("所有来源模型", "All source models")],
                    ...models.map((m): [string, string] => [`:${m}`, m]),
                  ]}
                />
                <Input
                  id={id}
                  className="max-lg:min-h-11"
                  value={replacement}
                  onChange={(e) => {
                    setReplacement(e.target.value)
                    setChoices(new Map())
                  }}
                  placeholder={
                    mode === "channels"
                      ? text(
                          "输入新模型或逐行选择",
                          "Enter a model or choose per row"
                        )
                      : text("留空保留原模型", "Leave blank to keep originals")
                  }
                />
              </div>
            </Field>
            <div
              className="flex flex-wrap justify-between gap-1 text-muted-foreground"
              aria-live="polite"
            >
              <span>
                {text("预览", "Preview")} ·{" "}
                {mode === "clone"
                  ? text(`新草稿 ${count} 项`, `${count} in new draft`)
                  : mode === "replace"
                    ? text(
                        `替换 ${targets.length} 项 → ${count} 项`,
                        `Replace ${targets.length} with ${count}`
                      )
                    : text(
                        `保留 ${targets.length} 项，追加 ${count} 项`,
                        `Keep ${targets.length}, append ${count}`
                      )}
              </span>
              {preview.blocked && (
                <span className="text-destructive">
                  {text(
                    "请修正或取消勾选无效项",
                    "Fix or uncheck invalid rows"
                  )}
                </span>
              )}
            </div>
            <ol className="divide-y">
              {preview.rows.map(
                ({ channel, provider, original, model, status }, index) => {
                  const label = channel?.channelName ?? provider
                  const invalid =
                    status === "unsupported" ||
                    status === "empty" ||
                    status === "missing"
                  const available = [
                    ...new Set(
                      channel?.models.map((m) => m.model).filter(Boolean)
                    ),
                  ]
                  const removed = excluded.has(index)
                  return (
                    <li
                      key={index}
                      className="grid items-center gap-2 py-2 sm:grid-cols-2"
                    >
                      <Check
                        checked={!removed}
                        change={(checked) => {
                          const next = new Set(excluded)
                          if (checked) next.delete(index)
                          else next.add(index)
                          setExcluded(next)
                        }}
                      >
                        <span className="grid min-w-0 wrap-anywhere">
                          <span className="font-medium">
                            {index + 1}. {label}{" "}
                            {channel &&
                              !channel.enabled &&
                              text("（已停用）", "(disabled)")}
                          </span>
                          <span className="text-muted-foreground">
                            {original}
                            {model && model !== original && ` → ${model}`}
                          </span>
                          {notes[status] && (
                            <span
                              className={
                                invalid
                                  ? "text-destructive"
                                  : "text-muted-foreground"
                              }
                            >
                              {notes[status]}
                            </span>
                          )}
                        </span>
                      </Check>
                      {!removed && channel && (
                        <Choice
                          label={text(
                            `${label} 的目标模型`,
                            `Target model for ${label}`
                          )}
                          value={available.includes(model) ? model : ""}
                          invalid={invalid}
                          placeholder={
                            available.length
                              ? text("选择模型", "Choose model")
                              : text("无可用模型", "No models")
                          }
                          options={available.map((m) => [m, m])}
                          change={(v) =>
                            setChoices(new Map(choices).set(index, v))
                          }
                        />
                      )}
                    </li>
                  )
                }
              )}
            </ol>
          </>
        )}
      </FieldGroup>
      <Actions
        disabled={disabled || !count || preview.blocked}
        apply={() => apply(preview.result)}
      >
        {mode === "clone"
          ? text("生成新草稿", "Create draft")
          : mode === "replace"
            ? text("替换草稿目标", "Replace draft targets")
            : text("追加到草稿", "Append to draft")}
      </Actions>
    </>
  )
}

export function RouteTools(props: Props) {
  const text = useText()
  const [tool, setTool] = useState<Tool | null>(null)
  const quick = useRef<HTMLButtonElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  const titles = {
    quick: text("快速添加渠道", "Quick add channels"),
    import: text("导入其他路由", "Import from another route"),
    clone: text("复制为新路由", "Clone as new route"),
  }
  const targets = draftTargets(props.targets, props.providers)
  const shared = { ...props, targets }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Button
        ref={quick}
        type="button"
        size="xs"
        variant="outline"
        disabled={props.disabled}
        aria-haspopup="dialog"
        onClick={() => setTool("quick")}
      >
        <ListPlus data-icon="inline-start" />
        {titles.quick}
      </Button>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            ref={more}
            type="button"
            size="xs"
            variant="outline"
            disabled={props.disabled}
          >
            {text("更多", "More")}
            <ChevronDown data-icon="inline-end" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto">
          <DropdownMenuGroup>
            <DropdownMenuItem
              disabled={props.disabled}
              onSelect={() => setTool("import")}
            >
              <Import />
              {titles.import}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={props.disabled || !targets.length}
              onSelect={() => setTool("clone")}
            >
              <Copy />
              {titles.clone}
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {tool && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setTool(null)
          }}
        >
          <DialogContent
            aria-describedby={undefined}
            className="max-h-[90dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-xl"
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              ;(tool === "quick" ? quick : more).current?.focus()
            }}
          >
            <DialogHeader className="pr-10">
              <DialogTitle>{titles[tool]}</DialogTitle>
            </DialogHeader>
            {tool === "quick" ? (
              <QuickAdd
                {...shared}
                onApply={(result) => {
                  props.onApply(result)
                  setTool(null)
                }}
              />
            ) : (
              <Transfer
                {...shared}
                clone={tool === "clone"}
                onApply={(result) => {
                  props.onApply(result)
                  setTool(null)
                }}
                onClone={(...args) => {
                  props.onClone(...args)
                  setTool(null)
                }}
              />
            )}
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}
