import type { SettingsResponse } from "@hermano/shared"
import { useEffect, useState } from "react"
import { Field, NO_SECRET_INPUT, SecretField, secretPatch, SettingsSection, useSettingsForm } from "@/components/settings/form"

export function SingleSignOnSection({ oidc }: { oidc: SettingsResponse["oidc"] }) {
  const { locked } = oidc
  const form = useSettingsForm()
  const [issuerUrl, setIssuerUrl] = useState(oidc.issuerUrl)
  const [clientId, setClientId] = useState(oidc.clientId)
  const [redirectUrl, setRedirectUrl] = useState(oidc.redirectUrl)
  const [clientSecret, setClientSecret] = useState(NO_SECRET_INPUT)

  useEffect(() => {
    setIssuerUrl(oidc.issuerUrl)
    setClientId(oidc.clientId)
    setRedirectUrl(oidc.redirectUrl)
  }, [oidc.issuerUrl, oidc.clientId, oidc.redirectUrl])

  function handleSubmit() {
    const secret = secretPatch(clientSecret)
    form.save(
      { oidcIssuerUrl: issuerUrl, oidcClientId: clientId, oidcRedirectUrl: redirectUrl, ...(secret !== undefined && { oidcClientSecret: secret }) },
      () => setClientSecret(NO_SECRET_INPUT),
    )
  }

  /** A field's change handler. */
  function changing<T>(set: (value: T) => void) {
    return (value: T) => {
      set(value)
      form.changed()
    }
  }

  return (
    <SettingsSection
      title="Single sign-on (OIDC)"
      description={
        <>
          Puts the dashboard behind your identity provider. <b className="font-semibold text-foreground">Takes effect after a restart.</b> A mistake here can lock you out until it's
          fixed in the database or with the <code className="text-[13px]">OIDC_*</code> variables, which always win over these fields.
        </>
      }
      form={form}
      locked={locked}
      onSubmit={handleSubmit}
    >
      <Field
        label="Issuer URL"
        type="url"
        lockedBy={locked ? "OIDC_ISSUER_URL" : undefined}
        value={issuerUrl}
        onChange={changing(setIssuerUrl)}
        placeholder="https://auth.example.com"
      />
      <Field label="Client ID" lockedBy={locked ? "OIDC_CLIENT_ID" : undefined} value={clientId} onChange={changing(setClientId)} placeholder="hermano" />
      <SecretField
        label="Client secret"
        isSet={oidc.clientSecretSet}
        lockedBy={locked ? "OIDC_CLIENT_SECRET" : undefined}
        input={clientSecret}
        onChange={changing(setClientSecret)}
      />
      <Field
        label="Redirect URL"
        type="url"
        lockedBy={locked ? "OIDC_REDIRECT_URL" : undefined}
        value={redirectUrl}
        onChange={changing(setRedirectUrl)}
        placeholder="https://hermano.example.com/auth/callback"
        caption="If empty, this server's own address with /auth/callback."
      />
    </SettingsSection>
  )
}
