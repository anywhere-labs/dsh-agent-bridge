// Included only in the bundled AA UI. DSH draws the shell, AA owns navigation and availability.
import { useEffect } from "react"
import { useRouter } from "next/navigation"
import { useI18n } from "@/components/i18n-provider"

export function useDshSidebar(options: {
  orchesEnabled: boolean
  driveEnabled: boolean
  showMobileConnect: boolean
  onOrchesRoute: boolean
  pathname: string
  activeDriveTransfers: number
  deviceId?: string | undefined
  openPalette: () => void
  closeDrill: (goHome: boolean) => void
}) {
  const router = useRouter()
  const { t } = useI18n()
  const { orchesEnabled, driveEnabled, showMobileConnect, activeDriveTransfers, deviceId,
    onOrchesRoute, pathname, openPalette, closeDrill } = options
  useEffect(() => {
    if (window.parent === window) return
    const nav = [
      orchesEnabled && { id: "orches", label: t("shell.navAssistant"), selected: onOrchesRoute, badge: "CLI" },
      driveEnabled && { id: "drive", label: t("shell.navDrive"), selected: pathname === "/drive",
        badge: activeDriveTransfers ? String(activeDriveTransfers) : "" },
      showMobileConnect && { id: "mobile", label: t("shell.navMobileConnect"), selected: pathname.startsWith("/mobile") },
    ].filter(Boolean)
    const receive = (event: MessageEvent) => {
      if (event.origin !== location.origin || event.source !== window.parent || event.data?.type !== "agent-bridge:action") return
      const action = event.data.action
      if (action === "search") return openPalette()
      const href = action === "new" ? (deviceId ? "/new?device=" + encodeURIComponent(deviceId) : "/")
        : nav.some(item => item && item.id === action) ? "/" + action : undefined
      if (!href) return
      if (action !== "new" || !deviceId) closeDrill(false)
      router.push(href, { scroll: false })
    }
    window.addEventListener("message", receive)
    window.parent.postMessage({ type: "agent-bridge:sidebar", nav }, location.origin)
    return () => window.removeEventListener("message", receive)
  }, [router, t, activeDriveTransfers, orchesEnabled, driveEnabled,
    showMobileConnect, pathname, onOrchesRoute, openPalette, closeDrill, deviceId])
}
