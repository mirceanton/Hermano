import { ChartNoAxesColumn, History, Inbox, LogOut, Moon, Shield, SlidersHorizontal, Split, Sun, type LucideIcon } from "lucide-react"
import { useEffect } from "react"
import { Link, Outlet, useLocation, useNavigationType } from "react-router"
import { useTheme } from "@/components/theme-provider"
import { Button } from "@/components/ui/button"
import { needsYou, useInbox } from "@/lib/inbox"
import { useAuthMe, useLogout } from "@/lib/queries"
import { cn } from "@/lib/utils"

const PAGES: Array<{ to: string; label: string; icon: LucideIcon; /** Pages reached from this one, which keep it marked. */ also?: string }> = [
  { to: "/", label: "Inbox", icon: Inbox },
  { to: "/alerts", label: "History", icon: History },
  { to: "/rules", label: "Rules", icon: Split },
  { to: "/profiles", label: "Profiles", icon: Shield },
  { to: "/usage", label: "Usage", icon: ChartNoAxesColumn, also: "/delegations" },
  { to: "/settings", label: "Settings", icon: SlidersHorizontal },
]

const ITEM = "flex min-h-9 items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left font-medium text-muted-foreground transition-colors hover:text-foreground [&_svg]:size-[17px] [&_svg]:shrink-0"

function NeedsYouCount() {
  const { alerts } = useInbox()
  const count = alerts?.filter(({ standing }) => needsYou(standing)).length ?? 0
  if (count === 0) return null
  return (
    <span className="ml-auto min-w-5 rounded-md bg-muted px-1.5 text-center font-mono text-xs leading-5 text-foreground group-aria-[current=page]:bg-border max-md:absolute max-md:top-0.5 max-md:left-[calc(50%+6px)] max-md:min-w-[18px] max-md:px-1 max-md:leading-[18px]">
      {count}
      <span className="sr-only"> need you</span>
    </span>
  )
}

function PageLinks() {
  const { pathname } = useLocation()
  const { alerts } = useInbox()
  // The page of an alert belongs to the inbox while the alert is firing, and to the history after that.
  const isFiring = alerts?.some(({ alert }) => pathname === `/alerts/${alert.id}`)
  const isWithin = (path: string) => (isFiring ? path === "/" : pathname === path || (path !== "/" && pathname.startsWith(`${path}/`)))
  return PAGES.map(({ to, label, icon: Icon, also }) => (
    <Link
      key={to}
      to={to}
      aria-current={isWithin(to) || (also && isWithin(also)) ? "page" : undefined}
      className={cn(
        ITEM,
        "group relative aria-[current=page]:bg-muted aria-[current=page]:font-semibold aria-[current=page]:text-foreground",
        "max-md:flex-1 max-md:flex-col max-md:justify-center max-md:gap-0.5 max-md:px-0.5 max-md:text-xs max-md:[&_svg]:size-5",
      )}
    >
      <Icon strokeWidth={1.8} aria-hidden="true" />
      {label}
      {to === "/" && <NeedsYouCount />}
    </Link>
  ))
}

function useThemeSwitch() {
  const { resolvedTheme, setTheme } = useTheme()
  const next = resolvedTheme === "dark" ? "light" : "dark"
  return { Icon: next === "light" ? Sun : Moon, label: next === "light" ? "Light theme" : "Dark theme", toggle: () => setTheme(next) }
}

/** The theme switch and, with login set up, who is logged in. `compact` leaves out the words. */
function Controls({ compact = false }: { compact?: boolean }) {
  const theme = useThemeSwitch()
  const { data } = useAuthMe()
  const logout = useLogout()
  const user = data?.user?.name ?? data?.user?.email

  if (compact) {
    return (
      <div className="flex items-center">
        {data?.oidcEnabled && (
          <Button variant="ghost" size="icon" aria-label="Log out" disabled={logout.isPending} onClick={() => logout.mutate()}>
            <LogOut />
          </Button>
        )}
        <Button variant="ghost" size="icon" aria-label={theme.label} onClick={theme.toggle}>
          <theme.Icon />
        </Button>
      </div>
    )
  }
  return (
    <div className="mt-auto flex flex-col gap-px">
      <button type="button" className={ITEM} onClick={theme.toggle}>
        <theme.Icon strokeWidth={1.8} aria-hidden="true" />
        {theme.label}
      </button>
      {data?.oidcEnabled && (
        <button type="button" className={ITEM} disabled={logout.isPending} onClick={() => logout.mutate()}>
          <LogOut strokeWidth={1.8} aria-hidden="true" />
          <span className="min-w-0">
            Log out
            {user && <span className="block truncate text-xs font-normal">{user}</span>}
          </span>
        </button>
      )}
    </div>
  )
}

/** A page opened by a link starts at its top. Going back leaves the scroll position to the browser. */
function useScrollToTop() {
  const { pathname } = useLocation()
  const navigation = useNavigationType()
  useEffect(() => {
    if (navigation !== "POP") window.scrollTo(0, 0)
  }, [pathname, navigation])
}

/** The navigation, at the left or, on phones, at the bottom, and the page. The page's content is centred in the space beside it, however wide the window is. */
export function AppShell() {
  useScrollToTop()
  return (
    <div className="min-h-svh md:grid md:grid-cols-[196px_minmax(0,1fr)]">
      <header className="sticky top-0 z-30 flex h-12 items-center justify-between border-b bg-card pr-1 pl-4 md:hidden">
        <Link to="/" className="text-[17px] font-bold">
          Hermano
        </Link>
        <Controls compact />
      </header>
      <nav
        aria-label="Main"
        className="z-30 flex bg-card max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:border-t max-md:p-1 max-md:pb-[max(0.25rem,env(safe-area-inset-bottom))] md:sticky md:top-0 md:h-svh md:flex-col md:gap-px md:overflow-y-auto md:border-r md:px-2 md:py-3.5"
      >
        <Link to="/" className="px-2.5 pt-1 pb-3.5 text-base font-bold max-md:hidden">
          Hermano
        </Link>
        <PageLinks />
        <div className="mt-auto max-md:hidden">
          <Controls />
        </div>
      </nav>
      <main className="min-w-0 px-3.5 pt-4 pb-24 md:px-6 md:pt-5 md:pb-12">
        <div className="mx-auto w-full max-w-7xl">
          <Outlet />
        </div>
      </main>
    </div>
  )
}
