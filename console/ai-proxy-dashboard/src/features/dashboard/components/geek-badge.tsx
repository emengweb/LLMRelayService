import { Terminal } from "lucide-react"

export function GeekBadge() {
  return (
    <span aria-hidden="true" className="inline-flex shrink-0 items-center gap-1 rounded-md border border-primary/20 bg-primary/10 px-1.5 py-0.5 font-mono text-[10px] leading-none font-semibold text-primary">
      <Terminal className="size-3" aria-hidden />
      Geek
    </span>
  )
}
