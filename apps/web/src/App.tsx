import { Route, Routes } from "react-router"
import { AppShell } from "@/components/app-shell"
import { AuthGate } from "@/components/auth-gate"
import { AlertDetailPage } from "@/routes/alert-detail"
import { AlertsHistoryPage } from "@/routes/alerts-history"
import { DelegationDetailPage } from "@/routes/delegation-detail"
import { DelegationsPage } from "@/routes/delegations"
import { OverviewPage } from "@/routes/overview"
import { ProfilesPage } from "@/routes/profiles"
import { RulesPage } from "@/routes/rules"
import { SettingsPage } from "@/routes/settings"

export default function App() {
  return (
    <Routes>
      <Route
        element={
          <AuthGate>
            <AppShell />
          </AuthGate>
        }
      >
        <Route index element={<OverviewPage />} />
        <Route path="alerts" element={<AlertsHistoryPage />} />
        <Route path="alerts/:id" element={<AlertDetailPage />} />
        <Route path="delegations" element={<DelegationsPage />} />
        <Route path="delegations/:id" element={<DelegationDetailPage />} />
        <Route path="rules" element={<RulesPage />} />
        <Route path="profiles" element={<ProfilesPage />} />
        <Route path="settings" element={<SettingsPage />} />
      </Route>
    </Routes>
  )
}
