import { type CSSProperties, useDeferredValue, useEffect, useMemo, useState } from "react"
import { BookOpen, RefreshCw, Terminal, Wifi } from "lucide-react"
import { useTranslation } from "react-i18next"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { PageHeader } from "@/components/ui/page-header"
import { FilterCard, TableRowActions } from "@/components/patterns"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Field, FieldContent, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { JsonViewer } from "@/components/ui/json-viewer"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { fetchModels, testProvider, updateModelMetadata } from "@/features/dashboard/api"
import type { ConsoleModelPricing, GatewayModel, ModelKind, TestProviderResult } from "@/features/dashboard/types"
import { PriceAmount, PriceComparison, PriceSource } from "./price-comparison"
import type { PriceRow, Quote } from "./price-client"
import { Choice } from "./route-tools"
import { InfoHint } from "./route-info"

function formatContext(context?: number) {
  if (!context) return "--"
  if (context >= 1000) return `${(context / 1000).toLocaleString("en-US")}K`
  return String(context)
}

type CatalogModel = GatewayModel & { pricing?: Quote; pricingSource?: PriceRow["source"] }

function ModelTable({
  models,
  onTest,
  onEdit,
}: {
  models: CatalogModel[]
  onTest: (model: GatewayModel) => void
  onEdit: (model: GatewayModel) => void
}) {
  const { t, i18n } = useTranslation()
  const en = i18n.language.startsWith("en")
  if (models.length === 0) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>{t("models.noModelsTitle")}</EmptyTitle>
        </EmptyHeader>
        <EmptyContent>
          <EmptyDescription>{t("models.noModelsDesc")}</EmptyDescription>
        </EmptyContent>
      </Empty>
    )
  }

  return (
    <Table className="[&_td]:text-xs [&_th]:text-xs">
      <TableHeader>
        <TableRow>
          <TableHead>{t("models.modelId")}</TableHead>
          <TableHead>{t("models.channel")}</TableHead>
          <TableHead>{t("models.channelRate")}</TableHead>
          <TableHead>{t("models.contextLength")}</TableHead>
          <TableHead>{en ? "Price source" : "价格来源"}</TableHead>
          <TableHead>{t("models.inputPrice")}</TableHead>
          <TableHead>{t("models.outputPrice")}</TableHead>
          <TableHead>{t("models.cacheReadPrice")}</TableHead>
          <TableHead>{t("models.cacheWritePrice")}</TableHead>
          <TableHead />
        </TableRow>
      </TableHeader>
      <TableBody>
        {models.map((model) => (
          <TableRow key={`${model.channelName}:${model.id}`}>
            <TableCell>
              <div className="flex items-center gap-2">
                <span className="font-mono">{model.id}</span>
                {(model.modelKind === "image" || model.override?.modelKind) && (
                  <Badge variant="secondary">
                    {t(model.modelKind === "image" ? "models.image" : "models.nonImage")}
                    {model.override?.modelKind && ` · ${t("models.manualBadge")}`}
                  </Badge>
                )}
              </div>
            </TableCell>
            <TableCell><Badge variant="outline" className="font-normal">{model.channelName}</Badge></TableCell>
            <TableCell className="tabular-nums">
              {model.channelRate ?? 1}×
              {model.override?.pricing && <span className="ml-1 text-muted-foreground">{t("models.notApplied")}</span>}
            </TableCell>
            <TableCell className="text-muted-foreground">
              <span>{formatContext(model.context)}</span>
              {model.override?.context != null && (
                <Badge variant="secondary" className="ml-2 text-xs">
                  {t("models.manualBadge")}
                </Badge>
              )}
            </TableCell>
            <TableCell>
              <PriceSource
                en={en}
                source={model.override?.pricing ? "manual" : (model.pricingSource ?? (model.pricing ? "catalog" : "unknown"))}
              />
            </TableCell>
            {model.pricing?.perRequest != null ? (
              <TableCell colSpan={4} className="tabular-nums">
                <PriceAmount value={model.pricing.perRequest} /> / {en ? "call" : "次"}
              </TableCell>
            ) : (
              (["input", "output", "cache_read", "cache_write"] as const).map((key) => (
                <TableCell key={key} className="text-muted-foreground tabular-nums">
                  <PriceAmount value={model.pricing?.[key]} />
                </TableCell>
              ))
            )}
            <TableCell className="text-right">
              <TableRowActions>
                <TableRowActions.Action
                  icon={<Wifi data-icon="inline-start" />}
                  label={t("common.test")}
                  onClick={() => onTest(model)}
                />
                <TableRowActions.Edit onClick={() => onEdit(model)} />
              </TableRowActions>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

type ModelMetadataDraft = {
  modelKind: ModelKind | "auto"
  billing: "auto" | "tokens" | "request"
  perRequest: string
  context: string
  input: string
  output: string
  cacheRead: string
  cacheWrite: string
}

type ParsedModelMetadataDraft = {
  modelKind: ModelKind | null
  context: number | null
  pricing: Partial<ConsoleModelPricing> | null
}

function numberToDraft(value: number | undefined): string {
  return value == null ? "" : String(value)
}

function createMetadataDraft(model: GatewayModel): ModelMetadataDraft {
  // Only explicit overrides belong in the payload. Effective values are placeholders.
  const manual = model.override?.pricing
  const pricing = manual?.perRequest == null ? manual : undefined
  return {
    modelKind: model.override?.modelKind ?? "auto",
    billing: manual?.perRequest != null ? "request" : manual ? "tokens" : "auto",
    perRequest: numberToDraft(manual?.perRequest),
    context: numberToDraft(model.override?.context),
    input: numberToDraft(pricing?.input),
    output: numberToDraft(pricing?.output),
    cacheRead: numberToDraft(pricing?.cache_read),
    cacheWrite: numberToDraft(pricing?.cache_write),
  }
}

function parseOptionalNumber(
  value: string,
  label: string,
  t: (key: string, options?: Record<string, unknown>) => string,
  options: { integer?: boolean; min?: number } = {}
): number | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const numeric = Number(trimmed)
  if (!Number.isFinite(numeric)) {
    throw new Error(t("models.validationNumber", { label }))
  }
  if (options.integer && !Number.isInteger(numeric)) {
    throw new Error(t("models.validationInteger", { label }))
  }
  if (options.min != null && numeric < options.min) {
    throw new Error(t("models.validationMin", { label, min: options.min }))
  }
  return numeric
}

function buildPricingDraft(
  draft: ModelMetadataDraft,
  t: (key: string, options?: Record<string, unknown>) => string
): Partial<ConsoleModelPricing> | null {
  if (draft.billing === "auto") return null
  if (draft.billing === "request") {
    const perRequest = parseOptionalNumber(draft.perRequest, t("models.fee"), t, { min: 0 })
    if (perRequest == null) throw new Error(t("models.feeRequired"))
    return { perRequest }
  }
  const pricing = {
    input: parseOptionalNumber(draft.input, t("models.inputPrice"), t, { min: 0 }),
    output: parseOptionalNumber(draft.output, t("models.outputPrice"), t, { min: 0 }),
    cache_read: parseOptionalNumber(draft.cacheRead, t("models.cacheReadPrice"), t, { min: 0 }),
    cache_write: parseOptionalNumber(draft.cacheWrite, t("models.cacheWritePrice"), t, { min: 0 }),
  }
  if (pricing.input == null || pricing.output == null) {
    throw new Error(t("models.customPricingRequired"))
  }
  return {
    ...(pricing.input != null ? { input: pricing.input } : {}),
    ...(pricing.output != null ? { output: pricing.output } : {}),
    ...(pricing.cache_read != null ? { cache_read: pricing.cache_read } : {}),
    ...(pricing.cache_write != null ? { cache_write: pricing.cache_write } : {}),
  }
}

function parseMetadataDraft(
  draft: ModelMetadataDraft,
  t: (key: string, options?: Record<string, unknown>) => string
): ParsedModelMetadataDraft {
  const context = parseOptionalNumber(draft.context, t("models.contextLength"), t, { integer: true, min: 1 })
  const pricing = buildPricingDraft(draft, t)
  return { context, pricing, modelKind: draft.modelKind === "auto" ? null : draft.modelKind }
}

function LoadingSkeleton() {
  return (
    <div className="space-y-3 p-4">
      {Array.from({ length: 4 }).map((_, i) => (
        <Skeleton key={i} className="h-8 w-full" />
      ))}
    </div>
  )
}

export function ModelsPage({ onUnauthorized, embedded = false }: { onUnauthorized: () => void; embedded?: boolean }) {
  const { t, i18n } = useTranslation()
  const en = i18n.language.startsWith("en")
  const [openaiModels, setOpenaiModels] = useState<GatewayModel[] | null>(null)
  const [anthropicModels, setAnthropicModels] = useState<GatewayModel[] | null>(null)
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const [tab, setTab] = useState("catalog")
  const [priceRevision, setPriceRevision] = useState<number | null>(null)
  const invalidatePrices = () => setPriceRevision((current) => (current == null ? null : current + 1))
  const [testDialogOpen, setTestDialogOpen] = useState(false)
  const [testDialogModel, setTestDialogModel] = useState<GatewayModel | null>(null)
  const [testDialogResult, setTestDialogResult] = useState<TestProviderResult | null>(null)
  const [testDialogLoading, setTestDialogLoading] = useState(false)
  const [editDialogOpen, setEditDialogOpen] = useState(false)
  const [editDialogModel, setEditDialogModel] = useState<CatalogModel | null>(null)
  const [editDraft, setEditDraft] = useState<ModelMetadataDraft>({
    modelKind: "auto",
    billing: "auto",
    perRequest: "",
    context: "",
    input: "",
    output: "",
    cacheRead: "",
    cacheWrite: "",
  })
  const [editError, setEditError] = useState("")
  const [savingMetadata, setSavingMetadata] = useState(false)

  const refreshCatalog = () => {
    setLoading(true)
    setRevision((value) => value + 1)
  }

  useEffect(() => {
    let active = true
    fetchModels()
      .then((data) => {
        if (!active) return
        setOpenaiModels(data.openai)
        setAnthropicModels(data.anthropic)
        setError("")
      })
      .catch((err) => {
        if (!active) return
        const message = err instanceof Error ? err.message : String(err)
        if (message === "unauthorized") onUnauthorized()
        else setError(message)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [onUnauthorized, revision])

  const openTestDialog = async (model: GatewayModel) => {
    setTestDialogModel(model)
    setTestDialogResult(null)
    setTestDialogOpen(true)
    setTestDialogLoading(true)
    try {
      const result = await testProvider(model.channelName, model.id)
      setTestDialogResult(result)
    } catch (err) {
      const errorResult: TestProviderResult = {
        status: "error",
        statusCode: 0,
        message: err instanceof Error ? err.message : String(err),
      }
      setTestDialogResult(errorResult)
    } finally {
      setTestDialogLoading(false)
    }
  }

  async function handleRetest() {
    if (!testDialogModel) return
    setTestDialogResult(null)
    setTestDialogLoading(true)
    try {
      const result = await testProvider(testDialogModel.channelName, testDialogModel.id)
      setTestDialogResult(result)
    } catch (err) {
      const errorResult: TestProviderResult = {
        status: "error",
        statusCode: 0,
        message: err instanceof Error ? err.message : String(err),
      }
      setTestDialogResult(errorResult)
    } finally {
      setTestDialogLoading(false)
    }
  }

  const openEditDialog = (model: GatewayModel) => {
    setEditDialogModel(model)
    setEditDraft(createMetadataDraft(model))
    setEditError("")
    setEditDialogOpen(true)
  }

  const handleSaveMetadata = async () => {
    if (!editDialogModel) return
    setSavingMetadata(true)
    try {
      const parsedDraft = parseMetadataDraft(editDraft, t)
      const updated = await updateModelMetadata(editDialogModel.channelName, editDialogModel.id, parsedDraft)
      const updateList = (models: GatewayModel[] | null) =>
        models?.map((model) => (model.channelName === updated.channelName && model.id === updated.id ? updated : model)) ??
        null
      setOpenaiModels(updateList)
      setAnthropicModels(updateList)
      invalidatePrices()
      setEditDialogOpen(false)
      setEditDialogModel(null)
      setEditError("")
      setError("")
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (message === "unauthorized") {
        onUnauthorized()
        return
      }
      setEditError(message)
    } finally {
      setSavingMetadata(false)
    }
  }

  const [search, setSearch] = useState("")
  const [channel, setChannel] = useState("")
  const [kind, setKind] = useState("all")
  const query = useDeferredValue(search.trim().toLowerCase())
  const channels = useMemo(() => Array.from(new Set(
    [...(openaiModels ?? []), ...(anthropicModels ?? [])].map((model) => model.channelName)
  )).sort(), [openaiModels, anthropicModels])
  const filtered = (models: GatewayModel[] | null) => models?.filter((model) =>
    (!channel || model.channelName === channel) && (kind === "all" || model.modelKind === kind) &&
    model.id.toLowerCase().includes(query)
  ) ?? []
  const openai = filtered(openaiModels)
  const anthropic = filtered(anthropicModels)
  const filtering = !!(query || channel || kind !== "all")
  const totalCount = (openaiModels?.length ?? 0) + (anthropicModels?.length ?? 0)
  const automatic = (value?: number) => (value == null ? t("models.emptyMeansAuto") : `${en ? "Auto" : "自动"}: ${value}`)
  const automaticPricing =
    editDialogModel?.override?.pricing || editDialogModel?.pricing?.perRequest != null ? undefined : editDialogModel?.pricing

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {!embedded && (
        <PageHeader
          icon={BookOpen}
          title={t("models.title", "可用模型")}
          description={
            openaiModels !== null && anthropicModels !== null ? t("models.totalCount", { count: totalCount }) : undefined
          }
        />
      )}
      <Tabs
        value={tab}
        className="min-w-0 gap-4"
        onValueChange={(value) => {
          setTab(value)
          if (value !== "catalog" && priceRevision === null) setPriceRevision(0)
        }}
      >
        <div className="flex min-w-0 items-center justify-between gap-2 border-b">
          <TabsList
            variant="line"
            aria-label={t("models.title")}
            className="!h-auto min-w-0 flex-1 justify-start gap-2 overflow-x-auto p-0 sm:gap-6"
          >
            {[
              ["catalog", en ? "Model catalog" : "模型目录"],
              ["compare", en ? "Compare prices" : "价格比较"],
              ["sync", en ? "Price sync" : "价格同步列表"],
            ].map(([value, label]) => (
              <TabsTrigger
                key={value}
                value={value}
                className="h-auto flex-none px-0.5 py-3 text-muted-foreground data-[state=active]:font-bold data-[state=active]:text-foreground sm:text-[13px]"
                style={{ "--tabs-line-color": "var(--primary)", "--tabs-line-bottom": "0px" } as CSSProperties}
              >
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
          {tab === "catalog" && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loading || savingMetadata}
              onClick={() => {
                refreshCatalog()
                invalidatePrices()
              }}
            >
              <RefreshCw className={loading ? "motion-safe:animate-spin" : ""} />
              <span className="max-sm:sr-only">{t("common.refresh")}</span>
            </Button>
          )}
        </div>
        <TabsContent value="catalog" className="min-w-0 space-y-4">
          {error && (
            <Alert variant="destructive">
              <AlertTitle>{t("common.loadFailed")}</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          <FilterCard
            title={t("models.filters", { count: openai.length + anthropic.length, total: totalCount })}
            gridClassName="grid gap-3 sm:grid-cols-3"
            onReset={() => { setSearch(""); setChannel(""); setKind("all") }}
            resetDisabled={!search && !channel && kind === "all"}
          >
            <Field>
              <FieldLabel htmlFor="catalog-query">{t("models.modelId")}</FieldLabel>
              <Input id="catalog-query" type="search" value={search} placeholder={t("models.search")}
                onChange={(event) => setSearch(event.target.value)} />
            </Field>
            <Field>
              <FieldLabel>{t("models.channel")}</FieldLabel>
              <Choice label={t("models.channel")} value={channel ? `:${channel}` : "all"}
                change={(value) => setChannel(value === "all" ? "" : value.slice(1))}
                options={[["all", t("models.allChannels")], ...channels.map((name): [string, string] => [`:${name}`, name])]} />
            </Field>
            <Field>
              <FieldLabel>{t("models.kind")}</FieldLabel>
              <Choice label={t("models.kind")} value={kind} change={setKind}
                options={[["all", t("models.allTypes")], ["image", t("models.image")], ["text", t("models.nonImage")]]} />
            </Field>
          </FilterCard>
          {filtering && !loading && !error && !openai.length && !anthropic.length && (
            <Empty><EmptyHeader><EmptyTitle>{t("models.noResults")}</EmptyTitle></EmptyHeader></Empty>
          )}
          {([
            ["Anthropic", anthropicModels, anthropic, "models.anthropicDesc"],
            ["OpenAI", openaiModels, openai, "models.openaiDesc"],
          ] as const).map(([name, models, visible, description]) =>
            filtering && models && !visible.length ? null : (
              <Card key={name} className="min-w-0">
                <CardHeader>
                  <div className="flex items-center gap-2">
                    <CardTitle>{name}</CardTitle>
                    {models && <Badge variant="secondary">{visible.length}</Badge>}
                  </div>
                  <CardDescription>{t(description)}</CardDescription>
                </CardHeader>
                <CardContent className="min-w-0 p-0">
                  {models === null ? <LoadingSkeleton /> : (
                    <ModelTable models={visible} onTest={openTestDialog} onEdit={openEditDialog} />
                  )}
                </CardContent>
              </Card>
            )
          )}

          {/* Endpoint reference */}
          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <Terminal className="h-4 w-4 text-muted-foreground" />
                <CardTitle className="text-sm">{t("models.endpointsTitle")}</CardTitle>
              </div>
              <CardDescription>{t("models.endpointsDesc")}</CardDescription>
            </CardHeader>
            <CardContent className="pb-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-foreground">{t("models.openaiProtocol")}</p>
                  <div className="space-y-1">
                    {["/openai/v1/chat/completions", "/openai/v1/responses", "/openai/v1/images/generations", "/openai/v1/images/edits", "/openai/v1/models"].map((path) => (
                      <code
                        key={path}
                        className="block rounded bg-muted px-2 py-1 font-mono text-xs break-all text-muted-foreground"
                      >
                        {path}
                      </code>
                    ))}
                  </div>
                </div>
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-foreground">{t("models.anthropicProtocol")}</p>
                  <div className="space-y-1">
                    {["/anthropic/v1/messages", "/anthropic/v1/messages/count_tokens", "/anthropic/v1/models"].map((path) => (
                      <code
                        key={path}
                        className="block rounded bg-muted px-2 py-1 font-mono text-xs break-all text-muted-foreground"
                      >
                        {path}
                      </code>
                    ))}
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>
        {priceRevision !== null && (
          <PriceComparison revision={priceRevision} onUnauthorized={onUnauthorized} onSynced={refreshCatalog} />
        )}
      </Tabs>

      {/* 测试弹窗 */}
      <Dialog open={testDialogOpen} onOpenChange={setTestDialogOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t("models.testDialogTitle")}</DialogTitle>
            <DialogDescription>
              {t("models.testDialogDesc", { model: testDialogModel?.id, channel: testDialogModel?.channelName })}
            </DialogDescription>
          </DialogHeader>

          {testDialogLoading && !testDialogResult && (
            <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
              <RefreshCw className="h-4 w-4 animate-spin" />
              {t("common.testing")}...
            </div>
          )}

          {testDialogResult && (
            <div className="flex flex-col gap-3">
              <Alert variant={testDialogResult.status === "ok" ? "default" : "destructive"}>
                <AlertTitle>{testDialogResult.status === "ok" ? t("models.testSuccess") : t("models.testFailed")}</AlertTitle>
                <AlertDescription className="flex items-center justify-between">
                  <span>{testDialogResult.message}</span>
                  <span className="text-muted-foreground">
                    {testDialogResult.model && `${testDialogResult.model} • `}
                    {testDialogResult.latencyMs}ms
                  </span>
                </AlertDescription>
              </Alert>

              {testDialogResult.rawResponse ? (
                <div className="flex flex-col gap-2">
                  <span className="text-sm font-medium">{t("models.rawResponse")}</span>
                  <ScrollArea className="h-75 rounded-md border bg-muted/30 p-3">
                    <JsonViewer data={testDialogResult.rawResponse} defaultExpanded />
                  </ScrollArea>
                </div>
              ) : null}
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setTestDialogOpen(false)}>
              {t("common.close")}
            </Button>
            {testDialogResult && (
              <Button type="button" onClick={handleRetest} disabled={testDialogLoading}>
                <RefreshCw data-icon="inline-start" className={testDialogLoading ? "animate-spin" : ""} />
                {testDialogLoading ? `${t("common.testing")}...` : t("models.retest")}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={editDialogOpen} onOpenChange={setEditDialogOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <div className="flex items-center gap-1">
              <DialogTitle>{t("models.editDialogTitle")}</DialogTitle>
              <InfoHint
                label={t("models.manualBadge")}
                description={t("models.billingHint")}
              />
            </div>
            <DialogDescription className="break-all">
              {t("models.editDialogDesc", { model: editDialogModel?.id, channel: editDialogModel?.channelName })}
            </DialogDescription>
          </DialogHeader>
          {editError ? (
            <Alert variant="destructive">
              <AlertTitle>{t("common.saveFailed")}</AlertTitle>
              <AlertDescription>{editError}</AlertDescription>
            </Alert>
          ) : null}
          <FieldGroup className="grid gap-4 md:grid-cols-2">
            <Field>
              <FieldLabel>{t("models.kind")}</FieldLabel>
              <Choice label={t("models.kind")} value={editDraft.modelKind}
                change={(value) => setEditDraft({ ...editDraft, modelKind: value as ModelMetadataDraft["modelKind"] })}
                options={[["auto", t("models.detect")], ["image", t("models.image")], ["text", t("models.nonImage")]]} />
            </Field>
            <Field>
              <FieldLabel htmlFor="model-context-override">{t("models.contextLength")}</FieldLabel>
              <Input id="model-context-override" inputMode="numeric" value={editDraft.context} disabled={savingMetadata}
                placeholder={automatic(editDialogModel?.override?.context == null ? editDialogModel?.context : undefined)}
                onChange={(event) => setEditDraft({ ...editDraft, context: event.target.value })} />
            </Field>
            <Field className={editDraft.billing === "request" ? undefined : "md:col-span-2"}>
              <FieldLabel>{t("models.billing")}</FieldLabel>
              <Choice label={t("models.billing")} value={editDraft.billing}
                change={(value) => { setEditError(""); setEditDraft({ ...editDraft, billing: value as ModelMetadataDraft["billing"] }) }}
                options={[["auto", t("models.autoPrice")], ["request", t("models.byRequest")], ["tokens", t("models.byTokens")]]} />
            </Field>
            {editDraft.billing === "request" && (
              <Field>
                <FieldLabel htmlFor="model-fee">{t("models.fee")}</FieldLabel>
                <Input id="model-fee" inputMode="decimal" placeholder="0.08" value={editDraft.perRequest}
                  disabled={savingMetadata} onChange={(event) => setEditDraft({ ...editDraft, perRequest: event.target.value })} />
              </Field>
            )}
            {editDraft.billing === "tokens" && (
              [
                ["input", "input-price", "inputPrice", automaticPricing?.input],
                ["output", "output-price", "outputPrice", automaticPricing?.output],
                ["cacheRead", "cache-read-price", "cacheReadPrice", automaticPricing?.cache_read],
                ["cacheWrite", "cache-write-price", "cacheWritePrice", automaticPricing?.cache_write],
              ] as const
            ).map(([key, name, label, value]) => (
              <Field key={key}>
                <FieldLabel htmlFor={`model-${name}-override`}>{t(`models.${label}`)}</FieldLabel>
                <FieldContent>
                  <Input
                    id={`model-${name}-override`}
                    inputMode="decimal"
                    placeholder={automatic(value)}
                    value={editDraft[key]}
                    disabled={savingMetadata}
                    onChange={(event) => setEditDraft((current) => ({ ...current, [key]: event.target.value }))}
                  />
                </FieldContent>
              </Field>
            ))}
          </FieldGroup>
          <p className="text-xs text-muted-foreground">
            {t("models.rateNote", { rate: editDialogModel?.channelRate ?? 1 })}
            {editDraft.billing === "request" && ` ${t("models.feeHint")}`}
          </p>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setEditDialogOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button type="button" disabled={savingMetadata} onClick={() => void handleSaveMetadata()}>
              {savingMetadata ? t("common.saving") : t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
