import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import "@/i18n"
import "./index.css"
import App from "./App.tsx"
import { Toaster } from "@/components/ui/toast"

// Enable safe-area insets on devices with display cutouts.
document.querySelector('meta[name="viewport"]')?.setAttribute("content", "width=device-width, initial-scale=1.0, viewport-fit=cover")

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
    <Toaster />
  </StrictMode>
)
